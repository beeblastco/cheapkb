// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "../web/node_modules/react/index.js";
import { createRoot } from "../web/node_modules/react-dom/client.js";

import { FilePreview } from "../web/src/components/FilePreview";

const pdf = vi.hoisted(() => ({
  getPage: async (): Promise<unknown> => null,
  numPages: 1,
}));
vi.mock("../web/node_modules/pdfjs-dist", () => ({ GlobalWorkerOptions: {} }));
vi.mock("../web/src/lib/pdf-open", () => ({ openPdf: async () => pdf }));

describe("PDF preview", () => {
  let drawing: { cancel: () => void; promise: Promise<void> };
  let draws: number;
  let finishReading: () => void;
  let images: number;
  let report: (entries: { isIntersecting: boolean }[]) => void;
  let root: ReturnType<typeof createRoot>;

  beforeEach(async () => {
    drawing = { cancel: () => {}, promise: Promise.resolve() };
    draws = 0;
    images = 0;
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(callback: typeof report) {
          report = callback;
        }
        disconnect(): void {}
        observe(): void {}
      },
    );
    pdf.getPage = () =>
      new Promise((resolve) => {
        finishReading = () =>
          resolve({
            cleanup: () => {
              images = 0;
            },
            getViewport: () => ({ height: 200, width: 100 }),
            render: () => {
              draws += 1;
              images += 1;
              return drawing;
            },
          });
      });
    root = createRoot(
      document.body.appendChild(document.createElement("main")),
    );
    await act(async () =>
      root.render(
        createElement(FilePreview, {
          failed: false,
          mimeType: "application/pdf",
          textUrl: null,
          title: "Paper",
          url: "https://files.cheapkb.test/paper.pdf",
        }),
      ),
    );
    await vi.waitFor(() =>
      expect(document.querySelector("canvas")).not.toBeNull(),
    );
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  });

  it("draws a page in view", async () => {
    report([{ isIntersecting: true }]);
    await act(async () => finishReading());

    expect(draws).toBe(1);
    expect(document.querySelector("canvas")!.width).toBe(100);
  });

  it("keeps no decoded images of a page once drawn", async () => {
    report([{ isIntersecting: true }]);
    await act(async () => finishReading());

    expect(draws).toBe(1);
    expect(images).toBe(0);
  });

  it("keeps no decoded images of a page scrolled past mid-draw", async () => {
    const { promise, reject } = Promise.withResolvers<void>();
    drawing = {
      cancel: () => reject(new Error("cancelled")),
      promise: promise,
    };
    report([{ isIntersecting: true }]);
    await act(async () => finishReading());
    expect(images).toBe(1);
    await act(async () => report([{ isIntersecting: false }]));

    expect(images).toBe(0);
  });

  it("draws nothing for a page scrolled past before it was read", async () => {
    report([{ isIntersecting: true }]);
    report([{ isIntersecting: false }]);
    await act(async () => finishReading());

    expect(draws).toBe(0);
    expect(document.querySelector("canvas")!.width).toBe(0);
  });

  it("goes by the last crossing when several are reported at once", async () => {
    finishReading = () => {};
    report([{ isIntersecting: true }, { isIntersecting: false }]);
    await act(async () => finishReading());

    expect(draws).toBe(0);
  });
});

describe("long Markdown preview", () => {
  let root: ReturnType<typeof createRoot>;
  let shownFirst: string;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
    shownFirst = "";
    root = createRoot(
      document.body.appendChild(document.createElement("main")),
    );
  });

  afterEach(() => {
    root.unmount();
    document.body.replaceChildren();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  /** Opens text as a .md file and waits for its last word, keeping what was drawn first. */
  async function open(text: string, url: string): Promise<Element> {
    vi.stubGlobal("fetch", async () => new Response(text));
    const observer = new MutationObserver(() => {
      if (document.querySelector("h1"))
        shownFirst ||= document.body.textContent;
    });
    observer.observe(document.body, { childList: true, subtree: true });
    root.render(
      createElement(FilePreview, {
        failed: false,
        mimeType: "text/markdown",
        textUrl: null,
        title: "Notes",
        url: url,
      }),
    );
    await vi.waitFor(
      () => expect(document.body.textContent).toContain("The end"),
      { timeout: 20_000 },
    );
    observer.disconnect();
    return document.querySelector("[data-preview-scroll]")!;
  }

  it("shows the start of a file before the rest is drawn", async () => {
    const line = `${"word ".repeat(200)}\n\n`;
    await open(
      `# Start\n\n${line.repeat(100)}## Next\n\n${line.repeat(100)}The end`,
      "https://files.cheapkb.test/start.md",
    );

    expect(shownFirst).toContain("Start");
    expect(shownFirst).not.toContain("The end");
  });

  it("keeps a long list as one, numbered from its first item", async () => {
    const items = Array.from(
      { length: 6000 },
      (_, index) => `${index + 5}. step number ${index + 5}`,
    );
    const page = await open(
      `# Steps\n\n${items.join("\n")}\n\nThe end`,
      "https://files.cheapkb.test/steps.md",
    );
    await vi.waitFor(() =>
      expect(page.querySelectorAll("li")).toHaveLength(6000),
    );

    expect(page.querySelectorAll("ol")).toHaveLength(1);
    expect(page.querySelector("ol")!.start).toBe(5);
    expect(page.querySelectorAll("li p")).toHaveLength(0);
  });

  it("holds the text being read while a list above it grows", async () => {
    // Safari 26 and older have no scroll anchoring. Every item here is 20 px high.
    vi.stubGlobal("CSS", { supports: () => false });
    const box = (): Element => document.querySelector("[data-preview-scroll]")!;
    vi.spyOn(
      HTMLLIElement.prototype,
      "getBoundingClientRect",
    ).mockImplementation(function (this: HTMLLIElement) {
      const index = [...box().querySelectorAll("li")].indexOf(this);
      return { bottom: (index + 1) * 20 - box().scrollTop } as DOMRect;
    });
    // Scrolls 100 px past the list as soon as its first items show.
    const reader = new MutationObserver(() => {
      const { length } = document.querySelectorAll("li");
      if (length === 0) return;
      reader.disconnect();
      box().scrollTop = length * 20 + 100;
    });
    reader.observe(document.body, { childList: true, subtree: true });

    const page = await open(
      `${"- one more step\n".repeat(6000)}\n# After\n\nThe end`,
      "https://files.cheapkb.test/hold.md",
    );
    await vi.waitFor(() =>
      expect(page.querySelectorAll("li")).toHaveLength(6000),
    );

    expect(page.scrollTop).toBe(120_100);
  });

  it("resolves a link defined at the end, and leaves long code whole", async () => {
    const code = "# not a heading\n\nplain = 1\n\n".repeat(5000);
    const page = await open(
      `# Links\n\nSee [guide] and [other].\n\n\`\`\`\n${code}\`\`\`\n\nThe end\n\n[guide]: https://example.com/guide`,
      "https://files.cheapkb.test/links.md",
    );

    expect(page.querySelectorAll("h1")).toHaveLength(1);
    expect(page.querySelector("pre")!.textContent).toBe(code);
    expect([...page.querySelectorAll("a")].map((a) => a.href)).toEqual([
      "https://example.com/guide",
    ]);
  });
});
