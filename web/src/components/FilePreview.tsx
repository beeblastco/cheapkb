import { buttonVariants } from "@/components/ui/button";
import { ExternalLink } from "lucide-react";
import type { PDFDocumentProxy, RenderTask } from "pdfjs-dist";
import { useEffect, useRef, useState } from "react";

// Text and Markdown previews read only the start of a file, so a huge log opens fast.
const TEXT_PREVIEW_BYTES = 1024 * 1024;
// Pages start drawing this far before they scroll into view.
const PAGE_MARGIN = "1200px 0px";

/** Shows a stored file from its signed link: every PDF page, an image, Markdown or text.
 * DocumentDialog places it beside the details sheet. */
export function FilePreview({
  mimeType,
  title,
  url,
}: {
  mimeType: string;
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
      <div className="no-scrollbar min-h-0 overflow-y-auto">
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
        ) : (
          <TextFile markdown={mimeType === "text/markdown"} url={url} />
        )}
      </div>
    </div>
  );
}

/** Loads a PDF once and lists its pages; each page draws itself near the viewport. */
function PdfPages({ url }: { url: string }): React.JSX.Element {
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let destroy = (): void => {};
    // Lazy, so pdf.js only loads when a PDF is opened.
    void import("pdfjs-dist").then(async (pdfjs) => {
      pdfjs.GlobalWorkerOptions.workerSrc = new URL(
        "pdfjs-dist/build/pdf.worker.mjs",
        import.meta.url,
      ).href;
      const task = pdfjs.getDocument({ url: url });
      destroy = () => void task.destroy();
      if (cancelled) return destroy();
      try {
        const loaded = await task.promise;
        if (!cancelled) setPdf(loaded);
      } catch {
        if (!cancelled) setFailed(true);
      }
      return undefined;
    });
    return () => {
      cancelled = true;
      destroy();
    };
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

/** One PDF page as a canvas, drawn at the panel's width the first time it nears view. */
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
    let render: RenderTask | undefined;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting) return;
        observer.disconnect();
        void pdf.getPage(number).then((page) => {
          const fit = canvas.clientWidth / page.getViewport({ scale: 1 }).width;
          const viewport = page.getViewport({
            scale: fit * window.devicePixelRatio,
          });
          canvas.width = viewport.width;
          canvas.height = viewport.height;
          render = page.render({ canvas: canvas, viewport: viewport });
          return render.promise.catch(() => {});
        });
      },
      { rootMargin: PAGE_MARGIN },
    );
    observer.observe(canvas);
    return () => {
      observer.disconnect();
      render?.cancel();
    };
  }, [number, pdf]);

  return (
    <canvas
      aria-label={`Page ${number}`}
      className="aspect-[auto_1/1.414] w-full rounded-sm bg-white shadow-lg"
      ref={canvasRef}
    />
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
    Markdown: typeof import("react-markdown").default | null;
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
        if (!response.ok) throw new Error(String(response.status));
        return response.text();
      }),
      // Lazy, so the Markdown renderer only loads when a Markdown file is opened.
      markdown ? import("react-markdown") : null,
    ])
      .then(([text, module]) =>
        setLoaded({ Markdown: module?.default ?? null, text: text }),
      )
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, [markdown, url]);

  if (failed) return <PreviewNote text="Couldn't load this file." />;
  if (!loaded) return <PreviewNote text="Loading…" />;
  const { Markdown, text } = loaded;

  return Markdown ? (
    <div className="text-foreground [&_a]:text-primary [&_a]:underline [&_blockquote]:border-l-2 [&_blockquote]:pl-3 [&_code]:font-mono [&_code]:text-sm [&_h1]:text-2xl [&_h1]:font-semibold [&_h2]:text-xl [&_h2]:font-semibold [&_h3]:font-semibold [&_li]:my-1 [&_ol]:list-decimal [&_ol]:pl-5 [&_pre]:overflow-x-auto [&_pre]:rounded-md [&_pre]:bg-black/40 [&_pre]:p-3 [&>*]:my-3 [&_ul]:list-disc [&_ul]:pl-5">
      <Markdown>{text}</Markdown>
    </div>
  ) : (
    <pre className="font-mono text-sm whitespace-pre-wrap text-foreground">
      {text}
    </pre>
  );
}
