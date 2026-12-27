import { buttonVariants } from "@/components/ui/button";
import { openPdf } from "@/lib/pdf-open";
import { ExternalLink } from "lucide-react";
import type { PDFDocumentProxy, RenderTask } from "pdfjs-dist";
import { memo, useEffect, useRef, useState } from "react";

// Text and Markdown previews read only the start of a file, so a huge log opens fast.
const TEXT_PREVIEW_BYTES = 1024 * 1024;
// Pages start drawing this far before they scroll into view.
const PAGE_MARGIN = "1200px 0px";
const DOCX_MIME_TYPE =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
// Edits, clicks and polls re-render the sheet; a long file parses again only when its link changes.
const MemoTextFile = memo(TextFile);

/** Shows a stored file from its signed link: every PDF page, an image, Markdown or text, or a
 * Word file as its indexed Markdown from textUrl. DocumentDialog places it beside the details sheet. */
export function FilePreview({
  failed,
  mimeType,
  textUrl,
  title,
  url,
}: {
  failed: boolean;
  mimeType: string;
  textUrl: string | null;
  title: string;
  url: string;
}): React.JSX.Element {
  return (
    <div className="pointer-events-auto flex max-h-full min-h-0 w-full max-w-3xl flex-col gap-3">
      <div className="flex items-center gap-2">
        <span className="truncate text-sm text-foreground">{title}</span>
        <a
          className={buttonVariants({ size: "xs", variant: "secondary" })}
          href={url}
          referrerPolicy="no-referrer"
          rel="noreferrer"
          target="_blank"
        >
          <ExternalLink />
          Open
        </a>
      </div>
      <div className="no-scrollbar min-h-0 overflow-y-auto" data-preview-scroll>
        {mimeType === "application/pdf" ? (
          <PdfPages url={url} />
        ) : mimeType.startsWith("image/") ? (
          <img
            alt={title}
            className="mx-auto max-h-[calc(100dvh-7rem)] rounded-sm object-contain shadow-lg"
            decoding="async"
            referrerPolicy="no-referrer"
            src={url}
          />
        ) : mimeType === DOCX_MIME_TYPE && !textUrl ? (
          <PreviewNote
            text={
              failed
                ? "Preview not available. The file could not be processed."
                : "Preview not available yet. Reopen the file once it is processed."
            }
          />
        ) : (
          // Only a Word file has textUrl: the Markdown it was indexed as.
          <MemoTextFile
            markdown={mimeType === "text/markdown"}
            url={textUrl ?? url}
          />
        )}
      </div>
    </div>
  );
}

/** One PDF page as a canvas, drawn at the panel's width as it nears view and cleared once it
 * scrolls far away, so a long PDF holds only the pages around the reader. */
function PdfPage({
  number,
  pdf,
}: {
  number: number;
  pdf: PDFDocumentProxy;
}): React.JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    // Counts what the observer reports, so a page read for an older report never draws.
    let turn = 0;
    let render: RenderTask | undefined;
    const observer = new IntersectionObserver(
      (entries) => {
        turn += 1;
        const current = turn;
        render?.cancel();
        // A busy browser reports several crossings at once; only the last one still holds.
        if (!entries[entries.length - 1]?.isIntersecting) {
          canvas.width = 0;
          canvas.height = 0;
          return;
        }
        pdf
          .getPage(number)
          .then((page) => {
            if (current !== turn) return undefined;
            const base = page.getViewport({ scale: 1 });
            const viewport = page.getViewport({
              scale:
                (canvas.clientWidth / base.width) * window.devicePixelRatio,
            });
            // Keeps the page's height while its pixels are cleared.
            canvas.style.aspectRatio = `${base.width} / ${base.height}`;
            canvas.width = viewport.width;
            canvas.height = viewport.height;
            render = page.render({ canvas: canvas, viewport: viewport });
            // pdf.js holds a page's decoded images, up to 9 MB for a scan, until told. Nothing
            // needs them once a draw ends or is cancelled: scrolling back draws the page anew.
            return render.promise.finally(() => page.cleanup());
          })
          // A cancelled draw or a closed document rejects; the page just stays blank.
          .catch(() => {});
      },
      // The margin counts against the preview's own scroll box, not the window it is clipped by.
      {
        root: canvas.closest("[data-preview-scroll]"),
        rootMargin: PAGE_MARGIN,
      },
    );
    observer.observe(canvas);
    return () => {
      turn += 1;
      observer.disconnect();
      render?.cancel();
    };
  }, [number, pdf]);

  return (
    <canvas
      aria-label={`Page ${number}`}
      className="aspect-[1/1.414] w-full rounded-sm bg-white shadow-lg"
      ref={canvasRef}
    />
  );
}

/** Loads a PDF and lists its pages; each page draws itself near the viewport. */
function PdfPages({ url }: { url: string }): React.JSX.Element {
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const fail = (): void => {
      if (signal.aborted) return;
      setFailed(true);
      controller.abort();
    };
    // Lazy, so pdf.js only loads when a PDF is opened.
    import("pdfjs-dist")
      .then((pdfjs) => {
        pdfjs.GlobalWorkerOptions.workerSrc = new URL(
          "pdfjs-dist/build/pdf.worker.mjs",
          import.meta.url,
        ).href;
        return openPdf(pdfjs, url, signal, fail);
      })
      .then((loaded) => {
        if (!signal.aborted) setPdf(loaded);
        return undefined;
      })
      .catch(fail);
    return () => controller.abort();
  }, [url]);

  if (failed) return <PreviewNote text="Couldn't load this PDF." />;
  if (!pdf) return <PreviewNote text="Loading PDF…" />;

  return (
    <div className="flex flex-col gap-3">
      {Array.from({ length: pdf.numPages }, (_, index) => (
        <PdfPage key={index} number={index + 1} pdf={pdf} />
      ))}
    </div>
  );
}

/** A short line shown where the file will appear. */
function PreviewNote({ text }: { text: string }): React.JSX.Element {
  return <p className="text-sm text-muted-foreground">{text}</p>;
}

/** Plain text, or Markdown rendered without raw HTML, from the first megabyte of the file. */
function TextFile({
  markdown,
  url,
}: {
  markdown: boolean;
  url: string;
}): React.JSX.Element {
  const [loaded, setLoaded] = useState<{
    MarkdownFile: typeof import("./MarkdownFile").MarkdownFile | null;
    text: string;
  } | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    void Promise.all([
      fetch(url, {
        headers: { Range: `bytes=0-${TEXT_PREVIEW_BYTES - 1}` },
        signal: controller.signal,
      }).then((response) => {
        // S3 refuses any range of an empty file with 416.
        if (response.status === 416) return "";
        if (!response.ok) throw new Error(String(response.status));
        return response.text();
      }),
      // Lazy, so the Markdown renderer only loads when a Markdown file is opened.
      markdown ? import("./MarkdownFile") : null,
    ])
      .then(([text, module]) =>
        setLoaded({ MarkdownFile: module?.MarkdownFile ?? null, text: text }),
      )
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, [markdown, url]);

  if (failed) return <PreviewNote text="Couldn't load this file." />;
  if (!loaded) return <PreviewNote text="Loading…" />;
  const { MarkdownFile, text } = loaded;

  // Dark ink on a white page, like the PDF pages, so it reads clearly over the blur.
  return (
    <div className="rounded-sm bg-white p-6 text-black shadow-lg sm:px-10 sm:py-8">
      {MarkdownFile ? (
        <div className="[&_a]:text-primary [&_a]:underline [&_blockquote]:border-l-2 [&_blockquote]:border-black/20 [&_blockquote]:pl-3 [&_blockquote]:text-black/60 [&_code]:font-mono [&_code]:text-sm [&_h1]:text-2xl [&_h1]:font-semibold [&_h2]:text-xl [&_h2]:font-semibold [&_h3]:font-semibold [&_li]:my-1 [&_ol]:list-decimal [&_ol]:pl-5 [&_pre]:overflow-x-auto [&_pre]:rounded-md [&_pre]:bg-black/5 [&_pre]:p-3 [&>*]:my-3 [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 [&_ul]:list-disc [&_ul]:pl-5">
          <MarkdownFile text={text} />
        </div>
      ) : (
        <pre className="font-mono text-sm whitespace-pre-wrap">{text}</pre>
      )}
    </div>
  );
}
