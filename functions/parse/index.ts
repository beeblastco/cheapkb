import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import {
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { SQSClient, SendMessageCommand } from "@aws-sdk/client-sqs";
import type {
  SQSBatchItemFailure,
  SQSBatchResponse,
  SQSEvent,
} from "aws-lambda";
import { XMLParser } from "fast-xml-parser";
import { unzipSync } from "fflate";
import { extractText, getDocumentProxy } from "unpdf";
import {
  ContentError,
  matchesImageSignature,
  recordStageError,
  setDocumentStatus,
  startStage,
} from "../utils";

const s3 = new S3Client({});
const sqs = new SQSClient({});
const TableName = process.env.TABLE_NAME!;
const StorageBucketName = process.env.STORAGE_BUCKET_NAME!;
const PipelineQueueUrl = process.env.PIPELINE_QUEUE_URL!;
const MAX_PDF_PAGES = 2000;
// No real text averages 16 characters per token, so longer text cannot fit the chunk cap.
// Rejecting it here keeps a 50 MB text file from exhausting the chunk stage's memory.
const MAX_CHARS_PER_TOKEN = 16;
const IMAGE_MIME_TYPES = new Set([
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
]);
const DOCX_MIME_TYPE =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
// Parsed XML takes about 20 times its size in memory, so 25 MB fits the 1 GB pipeline function.
const MAX_DOCX_XML_BYTES = 25 * 1024 * 1024;
const DOCX_PARTS = new Set([
  "word/comments.xml",
  "word/document.xml",
  "word/styles.xml",
]);
// Deleted and moved-away text, field codes and the fallback copy of text boxes are not content.
const DOCX_SKIPPED_TAGS = new Set([
  "mc:Fallback",
  "w:del",
  "w:delText",
  "w:instrText",
  "w:moveFrom",
  "w:pPr",
  "w:rPr",
]);
const xmlParser = new XMLParser({
  // The only switch that decodes numeric references such as &#8217; in this version.
  htmlEntities: true,
  ignoreAttributes: false,
  parseAttributeValue: false,
  parseTagValue: false,
  preserveOrder: true,
  trimValues: false,
});

type XmlNode = Record<string, unknown>;
type DocxContext = {
  comments: Map<string, string>;
  headingLevels: Map<string, number>;
};

/** Parse stage entry, called by the pipeline router with parse records. */
export async function handler(event: SQSEvent): Promise<SQSBatchResponse> {
  const batchItemFailures: SQSBatchItemFailure[] = [];

  for (const record of event.Records) {
    let body: { documentId?: string; sourceKey?: string; mimeType?: string };
    try {
      body = JSON.parse(record.body);
    } catch {
      console.error("[parse] Invalid JSON in record:", record.messageId);
      batchItemFailures.push({ itemIdentifier: record.messageId });
      continue;
    }
    const { documentId, sourceKey, mimeType } = body;
    if (!documentId || !sourceKey) {
      console.error("[parse] Missing required fields:", record.messageId);
      batchItemFailures.push({ itemIdentifier: record.messageId });
      continue;
    }
    try {
      await parseDocument(documentId, sourceKey, mimeType ?? "");
    } catch (err) {
      if (err instanceof ConditionalCheckFailedException) {
        console.log(
          `[parse] Document ${documentId} was deleted or already indexed, dropping`,
        );
        continue;
      }
      const attempt =
        err instanceof ContentError
          ? 3
          : parseInt(record.attributes.ApproximateReceiveCount ?? "1", 10);
      // A failed error write retries only this record, so the records already
      // parsed in this batch are not replayed.
      try {
        await recordStageError(documentId, TableName, "PARSING", err, attempt);
        if (err instanceof ContentError) continue;
      } catch (writeErr) {
        console.error(
          `[parse] Could not record failure for ${documentId}:`,
          writeErr,
        );
      }
      batchItemFailures.push({ itemIdentifier: record.messageId });
    }
  }

  return { batchItemFailures: batchItemFailures };
}

/** Extracts trimmed non-empty page text from a PDF. The page count is checked
 * first, so a huge PDF fails fast instead of exhausting the Lambda's memory. */
async function extractPdfText(
  bytes: Uint8Array,
): Promise<Array<{ pageNumber: number; text: string }>> {
  let text: string[];
  let pdf: Awaited<ReturnType<typeof getDocumentProxy>> | undefined;
  try {
    pdf = await getDocumentProxy(bytes);
    if (pdf.numPages > MAX_PDF_PAGES) {
      throw new ContentError(`PDF exceeds the ${MAX_PDF_PAGES} page limit`);
    }
    ({ text } = await extractText(pdf, { mergePages: false }));
  } catch (err) {
    if (err instanceof ContentError) throw err;
    throw new ContentError(`Could not read PDF: ${(err as Error).message}`);
  } finally {
    // unpdf only frees documents it opened itself.
    await pdf?.loadingTask.destroy();
  }

  return text
    .map((pageText: string, i: number) => ({
      pageNumber: i + 1,
      text: pageText.trim(),
    }))
    .filter((p) => p.text.length > 0);
}

/** Marks the document PARSED and queues its chunk stage message. */
async function finishParsing(
  documentId: string,
  parsedKey: string,
  now: string,
): Promise<void> {
  await setDocumentStatus(documentId, TableName, "PARSED", now, true);
  await sqs.send(
    new SendMessageCommand({
      QueueUrl: PipelineQueueUrl,
      MessageBody: JSON.stringify({
        stage: "chunk",
        documentId: documentId,
        parsedKey: parsedKey,
      }),
    }),
  );
}

/** Extracts pages or image metadata from the raw upload and queues chunking.
 * Uploads are limited to PDF, Word, Markdown, plain text and the image types. */
async function parseDocument(
  documentId: string,
  sourceKey: string,
  mimeType: string,
): Promise<void> {
  const now = new Date().toISOString();
  await startStage(documentId, TableName, "PARSING", now);

  if (IMAGE_MIME_TYPES.has(mimeType)) {
    // Only the magic bytes are checked here; the embed stage reads the whole image.
    const head = await s3.send(
      new GetObjectCommand({
        Bucket: StorageBucketName,
        Key: sourceKey,
        Range: "bytes=0-15",
      }),
    );
    const headBytes = await head.Body!.transformToByteArray();
    if (!matchesImageSignature(headBytes, mimeType)) {
      throw new ContentError(
        "Image content does not match its declared MIME type",
      );
    }
    const parsedKey = `parsed/${documentId}/v1/image.json`;
    await s3.send(
      new PutObjectCommand({
        Bucket: StorageBucketName,
        Key: parsedKey,
        Body: JSON.stringify({
          documentId: documentId,
          parserVersion: "multimodal-v1",
          extractedAt: now,
          modality: "image",
          sourceKey: sourceKey,
          mimeType: mimeType,
          pageCount: 1,
        }),
        ContentType: "application/json",
      }),
    );
    await finishParsing(documentId, parsedKey, now);
    console.log(`[parse] OK: ${documentId} - image -> ${parsedKey}`);
    return;
  }

  const resp = await s3.send(
    new GetObjectCommand({ Bucket: StorageBucketName, Key: sourceKey }),
  );
  const bytes = new Uint8Array(await resp.Body!.transformToByteArray());
  let pages: Array<{ pageNumber: number; text: string }>;
  if (mimeType === "application/pdf") {
    pages = await extractPdfText(bytes);
  } else if (mimeType === DOCX_MIME_TYPE) {
    pages = [{ pageNumber: 1, text: docxToMarkdown(bytes) }];
  } else if (
    mimeType === "text/markdown" ||
    mimeType === "text/plain" ||
    mimeType === "text/html"
  ) {
    pages = [{ pageNumber: 1, text: new TextDecoder().decode(bytes) }];
  } else {
    // Documents stored before the MIME allow-list may be PDFs under another type.
    try {
      pages = await extractPdfText(bytes);
    } catch {
      pages = [{ pageNumber: 1, text: new TextDecoder().decode(bytes) }];
    }
  }

  const hasText = pages.some((p) => p.text && p.text.trim().length > 0);
  if (!hasText) {
    throw new ContentError("Document produced no extractable text");
  }
  const maxChunks = parseInt(process.env.MAX_CHUNKS_PER_DOCUMENT ?? "1000", 10);
  const maxTokens = parseInt(process.env.CHUNK_MAX_TOKENS ?? "700", 10);
  const textLength = pages.reduce((total, page) => total + page.text.length, 0);
  if (textLength > maxChunks * maxTokens * MAX_CHARS_PER_TOKEN) {
    throw new ContentError(`Document exceeds the ${maxChunks} chunk limit`);
  }

  // The web preview shows a Word file as the Markdown that was indexed.
  if (mimeType === DOCX_MIME_TYPE) {
    await s3.send(
      new PutObjectCommand({
        Bucket: StorageBucketName,
        Key: `parsed/${documentId}/v1/document.md`,
        Body: pages[0].text,
        ContentType: "text/markdown; charset=utf-8",
      }),
    );
  }
  const parsedKey = `parsed/${documentId}/v1/pages.json`;
  await s3.send(
    new PutObjectCommand({
      Bucket: StorageBucketName,
      Key: parsedKey,
      Body: JSON.stringify({
        documentId: documentId,
        parserVersion: mimeType === DOCX_MIME_TYPE ? "docx-v1" : "unpdf-v1",
        extractedAt: now,
        pageCount: pages.length,
        pages: pages,
      }),
      ContentType: "application/json",
    }),
  );

  await finishParsing(documentId, parsedKey, now);

  console.log(
    `[parse] OK: ${documentId} - ${pages.length} pages -> ${parsedKey}`,
  );
}

/** Reads one attribute of a parsed XML element, or "" when it or the element is missing. */
function attribute(node: XmlNode | undefined, name: string): string {
  const attributes = node?.[":@"] as Record<string, string> | undefined;

  return attributes?.[`@_${name}`] ?? "";
}

/** Returns the first direct child element with the tag. */
function childElement(
  node: XmlNode | undefined,
  tag: string,
): XmlNode | undefined {
  return children(node).find((child) => tagName(child) === tag);
}

/** Returns the child elements of a parsed XML element; text nodes have none. */
function children(node: XmlNode | undefined): XmlNode[] {
  if (!node) return [];
  const value = node[tagName(node)];

  return Array.isArray(value) ? (value as XmlNode[]) : [];
}

/** Turns body-level Word elements into Markdown blocks: paragraphs, headings, list items and tables. */
function docxBlocks(nodes: XmlNode[], context: DocxContext): string[] {
  const blocks: string[] = [];
  for (const node of nodes) {
    const tag = tagName(node);
    if (tag === "w:p") {
      const paragraph = paragraphMarkdown(node, context);
      if (paragraph) blocks.push(paragraph);
    } else if (tag === "w:tbl") {
      const table = tableMarkdown(node, context);
      if (table) blocks.push(table);
    } else {
      // Content controls and custom XML wrap ordinary paragraphs and tables.
      for (const block of docxBlocks(children(node), context)) {
        blocks.push(block);
      }
    }
  }

  return blocks;
}

/** Converts a Word file to Markdown, with comments as [Comment: ...] and highlights as [Highlight color: ...].
 * Only the body, comments and styles are unzipped, and only when their stated sizes fit the cap. */
function docxToMarkdown(bytes: Uint8Array): string {
  let files: Record<string, Uint8Array>;
  try {
    let totalBytes = 0;
    files = unzipSync(bytes, {
      filter: (file) => {
        if (!DOCX_PARTS.has(file.name)) return false;
        totalBytes += file.originalSize;
        if (totalBytes > MAX_DOCX_XML_BYTES) {
          throw new ContentError(
            `Word document exceeds the ${MAX_DOCX_XML_BYTES / 1024 / 1024} MB text limit`,
          );
        }
        return true;
      },
    });
  } catch (err) {
    if (err instanceof ContentError) throw err;
    throw new ContentError(
      `Could not read Word document: ${(err as Error).message}`,
    );
  }
  if (!files["word/document.xml"]) {
    throw new ContentError("Could not read Word document: no document body");
  }

  const context: DocxContext = {
    comments: new Map(),
    headingLevels: new Map(),
  };
  for (const comment of findAll(
    parseXml(files["word/comments.xml"]),
    "w:comment",
  )) {
    const text = inlineText(children(comment), context).replace(/\s+/g, " ");
    context.comments.set(attribute(comment, "w:id"), text.trim());
  }
  // Style ids are localized, but built-in style names stay English.
  for (const style of findAll(parseXml(files["word/styles.xml"]), "w:style")) {
    const name = attribute(
      childElement(style, "w:name"),
      "w:val",
    ).toLowerCase();
    const level =
      name === "title" ? 1 : Number(/^heading ([1-9])$/.exec(name)?.[1] ?? 0);
    if (level)
      context.headingLevels.set(
        attribute(style, "w:styleId"),
        Math.min(level, 6),
      );
  }
  const [body] = findAll(parseXml(files["word/document.xml"]), "w:body");

  return body ? docxBlocks(children(body), context).join("\n\n") : "";
}

/** Finds every element with the tag, without looking inside a match. */
function findAll(nodes: XmlNode[], tag: string): XmlNode[] {
  const found: XmlNode[] = [];
  for (const node of nodes) {
    if (tagName(node) === tag) {
      found.push(node);
      continue;
    }
    for (const match of findAll(children(node), tag)) found.push(match);
  }

  return found;
}

/** Returns a run's highlight color in words, such as "dark yellow", or "" when it has none. */
function highlightColor(run: XmlNode): string {
  const color = attribute(
    childElement(childElement(run, "w:rPr"), "w:highlight"),
    "w:val",
  );

  return color === "none" ? "" : color.replace(/([A-Z])/g, " $1").toLowerCase();
}

/** Joins the text of Word runs, with tabs, line breaks and comments in place. Neighboring runs
 * of one highlight color become a single [Highlight color: ...], since color can carry a code. */
function inlineText(nodes: XmlNode[], context: DocxContext): string {
  let text = "";
  let marked = "";
  let color = "";
  for (const node of nodes) {
    const tag = tagName(node);
    if (DOCX_SKIPPED_TAGS.has(tag)) continue;
    const part = nodeText(node, tag, context);
    if (tag === "w:r") {
      const runColor = highlightColor(node);
      if (runColor !== color) {
        text += markHighlight(marked, color);
        marked = "";
        color = runColor;
      }
      if (color) marked += part;
      else text += part;
    } else if (part) {
      // Bookmarks and proofing marks between runs have no text, so they keep a highlight open.
      text += markHighlight(marked, color) + part;
      marked = "";
      color = "";
    }
  }

  return text + markHighlight(marked, color);
}

/** Wraps highlighted text as [Highlight color: ...], keeping its outer spaces outside. */
function markHighlight(text: string, color: string): string {
  const [, before = "", body = "", after = ""] =
    /^(\s*)([\s\S]*?)(\s*)$/.exec(text) ?? [];
  if (!color || !body) return text;

  return `${before}[Highlight ${color}: ${body}]${after}`;
}

/** The text of one Word element: run text, a tab, a break, a comment or nested content. */
function nodeText(node: XmlNode, tag: string, context: DocxContext): string {
  if (tag === "w:t") {
    return children(node)
      .map((child) => String(child["#text"] ?? ""))
      .join("");
  }
  if (tag === "w:tab") return "\t";
  if (tag === "w:noBreakHyphen") return "-";
  if (tag === "w:br" || tag === "w:cr") return "\n";
  if (tag === "w:commentReference") {
    const comment = context.comments.get(attribute(node, "w:id"));
    return comment ? ` [Comment: ${comment}]` : "";
  }
  // Paragraphs inside text boxes and table cells sit on their own lines.
  if (tag === "w:p") return `\n${inlineText(children(node), context)}\n`;

  return inlineText(children(node), context);
}

/** One Word paragraph as Markdown: a heading by its style, a list item when numbered, else text.
 * Only the current properties count, not the old copy Word keeps for a tracked change. */
function paragraphMarkdown(paragraph: XmlNode, context: DocxContext): string {
  const text = inlineText(children(paragraph), context).trim();
  if (!text) return "";
  const properties = childElement(paragraph, "w:pPr");
  const level = context.headingLevels.get(
    attribute(childElement(properties, "w:pStyle"), "w:val"),
  );
  if (level) return `${"#".repeat(level)} ${text.replace(/\s+/g, " ")}`;
  const numbering = childElement(properties, "w:numPr");
  // Numbering id 0 turns off a list inherited from the style.
  if (
    numbering &&
    attribute(childElement(numbering, "w:numId"), "w:val") !== "0"
  ) {
    const depth =
      Number(attribute(childElement(numbering, "w:ilvl"), "w:val")) || 0;
    return `${"  ".repeat(depth)}- ${text}`;
  }

  return text;
}

/** Parses one unzipped Word part; a missing part is empty. */
function parseXml(bytes: Uint8Array | undefined): XmlNode[] {
  if (!bytes) return [];
  try {
    return xmlParser.parse(new TextDecoder().decode(bytes)) as XmlNode[];
  } catch (err) {
    throw new ContentError(
      `Could not read Word document: ${(err as Error).message}`,
    );
  }
}

/** One Word table as a Markdown table whose first row is the header. */
function tableMarkdown(table: XmlNode, context: DocxContext): string {
  const rows = findAll(children(table), "w:tr").map((row) =>
    findAll(children(row), "w:tc").flatMap((cell) => {
      const text = inlineText(children(cell), context)
        .replace(/\s+/g, " ")
        .trim()
        .replace(/[\\|]/g, "\\$&");
      // A merged cell keeps its columns, so later cells stay under their headers.
      // Word tables have at most 63 columns, so a larger span is not trusted.
      const span =
        Number(
          attribute(
            childElement(childElement(cell, "w:tcPr"), "w:gridSpan"),
            "w:val",
          ),
        ) || 1;
      return [
        text,
        ...Array<string>(Math.min(Math.max(span - 1, 0), 62)).fill(""),
      ];
    }),
  );
  const width = rows.reduce((widest, row) => Math.max(widest, row.length), 0);
  if (width === 0) return "";
  const line = (cells: string[]): string =>
    `| ${Array.from({ length: width }, (_, i) => cells[i] ?? "").join(" | ")} |`;

  return [
    line(rows[0]),
    line(Array<string>(width).fill("---")),
    ...rows.slice(1).map(line),
  ].join("\n");
}

/** Returns a parsed XML node's tag, "#text" for text. */
function tagName(node: XmlNode): string {
  return Object.keys(node).find((key) => key !== ":@") ?? "";
}
