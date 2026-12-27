import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as pdfjs from "../web/node_modules/pdfjs-dist/legacy/build/pdf.mjs";

import { openPdf } from "../web/src/lib/pdf-open";

const URL_SIGNED = "https://storage.cheapkb.test/raw/doc-1/report.pdf?sig=1";

interface Sent {
  aborted: boolean;
  bytes: number;
}

describe("openPdf", () => {
  const closers: AbortController[] = [];

  afterEach(() => {
    for (const controller of closers.splice(0)) controller.abort();
    vi.unstubAllGlobals();
  });

  it("opens from ranges before the download arrives, and closing aborts it all", async () => {
    const { controller, download, opened, ranges } = open(buildPdf(1, 3e6));

    expect((await opened).numPages).toBe(1);
    expect(ranges.length).toBe(2);

    controller.abort();
    expect(download.aborted).toBe(true);
    expect(ranges.every((range) => range.aborted)).toBe(true);
  });

  it("closes without an uncaught error while pdf.js is still opening the file", async () => {
    const onUncaught = vi.fn();
    process.on("unhandledRejection", onUncaught);
    try {
      const { controller, ranges, settled } = open(buildPdf(40, 7e4));
      await vi.waitFor(() => expect(ranges.length).toBeGreaterThan(2));
      controller.abort();
      await delay(200);

      expect(settled()).toBe(false);
      expect(onUncaught).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", onUncaught);
    }
  });

  it("stops ranges at 1 MB and finishes from the download", async () => {
    // Each page sits in its own 64 KB chunk, so reaching the last one needs over 2 MB.
    const { deliver, opened, ranges, settled } = open(buildPdf(40, 7e4));

    await vi.waitFor(() => expect(ranges.length).toBe(16));
    await delay(200);
    expect(ranges.length).toBe(16);
    expect(
      ranges.reduce((total, range) => total + range.bytes, 0),
    ).toBeLessThanOrEqual(1_048_576);
    expect(settled()).toBe(false);

    deliver();
    expect((await opened).numPages).toBe(40);
  });

  it.each([
    ["is refused once the link expires", 403, '"v1"'],
    ["ignores the Range header", 200, '"v1"'],
    ["comes from a replaced file", 206, '"v2"'],
  ])("waits for the download when a range %s", async (_, status, etag) => {
    const { deliver, opened, ranges, settled } = open(
      buildPdf(1, 3e6),
      status,
      etag,
    );

    await vi.waitFor(() => expect(ranges.length).toBeGreaterThan(0));
    await delay(200);
    expect(settled()).toBe(false);

    deliver();
    expect((await opened).numPages).toBe(1);
  });

  it("opens a small file from the download alone", async () => {
    const { deliver, opened, ranges } = open(buildPdf(3, 1000));

    deliver();
    expect((await opened).numPages).toBe(3);
    expect(ranges).toEqual([]);
  });

  it("rejects a refused link and reports a download that breaks after page 1", async () => {
    const { breakOff, onBroken, opened } = open(buildPdf(1, 3e6));
    await opened;
    breakOff();
    await vi.waitFor(() => expect(onBroken).toHaveBeenCalledTimes(1));

    vi.stubGlobal("fetch", async () => new Response("", { status: 403 }));
    await expect(
      openPdf(pdfjs, URL_SIGNED, new AbortController().signal, vi.fn()),
    ).rejects.toThrow("403");
  });

  // Opens the file against a fake S3 whose full download waits for deliver() or breakOff().
  function open(
    file: Uint8Array<ArrayBuffer>,
    rangeStatus = 206,
    rangeEtag = '"v1"',
  ): {
    breakOff: () => void;
    controller: AbortController;
    deliver: () => void;
    download: Sent;
    onBroken: ReturnType<typeof vi.fn<() => void>>;
    opened: ReturnType<typeof openPdf>;
    ranges: Sent[];
    settled: () => boolean;
  } {
    const controller = new AbortController();
    const download: Sent = { aborted: false, bytes: file.length };
    const onBroken = vi.fn<() => void>();
    const ranges: Sent[] = [];
    let settled = false;
    let stream: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start: (started) => {
        stream = started;
      },
    });
    closers.push(controller);
    vi.stubGlobal("fetch", async (_: string, init: RequestInit) => {
      const range = new Headers(init.headers).get("range");
      if (!range) {
        init.signal?.addEventListener("abort", () => {
          download.aborted = true;
        });
        return new Response(body, {
          headers: { "content-length": String(file.length), etag: '"v1"' },
        });
      }
      const [begin, end] = range.replace("bytes=", "").split("-").map(Number);
      const sent: Sent = { aborted: false, bytes: end - begin + 1 };
      ranges.push(sent);
      init.signal?.addEventListener("abort", () => {
        sent.aborted = true;
      });
      return new Response(file.slice(begin, end + 1), {
        headers: { etag: rangeEtag },
        status: rangeStatus,
      });
    });
    const opened = openPdf(pdfjs, URL_SIGNED, controller.signal, onBroken);
    opened
      .catch(() => {})
      .finally(() => {
        settled = true;
      });

    return {
      breakOff: () => stream.error(new TypeError("network error")),
      controller: controller,
      deliver: () => {
        stream.enqueue(file.slice());
        stream.close();
      },
      download: download,
      onBroken: onBroken,
      opened: opened,
      ranges: ranges,
      settled: () => settled,
    };
  }
});

// A flat PDF whose page objects each follow that many bytes of filler.
function buildPdf(pages: number, filler: number): Uint8Array<ArrayBuffer> {
  const kids = Array.from({ length: pages }, (_, index) => `${index + 3} 0 R`);
  const objects = [
    "<</Type/Catalog/Pages 2 0 R>>",
    `<</Type/Pages/Count ${pages}/Kids[${kids.join(" ")}]>>`,
    ...kids.map(() => "<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>"),
  ];
  let text = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    if (index > 1) text += "0\n".repeat(filler / 2);
    const offset = text.length;
    text += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const start = text.length;
  text += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) {
    text += `${String(offset).padStart(10, "0")} 00000 n \n`;
  }
  text += `trailer\n<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${start}\n%%EOF`;

  return new Uint8Array(Buffer.from(text, "latin1"));
}
