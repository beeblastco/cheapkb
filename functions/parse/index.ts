import {
  ConditionalCheckFailedException,
  DynamoDBClient,
} from "@aws-sdk/client-dynamodb";
import {
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { SQSClient, SendMessageCommand } from "@aws-sdk/client-sqs";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import type {
  SQSBatchItemFailure,
  SQSBatchResponse,
  SQSEvent,
  SQSRecord,
} from "aws-lambda";
import { XMLParser } from "fast-xml-parser";
import { Unzip, UnzipInflate } from "fflate";
import { extractText, getDocumentProxy } from "unpdf";
import { handler as chunkHandler } from "../chunk";
import {
  ContentError,
  deleteS3Prefix,
  getDocument,
  matchesImageSignature,
  recordStageError,
  setDocumentStatus,
  startStage,
} from "../utils";

const dynamo = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const s3 = new S3Client({});
const sqs = new SQSClient({});
const TableName = process.env.TABLE_NAME!;
const StorageBucketName = process.env.STORAGE_BUCKET_NAME!;
const PipelineQueueUrl = process.env.PIPELINE_QUEUE_URL!;
const MAX_PDF_PAGES = 2000;
// No real text averages 16 characters per token, so longer text cannot fit the chunk cap.
// Rejecting it here keeps a 50 MB text file from exhausting the chunk stage's memory.
const MAX_CHARS_PER_TOKEN = 16;
// A larger document chunks in its own invocation, with a full timeout to itself.
const INLINE_CHUNK_LIMIT = 100;
// The longest delay SQS allows, equal to the queue's visibility timeout.
const CHUNK_RETRY_DELAY_SECONDS = 900;
const IMAGE_MIME_TYPES = new Set([
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
]);
const DOCX_MIME_TYPE =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
// Dense parsed XML takes up to about 70 times its size in memory, so 10 MB fits the 1 GB pipeline function.
const MAX_DOCX_XML_BYTES = 10 * 1024 * 1024;
// The zip is read in 64 KB pieces, so a part that inflates past the cap is stopped early.
const DOCX_CHUNK_BYTES = 64 * 1024;
// Word files hold a few dozen parts, and listing many more slows unzipping more than linearly.
const MAX_DOCX_ENTRIES = 10_000;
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
const DOCX_ATTRIBUTES = new Set(["w:fill", "w:id", "w:styleId", "w:val"]);
const xmlParser = new XMLParser({
  // The only switch that decodes numeric references such as &#8217; in this version.
  htmlEntities: true,
  // Only the attributes the converter reads are kept, which makes the parsed tree smaller.
  ignoreAttributes: (name: string) => !DOCX_ATTRIBUTES.has(name),
  parseAttributeValue: false,
  parseTagValue: false,
  preserveOrder: true,
  trimValues: false,
});

type XmlNode = Record<string, unknown>;
type DocxContext = {
  comments: Map<string, string>;
  headingLevels: Map<string, number>;
  // The color of the paragraph or cell around the text, so runs of that color are not marked again.
  mark: string;
};

/** Parse stage entry, called by the pipeline router with parse records. A record that is
 * alone in its invocation also chunks a small document, which saves one queue wait. */
export async function handler(
  event: SQSEvent,
  isOnlyRecord = false,
): Promise<SQSBatchResponse> {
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
      await parseDocument(
        documentId,
        sourceKey,
        mimeType ?? "",
        isOnlyRecord ? record : undefined,
      );
    } catch (err) {
      if (err instanceof ConditionalCheckFailedException) {
        console.log(
          `[parse] Document ${documentId} was deleted or already indexed, dropping`,
        );
        try {
          await deleteLeftoverText(documentId);
        } catch (cleanupErr) {
          console.error(
            `[parse] Could not remove leftover text of ${documentId}:`,
            cleanupErr,
          );
          batchItemFailures.push({ itemIdentifier: record.messageId });
        }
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

/** Deletes the parsed text of a document that was deleted while it was parsed, since the
 * delete may have cleared S3 before the text was written. A live document keeps its text. */
async function deleteLeftoverText(documentId: string): Promise<void> {
  const document = await getDocument(documentId, dynamo, TableName);
  if (document && document.status !== "DELETING") return;

  await deleteS3Prefix(`parsed/${documentId}/`, s3, StorageBucketName);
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

/** Marks the document PARSED, then chunks it here when given the record to run the chunk
 * stage with, or queues its chunk stage message. */
async function finishParsing(
  documentId: string,
  parsedKey: string,
  now: string,
  inlineRecord: SQSRecord | undefined,
): Promise<void> {
  await setDocumentStatus(documentId, TableName, "PARSED", now, true);
  const body = JSON.stringify({
    stage: "chunk",
    documentId: documentId,
    parsedKey: parsedKey,
  });
  if (inlineRecord) {
    // Parse retries do not count against the chunk stage, which starts at its first attempt.
    const { batchItemFailures } = await chunkHandler({
      Records: [
        {
          ...inlineRecord,
          attributes: {
            ...inlineRecord.attributes,
            ApproximateReceiveCount: "1",
          },
          body: body,
        },
      ],
    });
    if (batchItemFailures.length === 0) return;
  }

  // After a failed inline run some embeds may be working on their rows. An early retry would
  // overwrite those rows and bill them twice, so it waits as long as a redelivery does.
  await sqs.send(
    new SendMessageCommand({
      QueueUrl: PipelineQueueUrl,
      MessageBody: body,
      ...(inlineRecord ? { DelaySeconds: CHUNK_RETRY_DELAY_SECONDS } : {}),
    }),
  );
}

/** Extracts pages or image metadata from the raw upload and hands it to chunking.
 * Uploads are limited to PDF, Word, Markdown, plain text and the image types. */
async function parseDocument(
  documentId: string,
  sourceKey: string,
  mimeType: string,
  record: SQSRecord | undefined,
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
    await finishParsing(documentId, parsedKey, now, undefined);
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
    // Conversion depends only on the file, so any failure is final and not retried.
    try {
      pages = [{ pageNumber: 1, text: docxToMarkdown(bytes) }];
    } catch (err) {
      if (err instanceof ContentError) throw err;
      throw new ContentError(
        `Could not read Word document: ${(err as Error).message}`,
      );
    }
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

  const parsedKey = `parsed/${documentId}/v1/pages.json`;
  await Promise.all([
    // The web preview shows a Word file as the Markdown that was indexed.
    mimeType === DOCX_MIME_TYPE
      ? s3.send(
          new PutObjectCommand({
            Bucket: StorageBucketName,
            Key: `parsed/${documentId}/v1/document.md`,
            Body: pages[0].text,
            ContentType: "text/markdown; charset=utf-8",
          }),
        )
      : null,
    s3.send(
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
    ),
  ]);

  // One token per character overestimates nearly all text, so this keeps to small documents.
  const overlapTokens = parseInt(process.env.CHUNK_OVERLAP_TOKENS ?? "100", 10);
  const isSmall =
    textLength <= INLINE_CHUNK_LIMIT * (maxTokens - overlapTokens);
  await finishParsing(documentId, parsedKey, now, isSmall ? record : undefined);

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

/** Names the color of a run's or cell's properties, such as "Highlight dark yellow" or "Shading #C5E0B3".
 * Highlight is drawn over shading, so it wins; the exact shade is kept since each one can be a code. */
function colorMark(properties: XmlNode | undefined): string {
  const highlight = attribute(childElement(properties, "w:highlight"), "w:val");
  if (highlight && highlight !== "none") {
    return `Highlight ${highlight.replace(/([A-Z])/g, " $1").toLowerCase()}`;
  }
  const fill = attribute(
    childElement(properties, "w:shd"),
    "w:fill",
  ).toUpperCase();

  return /^[0-9A-F]{6}$/.test(fill) && fill !== "FFFFFF"
    ? `Shading #${fill}`
    : "";
}

/** Turns body-level Word elements into Markdown blocks: paragraphs, headings, list items and tables. */
function docxBlocks(nodes: XmlNode[], context: DocxContext): string[] {
  return nodes.flatMap((node) => {
    const tag = tagName(node);
    if (DOCX_SKIPPED_TAGS.has(tag)) return [];
    if (tag === "w:p")
      return [paragraphMarkdown(node, context)].filter(Boolean);
    if (tag === "w:tbl") return [tableMarkdown(node, context)].filter(Boolean);

    // Content controls and custom XML wrap ordinary paragraphs and tables.
    return docxBlocks(children(node), context);
  });
}

/** Converts a Word file to Markdown, with comments as [Comment: ...] and colors as [Highlight color: ...] or [Shading #hex: ...].
 * Only the body, comments and styles are unzipped, and unzipping stops once they pass the cap. */
function docxToMarkdown(bytes: Uint8Array): string {
  const files: Record<string, string> = {};
  let totalBytes = 0;
  let entries = 0;
  const unzip = new Unzip((file) => {
    entries += 1;
    if (entries > MAX_DOCX_ENTRIES) {
      throw new ContentError(
        `Word document has more than ${MAX_DOCX_ENTRIES} parts`,
      );
    }
    if (!DOCX_PARTS.has(file.name)) return;
    const decoder = new TextDecoder();
    files[file.name] = "";
    file.ondata = (err, data, final) => {
      if (err) throw err;
      // Count the bytes that come out, since a zip can state any size for a part.
      totalBytes += data.length;
      if (totalBytes > MAX_DOCX_XML_BYTES) {
        throw new ContentError(
          `Word document exceeds the ${MAX_DOCX_XML_BYTES / 1024 / 1024} MB text limit`,
        );
      }
      files[file.name] += decoder.decode(data, { stream: !final });
    };
    file.start();
  });
  unzip.register(UnzipInflate);
  for (let offset = 0; offset < bytes.length; offset += DOCX_CHUNK_BYTES) {
    unzip.push(
      bytes.subarray(offset, offset + DOCX_CHUNK_BYTES),
      offset + DOCX_CHUNK_BYTES >= bytes.length,
    );
  }
  if (!files["word/document.xml"]) {
    throw new ContentError("Could not read Word document: no document body");
  }

  const context: DocxContext = {
    comments: new Map(),
    headingLevels: new Map(),
    mark: "",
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
  return nodes.flatMap((node) =>
    tagName(node) === tag ? [node] : findAll(children(node), tag),
  );
}

/** Joins the text of Word runs, with tabs, line breaks and comments in place. Neighboring runs of one
 * highlight or shade become a single [Highlight color: ...] or [Shading #hex: ...], since color can carry a code. */
function inlineText(nodes: XmlNode[], context: DocxContext): string {
  let text = "";
  let marked = "";
  let mark = "";
  for (const node of nodes) {
    const tag = tagName(node);
    if (DOCX_SKIPPED_TAGS.has(tag)) continue;
    const part = nodeText(node, context);
    // Runs without text, such as page break marks, keep a highlight open.
    if (tag === "w:r" && !part) continue;
    if (tag === "w:r") {
      const color = colorMark(childElement(node, "w:rPr"));
      const runMark = color === context.mark ? "" : color;
      if (runMark !== mark) {
        text += markColor(marked, mark);
        marked = "";
        mark = runMark;
      }
      if (mark) marked += part;
      else text += part;
    } else if (part) {
      // Bookmarks and proofing marks between runs have no text, so they keep a mark open.
      text += markColor(marked, mark) + part;
      marked = "";
      mark = "";
    }
  }

  return text + markColor(marked, mark);
}

/** Wraps colored text as [mark: ...], such as [Highlight yellow: ...], keeping its outer spaces outside. */
function markColor(text: string, mark: string): string {
  const body = text.trim();
  if (!mark || !body) return text;

  return text.replace(body, () => `[${mark}: ${body}]`);
}

/** The text of a paragraph or cell, marked once with its own highlight or shade, since that colors all of it. */
function markedText(
  node: XmlNode,
  properties: XmlNode | undefined,
  context: DocxContext,
): string {
  const color = colorMark(properties);
  const mark = color || context.mark;
  const text = inlineText(children(node), { ...context, mark: mark });

  return markColor(text, mark === context.mark ? "" : mark);
}

/** The text of one Word element: run text, a tab, a break, a comment or nested content. */
function nodeText(node: XmlNode, context: DocxContext): string {
  const tag = tagName(node);
  if (tag === "w:t") {
    return children(node)
      .map((child) => String(child["#text"] ?? ""))
      .join("");
  }
  if (tag === "w:tab") return "\t";
  if (tag === "w:noBreakHyphen") return "-";
  if (tag === "w:br" || tag === "w:cr") return "\n";
  if (tag === "w:commentReference") {
    // Word references each comment once, so a repeated reference cannot copy its text again.
    const id = attribute(node, "w:id");
    const comment = context.comments.get(id);
    context.comments.delete(id);
    return comment ? ` [Comment: ${comment}]` : "";
  }
  // Paragraphs inside text boxes and table cells sit on their own lines.
  if (tag === "w:p") {
    return `\n${markedText(node, childElement(node, "w:pPr"), context)}\n`;
  }

  return inlineText(children(node), context);
}

/** One Word paragraph as Markdown: a heading by its style, a list item when numbered, else text.
 * Only the current properties count, not the old copy Word keeps for a tracked change. */
function paragraphMarkdown(paragraph: XmlNode, context: DocxContext): string {
  const properties = childElement(paragraph, "w:pPr");
  const text = markedText(paragraph, properties, context).trim();
  if (!text) return "";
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
    // Word has list levels 0 to 8.
    const level = Number(attribute(childElement(numbering, "w:ilvl"), "w:val"));
    const depth = Math.min(Math.max(level || 0, 0), 8);
    return `${"  ".repeat(depth)}- ${text}`;
  }

  return text;
}

/** Parses one unzipped Word part; a missing part is empty. */
function parseXml(xml: string | undefined): XmlNode[] {
  return xml ? (xmlParser.parse(xml) as XmlNode[]) : [];
}

/** One Word table as a Markdown table whose first row is the header. */
function tableMarkdown(table: XmlNode, context: DocxContext): string {
  // Rows and cells deleted as tracked changes are left out, as with deleted text.
  const rows = findAll(children(table), "w:tr")
    .filter((row) => !childElement(childElement(row, "w:trPr"), "w:del"))
    .map((row) =>
      findAll(children(row), "w:tc")
        .filter(
          (cell) => !childElement(childElement(cell, "w:tcPr"), "w:cellDel"),
        )
        .slice(0, 63)
        .flatMap((cell) => {
          // A shaded cell, such as a code in a legend, carries its shade like coded text does.
          const text = markedText(cell, childElement(cell, "w:tcPr"), context)
            .replace(/\s+/g, " ")
            .trim()
            .replace(/[\\|]/g, "\\$&");
          // A merged cell keeps its columns, so later cells stay under their headers.
          // Word tables have at most 63 columns, so wider spans and tables are cut there.
          const span =
            Math.trunc(
              Number(
                attribute(
                  childElement(childElement(cell, "w:tcPr"), "w:gridSpan"),
                  "w:val",
                ),
              ),
            ) || 1;
          return [
            text,
            ...Array<string>(Math.min(Math.max(span - 1, 0), 62)).fill(""),
          ];
        }),
    );
  const width = Math.min(
    rows.reduce((widest, row) => Math.max(widest, row.length), 0),
    63,
  );
  if (width === 0) return "";
  // GitHub Markdown fills short rows with empty cells, so only the header is padded.
  const header = Array.from({ length: width }, (_, i) => rows[0][i] ?? "");

  return [
    header,
    Array<string>(width).fill("---"),
    ...rows.slice(1).map((row) => row.slice(0, width)),
  ]
    .map((cells) => `| ${cells.join(" | ")} |`)
    .join("\n");
}

/** Returns a parsed XML node's tag, "#text" for text. */
function tagName(node: XmlNode): string {
  return Object.keys(node).find((key) => key !== ":@") ?? "";
}
