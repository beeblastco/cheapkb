import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import { DeleteObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { SendMessageBatchCommand, SQSClient } from "@aws-sdk/client-sqs";
import {
  BatchWriteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import type {
  APIGatewayProxyEventV2WithLambdaAuthorizer,
  APIGatewayProxyStructuredResultV2,
} from "aws-lambda";
import type { DocumentRow, MoveMessage } from "../types";
import {
  checkRateLimit,
  createDedupeKey,
  docId,
  dynamo,
  extractUserId,
  parseFolder,
} from "../utils";

const s3 = new S3Client({});
const sqs = new SQSClient({});
const TableName = process.env.TABLE_NAME!;
const RateLimitsTableName = process.env.RATE_LIMITS_TABLE_NAME!;
const StorageBucketName = process.env.STORAGE_BUCKET_NAME!;
const PipelineQueueUrl = process.env.PIPELINE_QUEUE_URL!;
const BATCH_SIZE = 25;
// SQS sends at most 10 messages per batch.
const SEND_BATCH = 10;

/** POST, PATCH and DELETE /folders: creates an empty folder, moves or renames a folder with
 * everything under it, or deletes it. Folders are path prefixes on documents, like S3 keys. */
export async function handler(
  event: APIGatewayProxyEventV2WithLambdaAuthorizer<{ userId: string }>,
): Promise<APIGatewayProxyStructuredResultV2> {
  const { userId, response: authError } = extractUserId(event);
  if (authError) return authError;

  const { allowed } = await checkRateLimit(
    userId,
    RateLimitsTableName,
    "FOLDER",
    60,
    60,
  );
  if (!allowed) {
    return json(429, { error: "Rate limit exceeded. Try again later." });
  }

  let body: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(event.body || "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      body = parsed as Record<string, unknown>;
    }
  } catch (err) {
    return json(400, { error: `Invalid JSON: ${(err as Error).message}` });
  }

  try {
    const { method } = event.requestContext.http;
    if (method === "DELETE") {
      const path = readPath(event.queryStringParameters?.path);
      if ("error" in path) return json(400, { error: path.error });
      return await deleteFolder(userId, path.folder);
    }
    if (method === "PATCH") {
      const from = readPath(body.from);
      if ("error" in from) return json(400, { error: from.error });
      const to = readPath(body.to);
      if ("error" in to) return json(400, { error: to.error });
      return await moveFolder(userId, from.folder, to.folder);
    }

    const path = readPath(body.path);
    if ("error" in path) return json(400, { error: path.error });
    await putMarker(userId, path.folder);
    return json(201, { folder: path.folder });
  } catch (error) {
    console.error("[folders]", error);
    return json(500, { error: "Folder change failed. Try again." });
  }
}

/** Marks every document under the folder deleting and deletes its source, as an account reset
 * does; the cleanup adapter then removes its data and subtracts its bytes. */
async function deleteFolder(
  userId: string,
  folder: string,
): Promise<APIGatewayProxyStructuredResultV2> {
  const documents = await listDocuments(userId, folder);
  for (let start = 0; start < documents.length; start += BATCH_SIZE) {
    const batch = documents.slice(start, start + BATCH_SIZE);
    const marked = await Promise.all(batch.map(markDeleting));
    await Promise.all(
      batch
        .filter((document, index) => marked[index] && document.sourceKey)
        .map((document) =>
          s3.send(
            new DeleteObjectCommand({
              Bucket: StorageBucketName,
              Key: document.sourceKey,
            }),
          ),
        ),
    );
  }
  await deleteMarkers(userId, folder);

  return json(202, { folder: folder, deletingDocuments: documents.length });
}

async function deleteMarkers(userId: string, folder: string): Promise<void> {
  const markers = await listMarkers(userId, folder);
  for (let start = 0; start < markers.length; start += BATCH_SIZE) {
    await dynamo.send(
      new BatchWriteCommand({
        RequestItems: {
          [TableName]: markers.slice(start, start + BATCH_SIZE).map((path) => ({
            DeleteRequest: {
              Key: { pk: `USER#${userId}`, sk: `FOLDER#${path}` },
            },
          })),
        },
      }),
    );
  }
}

/** Every document whose folder starts with the prefix; "" lists all of them. */
async function listDocuments(
  userId: string,
  folder: string,
): Promise<DocumentRow[]> {
  const documents: DocumentRow[] = [];
  let lastKey: Record<string, unknown> | undefined;
  do {
    const page = await dynamo.send(
      new QueryCommand({
        TableName: TableName,
        IndexName: "GSI2",
        KeyConditionExpression: "gsi2pk = :pk",
        FilterExpression: "begins_with(folder, :folder)",
        ExpressionAttributeValues: {
          ":pk": `USER#${userId}`,
          ":folder": folder,
        },
        ExclusiveStartKey: lastKey,
      }),
    );
    documents.push(...((page.Items as DocumentRow[] | undefined) ?? []));
    lastKey = page.LastEvaluatedKey;
  } while (lastKey);

  return documents;
}

/** The empty-folder markers at or under the prefix. */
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

/** Returns false when the document was already gone. */
async function markDeleting(document: DocumentRow): Promise<boolean> {
  try {
    await dynamo.send(
      new UpdateCommand({
        TableName: TableName,
        Key: { pk: document.pk, sk: "META" },
        UpdateExpression: "SET #s = :s, updatedAt = :t REMOVE lastError",
        ConditionExpression: "attribute_exists(pk)",
        ExpressionAttributeNames: { "#s": "status" },
        ExpressionAttributeValues: {
          ":s": "DELETING",
          ":t": new Date().toISOString(),
        },
      }),
    );
    return true;
  } catch (error) {
    if (error instanceof ConditionalCheckFailedException) return false;
    throw error;
  }
}

/** Refuses a move that would clash with a file already in the target, moves the empty-folder
 * markers, then queues one move per document; the worker rewrites each under its edit lease. */
async function moveFolder(
  userId: string,
  from: string,
  to: string,
): Promise<APIGatewayProxyStructuredResultV2> {
  if (from === to) return json(202, { folder: to, movingDocuments: 0 });
  if (to.startsWith(from)) {
    return json(400, { error: "A folder cannot move into itself" });
  }

  const documents = await listDocuments(userId, from);
  const taken: string[] = [];
  for (let start = 0; start < documents.length; start += BATCH_SIZE) {
    const batch = documents.slice(start, start + BATCH_SIZE);
    const mappings = await Promise.all(
      batch.map((document) =>
        dynamo.send(
          new GetCommand({
            TableName: TableName,
            Key: {
              pk: `USER#${userId}`,
              sk: `DOCUMENT#${createDedupeKey(
                userId,
                to + (document.folder ?? "").slice(from.length),
                document.filename ?? "",
                document.mimeType ?? "",
              )}`,
            },
            ConsistentRead: true,
          }),
        ),
      ),
    );
    mappings.forEach((mapping, index) => {
      if (mapping.Item && mapping.Item.documentId !== docId(batch[index].pk)) {
        taken.push(String(batch[index].filename));
      }
    });
  }
  if (taken.length > 0) {
    return json(409, {
      error: `"${to.slice(0, -1)}" already has ${taken.length === 1 ? `a file named "${taken[0]}"` : `${taken.length} files with the same names`}`,
      code: "NAME_TAKEN",
      names: taken.slice(0, 20),
    });
  }

  const markers = await listMarkers(userId, from);
  for (const marker of new Set([from, ...markers])) {
    await putMarker(userId, to + marker.slice(from.length));
  }
  await deleteMarkers(userId, from);

  const messages = documents.map((document): MoveMessage => ({
    stage: "move",
    documentId: docId(document.pk),
    userId: userId,
    from: from,
    to: to,
  }));
  for (let start = 0; start < messages.length; start += SEND_BATCH) {
    const batch = messages.slice(start, start + SEND_BATCH);
    const sent = await sqs.send(
      new SendMessageBatchCommand({
        QueueUrl: PipelineQueueUrl,
        Entries: batch.map((message, index) => ({
          Id: String(index),
          MessageBody: JSON.stringify(message),
        })),
      }),
    );
    if ((sent.Failed ?? []).length > 0) {
      throw new Error(`Queueing ${sent.Failed?.length} moves failed`);
    }
  }

  return json(202, { folder: to, movingDocuments: documents.length });
}

async function putMarker(userId: string, folder: string): Promise<void> {
  await dynamo.send(
    new PutCommand({
      TableName: TableName,
      Item: {
        pk: `USER#${userId}`,
        sk: `FOLDER#${folder}`,
        createdAt: new Date().toISOString(),
      },
    }),
  );
}

function json(
  statusCode: number,
  body: unknown,
): APIGatewayProxyStructuredResultV2 {
  return {
    statusCode: statusCode,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}

/** A folder route names a real folder, never the top level. */
function readPath(value: unknown): { folder: string } | { error: string } {
  const parsed = parseFolder(value);
  if ("folder" in parsed && !parsed.folder) {
    return { error: "Folder path is required" };
  }

  return parsed;
}
