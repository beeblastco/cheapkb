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
  let draws: number;
  let finishReading: () => void;
  let report: (entries: { isIntersecting: boolean }[]) => void;
  let root: ReturnType<typeof createRoot>;

  beforeEach(async () => {
    draws = 0;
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
            getViewport: () => ({ height: 200, width: 100 }),
            render: () => {
              draws += 1;
              return { cancel: () => {}, promise: Promise.resolve() };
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
