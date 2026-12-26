import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type {
  APIGatewayProxyEventV2WithLambdaAuthorizer,
  APIGatewayProxyStructuredResultV2,
} from "aws-lambda";
import {
  chunkId,
  docId,
  dynamo,
  extractUserId,
  isOwnedInScope,
  getDocument,
  hasParsedText,
  listDocumentChunkItems,
} from "../utils";

const s3 = new S3Client({});
const TableName = process.env.TABLE_NAME!;
const StorageBucketName = process.env.STORAGE_BUCKET_NAME!;
// Links are signed at the start of a 5-minute window, so reopening a file in that window
// gets the same URL and the browser's cached copy; each link lives 5 to 10 minutes.
const FILE_URL_WINDOW_SECONDS = 300;
// An UPLOADED document's file has not landed yet, and a deleting one's is going.
const NO_FILE_STATUSES = new Set(["DELETING", "UPLOADED"]);
const DOCX_MIME_TYPE =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
// The upload's allowed types, which the browser renders as themselves. Files stored before
// that list, HTML included, read as plain text.
const INLINE_MIME_TYPES = new Set([
  "application/pdf",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
  "text/markdown",
  "text/plain",
]);
const DEFAULT_TEXT_LIMIT_CHARS = 100_000;
const MAX_TEXT_LIMIT_CHARS = 1_000_000;

/** GET /documents/{id}: returns one owned document and its chunk statuses; with ?file=1,
 * also a short-lived link to its stored file, and for a Word file to its Markdown, for the web preview.
 * With ?chunks=0 it leaves the chunk rows unread and takes chunkCount from the document row.
 * With ?text=formatted or ?text=raw (and ?offset= and ?limit= character counts), returns that slice
 * of the text the parse stage stored instead: formatted keeps its Markdown and page breaks, raw is
 * the file's own stored text exactly, except for a Word file, whose Markdown renders down to plain
 * words. Slices page with offsetChars and nextOffsetChars, so a long
 * document takes several reads and no response is unbounded. */
export async function handler(
  event: APIGatewayProxyEventV2WithLambdaAuthorizer<{
    userId: string;
    folder?: string;
  }>,
): Promise<APIGatewayProxyStructuredResultV2> {
  const { userId, folder: scope, response: authError } = extractUserId(event);
  if (authError) return authError;

  const documentId = event.pathParameters?.id;
  if (!documentId) {
    return {
      statusCode: 400,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ error: "Document ID is required" }),
    };
  }

  const query = event.queryStringParameters ?? {};
  const textFormat = query.text;
  const offsetChars = parseCharCount(query.offset, 0);
  const limitChars = parseCharCount(query.limit, DEFAULT_TEXT_LIMIT_CHARS);
  if (
    textFormat !== undefined &&
    ((textFormat !== "formatted" && textFormat !== "raw") ||
      offsetChars === null ||
      limitChars === null ||
      limitChars < 1 ||
      limitChars > MAX_TEXT_LIMIT_CHARS)
  ) {
    return {
      statusCode: 400,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        error:
          "text must be formatted or raw, offset a non-negative integer, limit 1 to 1000000",
      }),
    };
  }

  // A folder key reads strongly, so a document just moved out of its folder stays hidden.
  const doc = await getDocument(documentId, dynamo, TableName, Boolean(scope));
  if (!isOwnedInScope(doc, userId, scope)) {
    return {
      statusCode: 404,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ error: "Document not found" }),
    };
  }

  const mimeType = doc.mimeType ?? "";

  if (textFormat !== undefined) {
    const unavailable = {
      statusCode: 409,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        error: mimeType.startsWith("image/")
          ? "Images have no text to retrieve"
          : "Document text is not available yet",
      }),
    };
    if (
      mimeType.startsWith("image/") ||
      !hasParsedText(doc.status, doc.failedStep)
    ) {
      return unavailable;
    }
    let formatted: string;
    try {
      formatted = await readParsedText(documentId);
    } catch (err) {
      if ((err as { name?: string }).name === "NoSuchKey") return unavailable;
      throw err;
    }
    if (formatted.length === 0) return unavailable;
    const fullText =
      textFormat === "raw" ? toPlainText(formatted, mimeType) : formatted;
    // A folder key rechecked after the read, so a document moved out while its pages
    // loaded does not deliver text the key can no longer reach.
    if (scope) {
      const current = await getDocument(documentId, dynamo, TableName, true);
      if (!isOwnedInScope(current, userId, scope)) {
        return {
          statusCode: 409,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            error:
              "Document moved out of the folder while its text was being read",
          }),
        };
      }
    }
    // Slice on character boundaries, never between the halves of a surrogate pair.
    let start = offsetChars ?? 0;
    if (
      start < fullText.length &&
      fullText.charCodeAt(start) >= 0xdc00 &&
      fullText.charCodeAt(start) <= 0xdfff
    ) {
      start += 1;
    }
    let end = Math.min(
      start + (limitChars ?? DEFAULT_TEXT_LIMIT_CHARS),
      fullText.length,
    );
    if (
      end > start &&
      fullText.charCodeAt(end - 1) >= 0xd800 &&
      fullText.charCodeAt(end - 1) <= 0xdbff
    ) {
      end -= 1;
    }
    const text = fullText.slice(start, end);

    return {
      statusCode: 200,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        documentId: docId(doc.pk),
        title: doc.title,
        mimeType: doc.mimeType,
        status: doc.status,
        contentSha256: doc.contentSha256 ?? null,
        updatedAt: doc.updatedAt,
        format: textFormat,
        text: text,
        offsetChars: start,
        returnedChars: text.length,
        totalChars: fullText.length,
        nextOffsetChars: end < fullText.length ? end : null,
      }),
    };
  }

  // Only the web preview asks, so agents polling get_document never carry a file link.
  const fileKey =
    event.queryStringParameters?.file === "1" &&
    !NO_FILE_STATUSES.has(doc.status)
      ? doc.sourceKey
      : undefined;
  const skipChunks = query.chunks === "0";
  // A large document's chunk rows span several 1 MB query pages; signing does not wait on them.
  const [chunkItems, fileUrl, textUrl] = await Promise.all([
    skipChunks ? [] : listDocumentChunkItems(documentId, dynamo, TableName),
    fileKey ? signFileLink(fileKey, mimeType) : null,
    // The preview shows a Word file as the Markdown the parse stage indexed, once it exists.
    fileKey &&
    mimeType === DOCX_MIME_TYPE &&
    hasParsedText(doc.status, doc.failedStep)
      ? signFileLink(
          `parsed/${documentId}/v1/document.md`,
          "text/plain; charset=utf-8",
        )
      : null,
  ]);

  return {
    statusCode: 200,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      document: {
        documentId: docId(doc.pk),
        title: doc.title,
        status: doc.status,
        lastError: doc.lastError ?? null,
        retryCount: doc.retryCount ?? 0,
        failedStep: doc.failedStep ?? null,
        mimeType: doc.mimeType,
        tags: doc.tags ?? null,
        authors: doc.authors ?? null,
        year: doc.year ?? null,
        contentSha256: doc.contentSha256 ?? null,
        createdAt: doc.createdAt,
        updatedAt: doc.updatedAt,
      },
      chunks: chunkItems.map((c) => ({
        chunkId: chunkId(c.sk),
        pageStart: c.pageStart,
        pageEnd: c.pageEnd,
        tokenCount: c.tokenCount,
        status: c.status,
      })),
      chunkCount: skipChunks ? (doc.chunkCount ?? 0) : chunkItems.length,
      fileUrl: fileUrl,
      textUrl: textUrl,
    }),
  };
}

/** Parses a non-negative integer query value, or null when it is not one. */
function parseCharCount(
  value: string | undefined,
  fallback: number,
): number | null {
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value)) return null;
  const parsed = Number(value);

  return Number.isSafeInteger(parsed) ? parsed : null;
}

/** Reads the parse stage's stored pages and joins their text in page order. */
async function readParsedText(documentId: string): Promise<string> {
  const resp = await s3.send(
    new GetObjectCommand({
      Bucket: StorageBucketName,
      Key: `parsed/${documentId}/v1/pages.json`,
    }),
  );
  const stored = JSON.parse(await resp.Body!.transformToString()) as {
    pages?: Array<{ text?: unknown }>;
  };

  return (stored.pages ?? [])
    .map((page) => (typeof page.text === "string" ? page.text : ""))
    .join("\n\n");
}

/** Signs a short-lived link to a stored object. A Word file downloads, the inline types keep
 * their type, and anything else reads as plain text, so a stored HTML file never runs. */
async function signFileLink(key: string, mimeType: string): Promise<string> {
  const windowMs = FILE_URL_WINDOW_SECONDS * 1000;
  const isDocx = mimeType === DOCX_MIME_TYPE;

  return getSignedUrl(
    s3,
    new GetObjectCommand({
      Bucket: StorageBucketName,
      Key: key,
      ResponseCacheControl: `private, max-age=${FILE_URL_WINDOW_SECONDS}`,
      ResponseContentDisposition: isDocx ? "attachment" : "inline",
      ResponseContentType:
        INLINE_MIME_TYPES.has(mimeType) || isDocx
          ? mimeType
          : "text/plain; charset=utf-8",
    }),
    {
      expiresIn: 2 * FILE_URL_WINDOW_SECONDS,
      // Signed at the window's start, so a reopen within it gets the same URL and cached file.
      signingDate: new Date(Math.floor(Date.now() / windowMs) * windowMs),
    },
  );
}

/** Splits one Markdown table row into its trimmed cells, undoing \| and \\ escapes. */
function splitTableRow(row: string): string[] {
  const body = row.replace(/^\||\|$/g, "");
  const cells: string[] = [];
  let cell = "";
  for (let i = 0; i < body.length; i += 1) {
    const char = body[i];
    if (char === "\\" && (body[i + 1] === "|" || body[i + 1] === "\\")) {
      cell += body[i + 1];
      i += 1;
    } else if (char === "|") {
      cells.push(cell);
      cell = "";
    } else {
      cell += char;
    }
  }
  cells.push(cell);

  return cells.map((value) => value.trim());
}

/** Renders stored text as plain text. Only a Word file's stored text is a Markdown conversion
 * rather than the file's own text, so only it changes: its marks unwrap and its headings, lists
 * and tables come off. Every other type's stored text is the file's own (or, for a PDF, its
 * extracted) text, returned exactly as stored. */
function toPlainText(formatted: string, mimeType: string): string {
  if (mimeType !== DOCX_MIME_TYPE) {
    return formatted;
  }
  const source = unwrapMarks(formatted);

  return source
    .split("\n")
    .flatMap((line) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("|")) {
        return [line.replace(/^#{1,6}\s+/, "").replace(/^\s*-\s+/, "")];
      }
      if (/^\|[\s:|-]+$/.test(trimmed) && trimmed.includes("---")) return [];
      const cells = splitTableRow(trimmed);

      return [cells.join("\t")];
    })
    .join("\n");
}

/** Unwraps Word marks ([Comment: ...], [Highlight color: ...], [Shading #hex: ...]) to the words
 * they wrap, matching brackets by depth so nested marks and brackets inside comments survive. */
function unwrapMarks(text: string): string {
  let result = "";
  let index = 0;
  while (index < text.length) {
    const open = text.indexOf("[", index);
    if (open === -1) {
      result += text.slice(index);
      break;
    }
    const prefix =
      /^\[(?:Comment|Highlight [^\]:]+|Shading #[0-9A-Fa-f]{6}): /.exec(
        text.slice(open),
      );
    if (!prefix) {
      result += text.slice(index, open + 1);
      index = open + 1;
      continue;
    }
    const start = open + prefix[0].length;
    let depth = 1;
    let cursor = start;
    while (cursor < text.length && depth > 0) {
      if (text[cursor] === "[") depth += 1;
      else if (text[cursor] === "]") depth -= 1;
      cursor += 1;
    }
    if (depth !== 0) {
      result += text.slice(index, open + 1);
      index = open + 1;
      continue;
    }
    result +=
      text.slice(index, open) + unwrapMarks(text.slice(start, cursor - 1));
    index = cursor;
  }

  return result;
}
