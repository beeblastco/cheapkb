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
  getDocumentsById,
  isDocumentInFlight,
  isOwnedInScope,
  parseFolder,
} from "../utils";

const TableName = process.env.TABLE_NAME!;

/** GET /documents: lists every document the caller owns, newest first, with the empty folders
 * they made. ?folder= keeps only what is in that folder or under it. inFlight uses the upload
 * handler's rule, so the client can wait for a free slot. */
export async function handler(
  event: APIGatewayProxyEventV2WithLambdaAuthorizer<{
    userId: string;
    folder?: string;
  }>,
): Promise<APIGatewayProxyStructuredResultV2> {
  const { userId, folder: scope, response: authError } = extractUserId(event);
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
  if (!folder.startsWith(scope)) {
    return {
      statusCode: 403,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        error: "This key cannot list outside its folder",
      }),
    };
  }
  const [allItems, folders] = await Promise.all([
    listDocuments(userId),
    listMarkers(userId, folder),
  ]);
  let items = allItems.filter((doc) => (doc.folder ?? "").startsWith(folder));
  // The index lags a move, so a folder key checks each row it would show against the table.
  if (scope) {
    const rows = await getDocumentsById(
      items.map((doc) => docId(doc.pk)),
      TableName,
    );
    // Kept in the index's newest-first order; BatchGet answers in any order.
    items = items
      .map((doc) => rows.get(docId(doc.pk)))
      .filter((doc) => isOwnedInScope(doc, userId, folder));
  }

  const nowMs = Date.now();
  const documents: Document[] = items.map((doc) => ({
    documentId: docId(doc.pk),
    filename: doc.filename,
    folder: doc.folder ?? "",
    // A folder key never learns a path outside its folder, even where a document is going.
    movingTo: doc.movingTo?.startsWith(scope) ? doc.movingTo : null,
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
