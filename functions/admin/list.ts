import { QueryCommand } from "@aws-sdk/lib-dynamodb";
import type {
  APIGatewayProxyEventV2WithLambdaAuthorizer,
  APIGatewayProxyStructuredResultV2,
} from "aws-lambda";
import type { Document, DocumentRow } from "../types";
import {
  docId,
  dynamo,
  extractUserId,
  isDocumentInFlight,
  parseFolder,
} from "../utils";

const TableName = process.env.TABLE_NAME!;

/** GET /documents: lists every document the caller owns, newest first, with the empty folders
 * they made. ?folder= keeps only what is in that folder or under it. inFlight uses the upload
 * handler's rule, so the client can wait for a free slot. */
export async function handler(
  event: APIGatewayProxyEventV2WithLambdaAuthorizer<{ userId: string }>,
): Promise<APIGatewayProxyStructuredResultV2> {
  const { userId, response: authError } = extractUserId(event);
  if (authError) return authError;

  const parsed = parseFolder(event.queryStringParameters?.folder);
  if ("error" in parsed) {
    return {
      statusCode: 400,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ error: parsed.error }),
    };
  }
  const { folder } = parsed;
  const [allItems, folders] = await Promise.all([
    listDocuments(userId),
    listMarkers(userId, folder),
  ]);

  const nowMs = Date.now();
  const documents: Document[] = allItems
    .filter((doc) => (doc.folder ?? "").startsWith(folder))
    .map((doc) => ({
      documentId: docId(doc.pk),
      filename: doc.filename,
      folder: doc.folder ?? "",
      movingTo: doc.movingTo ?? null,
      title: doc.title,
      status: doc.status,
      userId: doc.userId,
      lastError: doc.lastError ?? null,
      retryCount: doc.retryCount ?? 0,
      failedStep: doc.failedStep ?? null,
      mimeType: doc.mimeType,
      tags: doc.tags ?? null,
      authors: doc.authors ?? null,
      year: doc.year ?? null,
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt,
      inFlight: isDocumentInFlight(doc, nowMs),
      sizeBytes: doc.countedBytes ?? null,
      chunkCount: doc.chunkCount ?? null,
    }));

  return {
    statusCode: 200,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      count: documents.length,
      documents: documents,
      folders: folders,
    }),
  };
}

async function listDocuments(userId: string): Promise<DocumentRow[]> {
  const documents: DocumentRow[] = [];
  let lastKey: Record<string, unknown> | undefined;
  do {
    const page = await dynamo.send(
      new QueryCommand({
        TableName: TableName,
        IndexName: "GSI2",
        KeyConditionExpression: "gsi2pk = :pk",
        ExpressionAttributeValues: { ":pk": `USER#${userId}` },
        ScanIndexForward: false,
        ExclusiveStartKey: lastKey,
      }),
    );
    documents.push(...((page.Items as DocumentRow[] | undefined) ?? []));
    lastKey = page.LastEvaluatedKey;
  } while (lastKey);

  return documents;
}

/** The empty-folder markers POST /folders made, at or under the prefix. */
async function listMarkers(userId: string, folder: string): Promise<string[]> {
  const markers: string[] = [];
  let lastKey: Record<string, unknown> | undefined;
  do {
    const page = await dynamo.send(
      new QueryCommand({
        TableName: TableName,
        KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
        ExpressionAttributeValues: {
          ":pk": `USER#${userId}`,
          ":prefix": `FOLDER#${folder}`,
        },
        ProjectionExpression: "sk",
        ExclusiveStartKey: lastKey,
      }),
    );
    markers.push(...(page.Items ?? []).map((item) => String(item.sk).slice(7)));
    lastKey = page.LastEvaluatedKey;
  } while (lastKey);

  return markers;
}
