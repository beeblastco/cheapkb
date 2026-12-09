import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import {
  DeleteObjectCommand,
  HeadObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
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
  getDocument,
  getDocumentsById,
  parseFolder,
} from "../utils";

const s3 = new S3Client({});
const sqs = new SQSClient({});
const TableName = process.env.TABLE_NAME!;
const AccountsTableName = process.env.ACCOUNTS_TABLE_NAME!;
const RateLimitsTableName = process.env.RATE_LIMITS_TABLE_NAME!;
const StorageBucketName = process.env.STORAGE_BUCKET_NAME!;
const PipelineQueueUrl = process.env.PIPELINE_QUEUE_URL!;
const BATCH_SIZE = 25;
const MAX_DOCUMENTS = 1000;
// SQS sends at most 10 messages per batch.
const SEND_BATCH = 10;

/** POST, PATCH and DELETE /folders: creates an empty folder, moves or renames a folder with
 * everything under it, moves chosen documents into a folder, or deletes a folder. Folders are
 * path prefixes on documents, like S3 keys. */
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
    if (method === "PATCH" && body.documentIds !== undefined) {
      const documentIds = readDocumentIds(body.documentIds);
      if (!documentIds) {
        return json(400, {
          error: `documentIds must list 1 to ${MAX_DOCUMENTS} document ids`,
        });
      }
      const to = parseFolder(body.to);
      if ("error" in to) return json(400, { error: to.error });
      return await moveDocuments(userId, documentIds, to.folder);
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

/** Clears a move that was never queued, only while it still names this target. */
async function cancelMove(message: MoveMessage): Promise<void> {
  try {
    await dynamo.send(
      new UpdateCommand({
        TableName: TableName,
        Key: { pk: `DOC#${message.documentId}`, sk: "META" },
        UpdateExpression: "REMOVE movingTo",
        ConditionExpression: "movingTo = :to",
        ExpressionAttributeValues: { ":to": message.to },
      }),
    );
  } catch (error) {
    if (!(error instanceof ConditionalCheckFailedException)) throw error;
  }
}

/** Marks every document under the folder deleting and deletes its source, as an account reset
 * does; the cleanup adapter then removes its data and subtracts its bytes. A document moving
 * into the folder counts as in it, one moving out does not. */
async function deleteFolder(
  userId: string,
  folder: string,
): Promise<APIGatewayProxyStructuredResultV2> {
  const documents = (await listDocuments(userId)).filter((document) =>
    placedIn(document).startsWith(folder),
  );
  let deleting = 0;
  for (let start = 0; start < documents.length; start += BATCH_SIZE) {
    const batch = documents.slice(start, start + BATCH_SIZE);
    // Saved before the mark, so a retry after a request cut short still refunds the size.
    await Promise.all(batch.map(saveSourceSize));
    const marked = await Promise.all(
      batch.map((document) => markDeleting(document, folder)),
    );
    deleting += marked.filter(Boolean).length;
    // A missing file still gets a delete, whose delete marker starts the cleanup.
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
  await deleteMarkers(userId, await listMarkers(userId, folder));

  return json(202, { folder: folder, deletingDocuments: deleting });
}

async function deleteMarkers(userId: string, markers: string[]): Promise<void> {
  for (let start = 0; start < markers.length; start += BATCH_SIZE) {
    let requests = markers.slice(start, start + BATCH_SIZE).map((path) => ({
      DeleteRequest: { Key: { pk: `USER#${userId}`, sk: `FOLDER#${path}` } },
    }));
    // Throttled deletes come back unprocessed and are sent again.
    for (let attempt = 0; requests.length > 0 && attempt < 3; attempt += 1) {
      const response = await dynamo.send(
        new BatchWriteCommand({ RequestItems: { [TableName]: requests } }),
      );
      requests = (response.UnprocessedItems?.[TableName] ??
        []) as typeof requests;
    }
    if (requests.length > 0) throw new Error("Failed to delete folders");
  }
}

/** Every document the user owns, read strongly: the index lags a move and a new upload, and a
 * rename or delete must see where each document is right now. The account's recent uploads
 * name the documents the index does not list yet. */
async function listDocuments(userId: string): Promise<DocumentRow[]> {
  const account = await dynamo.send(
    new GetCommand({
      TableName: AccountsTableName,
      Key: { pk: `ACCOUNT#${userId}`, sk: "PROFILE" },
      ProjectionExpression: "recentUploads",
      ConsistentRead: true,
    }),
  );
  const documentIds = Object.keys(
    (account.Item?.recentUploads ?? {}) as Record<string, number>,
  );
  const documents: DocumentRow[] = [];
  let lastKey: Record<string, unknown> | undefined;
  do {
    const page = await dynamo.send(
      new QueryCommand({
        TableName: TableName,
        IndexName: "GSI2",
        KeyConditionExpression: "gsi2pk = :pk",
        ExpressionAttributeValues: { ":pk": `USER#${userId}` },
        ExclusiveStartKey: lastKey,
      }),
    );
    documents.push(...((page.Items as DocumentRow[] | undefined) ?? []));
    lastKey = page.LastEvaluatedKey;
  } while (lastKey);
  const rows = await getDocumentsById(
    [...documentIds, ...documents.map((document) => docId(document.pk))],
    TableName,
  );

  return [...rows.values()].filter((row) => row.userId === userId);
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

/** Returns false when the document is gone or no longer in or moving into the folder,
 * since the index the list came from lags a move. */
async function markDeleting(
  document: DocumentRow,
  folder: string,
): Promise<boolean> {
  try {
    await dynamo.send(
      new UpdateCommand({
        TableName: TableName,
        Key: { pk: document.pk, sk: "META" },
        UpdateExpression: "SET #s = :s, updatedAt = :t REMOVE lastError",
        ConditionExpression:
          "attribute_exists(pk) AND ((attribute_not_exists(movingTo) AND begins_with(folder, :folder)) OR begins_with(movingTo, :folder))",
        ExpressionAttributeNames: { "#s": "status" },
        ExpressionAttributeValues: {
          ":folder": folder,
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

/** Moves the chosen documents into one folder, as a drag of selected rows does. */
async function moveDocuments(
  userId: string,
  documentIds: string[],
  to: string,
): Promise<APIGatewayProxyStructuredResultV2> {
  const documents: DocumentRow[] = [];
  for (let start = 0; start < documentIds.length; start += BATCH_SIZE) {
    const found = await Promise.all(
      documentIds
        .slice(start, start + BATCH_SIZE)
        .map((id) => getDocument(id, dynamo, TableName)),
    );
    for (const document of found) {
      if (document?.userId === userId && document.status !== "DELETING") {
        documents.push(document);
      }
    }
  }

  return queueMoves(
    userId,
    // A move already recorded is sent again, so retrying recovers one whose message was lost.
    documents
      .filter(
        (document) =>
          (document.folder ?? "") !== to || document.movingTo !== undefined,
      )
      .map((document) => ({ document: document, to: to })),
    to,
  );
}

/** Moves a folder with everything under it, including documents still moving into it. An agent
 * key limited to the folder stays on the old path, so a rename never widens what it reaches. */
async function moveFolder(
  userId: string,
  from: string,
  to: string,
): Promise<APIGatewayProxyStructuredResultV2> {
  if (from === to) return json(202, { folder: to, movingDocuments: 0 });
  if (to.startsWith(from)) {
    return json(400, { error: "A folder cannot move into itself" });
  }

  const [documents, markers] = await Promise.all([
    listDocuments(userId),
    listMarkers(userId, from),
  ]);
  const moves = documents
    .filter((document) => document.status !== "DELETING")
    .flatMap((document) => {
      const folder = document.folder ?? "";
      // A retry sends again a move that a cut-short request recorded but never queued.
      if (
        folder.startsWith(from) &&
        document.movingTo === to + folder.slice(from.length)
      ) {
        return [{ document: document, to: document.movingTo }];
      }
      const placed = placedIn(document);

      return placed.startsWith(from)
        ? [{ document: document, to: to + placed.slice(from.length) }]
        : [];
    });
  const tooLong = [
    ...moves.map((move) => move.to),
    ...markers.map((path) => to + path.slice(from.length)),
  ]
    .map(parseFolder)
    .find((parsed) => "error" in parsed);
  if (tooLong) return json(400, tooLong);
  const response = await queueMoves(userId, moves, to);
  if (response.statusCode !== 202) return response;

  const previous = [...new Set([from, ...markers])];
  const created = new Set(
    previous.map((marker) => to + marker.slice(from.length)),
  );
  for (const marker of created) await putMarker(userId, marker);
  // Moving into a parent can recreate one of the old paths, which then stays.
  await deleteMarkers(
    userId,
    previous.filter((marker) => !created.has(marker)),
  );

  return response;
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

/** Refuses the whole move when a target already holds a file with the same name, then records
 * each document's target as movingTo and queues it. The worker moves each one under its edit
 * lease; a later move or delete reads movingTo, so it acts on where the document is going. */
async function queueMoves(
  userId: string,
  moves: Array<{ document: DocumentRow; to: string }>,
  folder: string,
): Promise<APIGatewayProxyStructuredResultV2> {
  const keys = moves.map(({ document, to }) =>
    createDedupeKey(
      userId,
      to,
      document.filename ?? "",
      document.mimeType ?? "",
    ),
  );
  // Two chosen files with the same name and type cannot both land in one folder.
  const taken = moves
    .filter((_, index) => keys.indexOf(keys[index]) !== index)
    .map(({ document }) => String(document.filename));
  for (let start = 0; start < moves.length; start += BATCH_SIZE) {
    const mappings = await Promise.all(
      keys.slice(start, start + BATCH_SIZE).map((key) =>
        dynamo.send(
          new GetCommand({
            TableName: TableName,
            Key: { pk: `USER#${userId}`, sk: `DOCUMENT#${key}` },
            ConsistentRead: true,
          }),
        ),
      ),
    );
    mappings.forEach((mapping, index) => {
      const { document } = moves[start + index];
      if (mapping.Item && mapping.Item.documentId !== docId(document.pk)) {
        taken.push(String(document.filename));
      }
    });
  }
  if (taken.length > 0) {
    return json(409, {
      error: `${folder ? `"${folder.slice(0, -1)}"` : "The top level"} already has ${taken.length === 1 ? `a file named "${taken[0]}"` : `${taken.length} files with the same names`}`,
      code: "NAME_TAKEN",
      names: taken.slice(0, 20),
    });
  }

  // Each batch is queued before the next is recorded, so a request cut short leaves at most
  // one batch marked without a message; moving again sends those.
  let queued = 0;
  for (let start = 0; start < moves.length; start += BATCH_SIZE) {
    const batch = moves.slice(start, start + BATCH_SIZE);
    const results = await Promise.allSettled(
      batch.map(({ document, to }) => recordMove(userId, document, to)),
    );
    const recorded: MoveMessage[] = [];
    results.forEach((result, index) => {
      if (result.status === "fulfilled" && result.value) {
        const { document, to } = batch[index];
        recorded.push({
          stage: "move",
          documentId: docId(document.pk),
          userId: userId,
          to: to,
        });
      }
    });
    const failed = results.find((result) => result.status === "rejected");
    const unsent = failed ? recorded : await sendMoves(recorded);
    // A move with no message would never run, so its row stops saying it is moving.
    await Promise.all(unsent.map(cancelMove));
    if (failed) throw failed.reason;
    if (unsent.length > 0) {
      throw new Error(`Queueing ${unsent.length} moves failed`);
    }
    queued += recorded.length;
  }

  return json(202, { folder: folder, movingDocuments: queued });
}

/** Records a document's move target. Returns false when the document is gone or being deleted. */
async function recordMove(
  userId: string,
  document: DocumentRow,
  to: string,
): Promise<boolean> {
  try {
    await dynamo.send(
      new UpdateCommand({
        TableName: TableName,
        Key: { pk: document.pk, sk: "META" },
        UpdateExpression: "SET movingTo = :to",
        ConditionExpression:
          "attribute_exists(pk) AND userId = :userId AND #s <> :deleting",
        ExpressionAttributeNames: { "#s": "status" },
        ExpressionAttributeValues: {
          ":deleting": "DELETING",
          ":to": to,
          ":userId": userId,
        },
      }),
    );
    return true;
  } catch (error) {
    if (error instanceof ConditionalCheckFailedException) return false;
    throw error;
  }
}

/** Saves an older document's size for the cleanup to refund, as a single delete does. Ingest
 * sets countedBytes before a document is EMBEDDED, so only an older one lacks it. */
async function saveSourceSize(document: DocumentRow): Promise<void> {
  if (
    document.status !== "EMBEDDED" ||
    typeof document.countedBytes === "number" ||
    !document.sourceKey
  ) {
    return;
  }
  try {
    const head = await s3.send(
      new HeadObjectCommand({
        Bucket: StorageBucketName,
        Key: document.sourceKey,
      }),
    );
    await dynamo.send(
      new UpdateCommand({
        TableName: TableName,
        Key: { pk: document.pk, sk: "META" },
        UpdateExpression: "SET countedBytes = :b",
        ConditionExpression: "attribute_exists(pk)",
        ExpressionAttributeValues: { ":b": head.ContentLength ?? 0 },
      }),
    );
  } catch (error) {
    // A file or row already gone has nothing to refund.
    if (
      error instanceof ConditionalCheckFailedException ||
      (error as Error).name === "NotFound"
    ) {
      return;
    }
    throw error;
  }
}

/** Sends move messages 10 at a time, resending failed entries up to 3 times. Returns the
 * messages that never went out. */
async function sendMoves(messages: MoveMessage[]): Promise<MoveMessage[]> {
  const unsent: MoveMessage[] = [];
  for (let start = 0; start < messages.length; start += SEND_BATCH) {
    let batch = messages.slice(start, start + SEND_BATCH);
    for (let attempt = 0; batch.length > 0 && attempt < 3; attempt += 1) {
      try {
        const sent = await sqs.send(
          new SendMessageBatchCommand({
            QueueUrl: PipelineQueueUrl,
            Entries: batch.map((message, index) => ({
              Id: String(index),
              MessageBody: JSON.stringify(message),
            })),
          }),
        );
        const failed = new Set((sent.Failed ?? []).map((entry) => entry.Id));
        batch = batch.filter((_, index) => failed.has(String(index)));
      } catch (error) {
        console.error("[folders] send moves:", error);
      }
    }
    unsent.push(...batch);
  }

  return unsent;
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

/** Where a document is, or where it is going while a move is queued. */
function placedIn(document: DocumentRow): string {
  return document.movingTo ?? document.folder ?? "";
}

function readDocumentIds(value: unknown): string[] | null {
  return Array.isArray(value) &&
    value.length > 0 &&
    value.length <= MAX_DOCUMENTS &&
    value.every((id) => typeof id === "string")
    ? [...new Set(value as string[])]
    : null;
}

/** A folder route names a real folder, never the top level. */
function readPath(value: unknown): { folder: string } | { error: string } {
  const parsed = parseFolder(value);
  if ("folder" in parsed && !parsed.folder) {
    return { error: "Folder path is required" };
  }

  return parsed;
}
