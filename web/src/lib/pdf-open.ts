import type { PDFDocumentProxy } from "pdfjs-dist";

// The most the side ranges may add to one open, and the size a file must pass to use them.
const RANGE_BUDGET_BYTES = 1024 * 1024;

/** Opens a PDF from one full download. In a file over the budget, small ranges fetch what page 1
 * needs from further in, and later pages read the download, so they outlive the signed link.
 * Aborting the signal stops every request; onBroken reports a download that fails part way. */
export async function openPdf(
  pdfjs: typeof import("pdfjs-dist"),
  url: string,
  signal: AbortSignal,
  onBroken: () => void,
): Promise<PDFDocumentProxy> {
  const response = await fetch(url, { signal: signal });
  if (!response.ok || !response.body) throw new Error(String(response.status));
  const size = Number(response.headers.get("content-length"));
  const ranged = size > RANGE_BUDGET_BYTES;
  const range = new pdfjs.PDFDataRangeTransport(size, null);
  const data = ranged ? undefined : await response.arrayBuffer();
  signal.throwIfAborted();

  let left = RANGE_BUDGET_BYTES;
  // A range that is skipped or fails is never answered: pdf.js waits for the download instead.
  range.requestDataRange = (begin, end) => {
    if (end - begin > left) return;
    left -= end - begin;
    // no-store, or Chrome holds the range until the full download leaves its cache lock.
    fetch(url, {
      cache: "no-store",
      headers: { Range: `bytes=${begin}-${end - 1}` },
      signal: signal,
    })
      .then(async (part) => {
        const sameFile =
          part.headers.get("etag") === response.headers.get("etag");
        // An ignored Range header or a file replaced meanwhile would corrupt the document.
        if (part.status !== 206 || !sameFile) return undefined;
        range.onDataRange(begin, new Uint8Array(await part.arrayBuffer()));
        return undefined;
      })
      .catch(() => {});
  };

  const worker = new pdfjs.PDFWorker();
  const task = pdfjs.getDocument(
    ranged ? { range: range, worker: worker } : { data: data, worker: worker },
  );
  let opening = true;
  // Told to stop while it opens a file, the pdf.js worker throws, so it is ended outright.
  signal.addEventListener("abort", () => {
    if (opening) worker.destroy();
    else void task.destroy().then(() => worker.destroy());
  });
  if (ranged) {
    const sink = new WritableStream<Uint8Array>({
      close: () => range.onDataProgressiveDone(),
      write: (chunk) => range.onDataProgressiveRead(chunk),
    });
    response.body.pipeTo(sink, { signal: signal }).catch(onBroken);
  }
  const loaded = await task.promise;
  opening = false;

  return loaded;
}
