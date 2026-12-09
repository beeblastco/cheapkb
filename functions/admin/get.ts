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
// Long enough to open a preview, short enough that a leaked link soon stops working.
const FILE_URL_TTL_SECONDS = 300;
// An UPLOADED document's file has not landed yet, and a deleting one's is going.
const NO_FILE_STATUSES = new Set(["DELETING", "UPLOADED"]);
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
 * also a short-lived link to its stored file that the web app previews. */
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

  // A large document's chunk rows span several 1 MB query pages.
  const chunkItems = await listDocumentChunkItems(
    documentId,
    dynamo,
    TableName,
  );
  const mimeType = doc.mimeType ?? "";
  // Only the web preview asks, so agents polling get_document never carry a file link.
  const fileUrl =
    event.queryStringParameters?.file === "1" &&
    doc.sourceKey &&
    !NO_FILE_STATUSES.has(doc.status)
      ? await getSignedUrl(
          s3,
          new GetObjectCommand({
            Bucket: StorageBucketName,
            Key: doc.sourceKey,
            ResponseContentDisposition: "inline",
            ResponseContentType: INLINE_MIME_TYPES.has(mimeType)
              ? mimeType
              : "text/plain; charset=utf-8",
          }),
          { expiresIn: FILE_URL_TTL_SECONDS },
        )
      : null;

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
    }),
  };
}
