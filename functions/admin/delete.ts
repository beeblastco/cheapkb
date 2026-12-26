import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import { HeadObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { S3VectorsClient } from "@aws-sdk/client-s3vectors";
import { DeleteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import type {
  APIGatewayProxyEventV2WithLambdaAuthorizer,
  APIGatewayProxyStructuredResultV2,
} from "aws-lambda";
import type { ChunkItem, DocumentRow } from "../types";
import {
  deleteContentClaims,
  deleteDocumentChunkRecords,
  deleteDocumentS3Data,
  deleteDocumentVectors,
  deleteS3Prefix,
  dynamo,
  extractUserId,
  isOwnedInScope,
  getDocument,
  updateStorageBytes,
} from "../utils";

const s3 = new S3Client({});
const vectors = new S3VectorsClient({});
const TableName = process.env.TABLE_NAME!;
const AccountsTableName = process.env.ACCOUNTS_TABLE_NAME!;
const StorageBucketName = process.env.STORAGE_BUCKET_NAME!;
const VectorBucketName = process.env.VECTOR_BUCKET_NAME!;
const VectorIndexName = process.env.VECTOR_INDEX_NAME!;
// Matches the update handler's lease TTL. A live edit could outlive this delete if
// its handler times out, so delete waits; reset and S3 removal rely on its cleanup.
const UPDATE_LEASE_TTL_MS = 5 * 60 * 1000;

/** DELETE /documents/{id}: removes an owned document's vectors, S3 data and rows. */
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

  const doc = await getDocument(documentId, dynamo, TableName, Boolean(scope));
  if (!isOwnedInScope(doc, userId, scope)) {
    return {
      statusCode: 404,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ error: "Document not found" }),
    };
  }

  // Pipeline stages refuse to write to a DELETING document, so nothing they write after
  // this point outlives the cleanup below. Only this delete sets countedBytes after the
  // mark, for a legacy document, so the refund uses the value the mark returns.
  let countedBytes: number | undefined;
  try {
    ({ countedBytes } = await markDeleting(documentId, null, scope));
  } catch (error) {
    if (!(error instanceof ConditionalCheckFailedException)) throw error;
    return markRefusedResponse(documentId, userId, scope);
  }

  // Older documents have no countedBytes, so the size is read and saved before
  // the source is deleted; a retry then refunds it. Other errors stop the delete.
  let sourceSize = 0;
  if (typeof countedBytes !== "number" && doc.sourceKey) {
    try {
      const head = await s3.send(
        new HeadObjectCommand({
          Bucket: StorageBucketName,
          Key: doc.sourceKey,
        }),
      );
      sourceSize = head.ContentLength ?? 0;
      await dynamo.send(
        new UpdateCommand({
          TableName: TableName,
          Key: { pk: `DOC#${documentId}`, sk: "META" },
          UpdateExpression: "SET countedBytes = :b",
          ConditionExpression: "attribute_exists(pk)",
          ExpressionAttributeValues: { ":b": sourceSize },
        }),
      );
    } catch (err) {
      if ((err as Error).name !== "NotFound") {
        console.error("[delete] source size:", err);
        await markDeleting(documentId, "Delete did not finish, try again");
        return {
          statusCode: 500,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            documentId: documentId,
            deleted: false,
            warnings: ["source size"],
          }),
        };
      }
    }
  }
  // The three deletes are independent, so they run together and every failure is
  // still reported. The chunk rows and META go only after all three succeed.
  const [vectorResult, derivedResult, sourceResult] = await Promise.allSettled([
    deleteDocumentVectors(
      documentId,
      dynamo,
      vectors,
      TableName,
      VectorBucketName,
      VectorIndexName,
    ),
    deleteDocumentS3Data(documentId, s3, StorageBucketName),
    doc.sourceKey
      ? deleteS3Prefix(doc.sourceKey, s3, StorageBucketName)
      : undefined,
  ]);
  const errors: string[] = [];
  let chunkItems: ChunkItem[] = [];
  if (vectorResult.status === "fulfilled") {
    chunkItems = vectorResult.value;
  } else {
    console.error("[delete] vectors:", vectorResult.reason);
    errors.push("vectors");
  }
  if (derivedResult.status === "rejected") {
    console.error("[delete] derived data:", derivedResult.reason);
    errors.push("derived data");
  }
  if (sourceResult.status === "rejected") {
    console.error("[delete] source:", sourceResult.reason);
    errors.push("source");
  }

  if (errors.length > 0) {
    await markDeleting(documentId, "Delete did not finish, try again");
    return {
      statusCode: 500,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        documentId: documentId,
        deleted: false,
        warnings: errors,
      }),
    };
  }

  const decrement =
    typeof countedBytes === "number" ? countedBytes : sourceSize;
  try {
    await updateStorageBytes(
      doc.userId,
      AccountsTableName,
      -decrement,
      `delete:${documentId}`,
    );
    await deleteDocumentChunkRecords(chunkItems, dynamo, TableName);
    await deleteNameRow(documentId, doc);
    await deleteContentClaims(
      doc,
      [doc.contentSha256, doc.pendingContentSha256],
      dynamo,
      TableName,
    );
    await dynamo.send(
      new DeleteCommand({
        TableName: TableName,
        Key: { pk: `DOC#${documentId}`, sk: "META" },
      }),
    );
  } catch (err) {
    console.error("[delete] dynamo:", err);
    await markDeleting(documentId, "Delete did not finish, try again");
    return {
      statusCode: 500,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        documentId: documentId,
        deleted: false,
        warnings: ["dynamo"],
      }),
    };
  }

  return {
    statusCode: 200,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ documentId: documentId, deleted: true }),
  };
}

/** A move may have finished between the handler's read and the mark, which froze the row, so
 * the name comes from the row now; the condition keeps a new upload's name row. */
async function deleteNameRow(
  documentId: string,
  doc: DocumentRow,
): Promise<void> {
  const { dedupeKey } =
    (await getDocument(documentId, dynamo, TableName)) ?? doc;
  try {
    await dynamo.send(
      new DeleteCommand({
        TableName: TableName,
        Key: { pk: `USER#${doc.userId}`, sk: `DOCUMENT#${dedupeKey}` },
        ConditionExpression:
          "attribute_not_exists(pk) OR documentId = :documentId",
        ExpressionAttributeValues: { ":documentId": documentId },
      }),
    );
  } catch (error) {
    if (!(error instanceof ConditionalCheckFailedException)) throw error;
  }
}

/** A failed delete stays DELETING so in-flight pipeline work still cannot write
 * to it; lastError tells the user to delete again. Returns the counted bytes to refund. */
async function markDeleting(
  documentId: string,
  lastError: string | null,
  scope = "",
): Promise<{ countedBytes?: number }> {
  const now = new Date().toISOString();
  const result = await dynamo.send(
    new UpdateCommand({
      TableName: TableName,
      Key: { pk: `DOC#${documentId}`, sk: "META" },
      UpdateExpression:
        "SET #s = :s, lastError = :e, failedStep = :f, updatedAt = :t",
      // Never take over a live edit lease; a DELETING row always passes.
      // A folder key's delete holds only while the document is, and stays, in its folder.
      ConditionExpression: `attribute_exists(pk) AND (#s <> :updating OR updatedAt < :leaseCutoff)${scope ? " AND begins_with(folder, :scope) AND (attribute_not_exists(movingTo) OR begins_with(movingTo, :scope))" : ""}`,
      ExpressionAttributeNames: { "#s": "status" },
      ExpressionAttributeValues: {
        ...(scope ? { ":scope": scope } : {}),
        ":leaseCutoff": new Date(
          Date.now() - UPDATE_LEASE_TTL_MS,
        ).toISOString(),
        ":updating": "UPDATING",
        ":e": lastError,
        ":f": lastError ? "DELETE" : null,
        ":s": "DELETING",
        ":t": now,
      },
      ReturnValues: "ALL_NEW",
    }),
  );

  return {
    countedBytes: (result.Attributes as DocumentRow | undefined)?.countedBytes,
  };
}

/** The first mark fails when the row vanished, left the key's folder or an edit lease is
 * live; tell them apart. */
async function markRefusedResponse(
  documentId: string,
  userId: string,
  scope: string,
): Promise<APIGatewayProxyStructuredResultV2> {
  const current = await getDocument(documentId, dynamo, TableName);
  if (!isOwnedInScope(current, userId, scope)) {
    return {
      statusCode: 404,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ error: "Document not found" }),
    };
  }

  return {
    statusCode: 409,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ error: "Document is being edited, try again" }),
  };
}
