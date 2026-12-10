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
const PARSED_STATUSES = new Set([
  "CHUNKED",
  "CHUNKING",
  "EMBEDDED",
  "EMBEDDING",
  "PARSED",
]);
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

/** GET /documents/{id}: returns one owned document and its chunk statuses; with ?file=1,
 * also a short-lived link to its stored file, and for a Word file to its Markdown, for the web preview. */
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
  // Only the web preview asks, so agents polling get_document never carry a file link.
  const fileKey =
    event.queryStringParameters?.file === "1" &&
    !NO_FILE_STATUSES.has(doc.status)
      ? doc.sourceKey
      : undefined;
  // A large document's chunk rows span several 1 MB query pages; signing does not wait on them.
  const [chunkItems, fileUrl, textUrl] = await Promise.all([
    listDocumentChunkItems(documentId, dynamo, TableName),
    fileKey ? signFileLink(fileKey, mimeType) : null,
    // The preview shows a Word file as the Markdown the parse stage indexed, once it exists.
    fileKey && mimeType === DOCX_MIME_TYPE && hasParsedText(doc)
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
      chunkCount: chunkItems.length,
      fileUrl: fileUrl,
      textUrl: textUrl,
    }),
  };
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

/** True once the parse stage has written the document's text, by the same rule reindex uses. */
function hasParsedText(doc: {
  status: string;
  failedStep?: string | null;
}): boolean {
  return (
    PARSED_STATUSES.has(doc.status) ||
    (doc.status === "FAILED" &&
      (doc.failedStep === "CHUNKING" || doc.failedStep === "EMBEDDING"))
  );
}
