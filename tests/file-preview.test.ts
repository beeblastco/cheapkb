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
