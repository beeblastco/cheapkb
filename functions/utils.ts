import {
  type BedrockRuntimeClient,
  InvokeModelCommand,
} from "@aws-sdk/client-bedrock-runtime";
import {
  ConditionalCheckFailedException,
  DynamoDBClient,
} from "@aws-sdk/client-dynamodb";
import {
  DeleteObjectsCommand,
  ListObjectVersionsCommand,
  type S3Client,
} from "@aws-sdk/client-s3";
import {
  DeleteVectorsCommand,
  GetVectorsCommand,
  PutVectorsCommand,
  type S3VectorsClient,
} from "@aws-sdk/client-s3vectors";
import {
  BatchGetCommand,
  BatchWriteCommand,
  type BatchWriteCommandInput,
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import type { DocumentType } from "@smithy/types";
import type {
  APIGatewayProxyEventV2,
  APIGatewayProxyEventV2WithLambdaAuthorizer,
  APIGatewayProxyStructuredResultV2,
} from "aws-lambda";
import { createHash } from "node:crypto";
import {
  MCP_PERMISSIONS,
  type Account,
  type AccountRow,
  type ChunkItem,
  type DocumentRow,
  type DocumentStatus,
  type McpPermission,
  type Plan,
  type UsageCategory,
  type UsageSummary,
} from "./types";

// GetVectors caps at 100 keys per call; PutVectors and DeleteVectors allow 500.
// S3 Vectors caps the filterable part of a vector's metadata at 2 KB. Title, tags
// and authors share MAX_METADATA_BYTES of it, so the rest of a chunk's metadata fits.
const MAX_FILTERABLE_METADATA_BYTES = 2048;
export const MAX_METADATA_BYTES = 1200;
// Upload and rename share the title limit.
export const MAX_TITLE_LENGTH = 200;
// A folder path rides on every vector as filterable metadata, so it is capped well under 2 KB.
const MAX_FOLDER_BYTES = 512;
const MAX_FOLDER_NAME_LENGTH = 100;
// Upload, ingest and embed share these limits. Cohere embeds an image of at most
// 5 MB, so a larger image setting is clamped here.
export const MAX_UPLOAD_BYTES = parseInt(
  process.env.MAX_UPLOAD_BYTES ?? "52428800",
  10,
);
export const MAX_STORAGE_BYTES = parseInt(
  process.env.MAX_STORAGE_BYTES ?? "1073741824",
  10,
);
export const MAX_IMAGE_UPLOAD_BYTES = Math.min(
  parseInt(process.env.MAX_IMAGE_UPLOAD_BYTES ?? "5242880", 10),
  5 * 1024 * 1024,
);
const VECTOR_GET_BATCH = 100;
const VECTOR_DELETE_BATCH = 500;
const CHUNK_DELETE_BACKOFF_MS = 100;
// Upload commits also write the account row, so a lost storage update waits a moment.
const STORAGE_RETRY_BACKOFF_MS = 50;

const COHERE_EMBEDDING_MODEL = "us.cohere.embed-v4:0";

// The upload handler counts these documents against the in-flight limit. The upload
// form's TTL and the settled statuses are shared so upload, list and sweeper agree.
const IN_FLIGHT_WINDOW_MS = 60 * 60 * 1000;
export const REPLACEMENT_TTL_MS = 15 * 60 * 1000;
// A replacement POST that starts just before its form expires can land this much later.
export const LATE_REPLACEMENT_GRACE_MS = 15 * 60 * 1000;
// A clock this far behind the last write is moved up to it; a write further ahead is
// treated as a bad clock and ignored, so the row heals.
const MAX_CLOCK_SKEW_MS = 60 * 1000;
export const SETTLED_STATUSES = new Set([
  "DELETING",
  "EMBEDDED",
  "FAILED",
  "UPDATING",
]);

const NANO_PER_USD = 1_000_000_000;
const NANO_PER_CENT = NANO_PER_USD / 100;

const EMBEDDING_INPUT_PRICE_PER_1M_TOKENS = (() => {
  const raw = process.env.EMBEDDING_INPUT_PRICE_PER_1M_TOKENS ?? "0.12";
  const parsed = parseFloat(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0.12;
})();

const EMBEDDING_INPUT_PRICE_PER_TOKEN =
  EMBEDDING_INPUT_PRICE_PER_1M_TOKENS / 1_000_000;

// queryPerResult was priced at one S3 GET per result; only legacy vectors still need one,
// and the rate is kept so the cost basis stays conservative.
const PRICING = {
  queryPerRequest: 5_000,
  queryPerResult: 400,
  uploadPerRequest: 2_000,
  ingestPerDocument: 5_000,
  embedPerToken: EMBEDDING_INPUT_PRICE_PER_TOKEN * NANO_PER_USD,
  storagePerGbMonth: 23_000_000,
} as const;

const SECONDS_PER_MONTH = 30 * 24 * 60 * 60;

type TransactItem = NonNullable<
  ConstructorParameters<typeof TransactWriteCommand>[0]["TransactItems"]
>[number];

interface CohereEmbeddingResponse {
  embeddings: number[][] | { float?: number[][] };
}

export const dynamo = DynamoDBDocumentClient.from(new DynamoDBClient({}));

// A document the pipeline can never process, so it fails without retries.
export class ContentError extends Error {}

/** Sends one event to PostHog under the account's Shoo user id, the web app's distinct id.
 * A no-op without POSTHOG_KEY; analytics failures never fail the pipeline. */
export async function captureEvent(
  userId: string,
  event: string,
  properties: Record<string, unknown>,
): Promise<void> {
  const key = process.env.POSTHOG_KEY;
  if (!key || !userId) return;
  try {
    const response = await fetch(`${process.env.POSTHOG_HOST}/i/v0/e/`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        api_key: key,
        distinct_id: userId,
        event: event,
        properties: properties,
      }),
      signal: AbortSignal.timeout(1000),
    });
    if (!response.ok) {
      console.warn(`[posthog] ${event} rejected with HTTP ${response.status}`);
    }
  } catch (err) {
    console.warn(`[posthog] Failed to send ${event}:`, err);
  }
}

/** Takes one token from the caller's bucket for an operation, refilling hourly.
 * Handlers reject the request when `allowed` is false. */
export async function checkRateLimit(
  userId: string,
  tableName: string,
  operation: string,
  maxTokens: number,
  refillPerHour: number,
  documentClient: DynamoDBDocumentClient = dynamo,
): Promise<{ allowed: boolean; remaining: number }> {
  const maxAttempts = 3;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const result = await documentClient.send(
      new GetCommand({
        TableName: tableName,
        Key: { pk: `RATE#${userId}`, sk: `LIMIT#${operation}` },
      }),
    );
    const item = result.Item as Record<string, unknown> | null;
    // Within the skew allowance lastRefill never moves back (proofs/Proofs/RateLimit.lean).
    const now = new Date(
      skewTolerantNow(Date.parse(String(item?.lastRefill ?? ""))),
    );

    if (!item) {
      try {
        await documentClient.send(
          new PutCommand({
            TableName: tableName,
            Item: {
              pk: `RATE#${userId}`,
              sk: `LIMIT#${operation}`,
              tokens: maxTokens - 1,
              lastRefill: now.toISOString(),
            },
            ConditionExpression: "attribute_not_exists(pk)",
          }),
        );
        return { allowed: true, remaining: maxTokens - 1 };
      } catch (err) {
        if ((err as Error).name === "ConditionalCheckFailedException") continue;
        throw err;
      }
    }

    const lastRefillMs = Date.parse(String(item.lastRefill));
    // A stamp further ahead than the skew allowance is a bad clock, so the bucket refills.
    const hoursPassed =
      lastRefillMs - now.getTime() > MAX_CLOCK_SKEW_MS
        ? Infinity
        : Math.max(0, (now.getTime() - lastRefillMs) / (1000 * 60 * 60));
    let tokens = Math.min(
      maxTokens,
      (item.tokens as number) + hoursPassed * refillPerHour,
    );

    if (tokens < 1) {
      return { allowed: false, remaining: 0 };
    }

    tokens -= 1;
    try {
      await documentClient.send(
        new UpdateCommand({
          TableName: tableName,
          Key: { pk: `RATE#${userId}`, sk: `LIMIT#${operation}` },
          UpdateExpression: "SET tokens = :t, lastRefill = :lr",
          // Two writes in one millisecond share lastRefill, so the tokens read are checked too.
          ConditionExpression: "lastRefill = :oldLr AND tokens = :oldTokens",
          ExpressionAttributeValues: {
            ":t": tokens,
            ":lr": now.toISOString(),
            ":oldLr": item.lastRefill as string,
            ":oldTokens": item.tokens as number,
          },
        }),
      );
      return { allowed: true, remaining: Math.floor(tokens) };
    } catch (err) {
      if ((err as Error).name === "ConditionalCheckFailedException") continue;
      throw err;
    }
  }

  return { allowed: false, remaining: 0 };
}

export async function checkUsageLimit(
  userId: string,
  tableName: string,
): Promise<{ allowed: boolean; summary: UsageSummary }> {
  const summary = await getUsageSummary(userId, tableName);

  return { allowed: !summary.paused, summary: summary };
}

/** Releases the claims a deleted or replaced document held on its file hashes, so the
 * same bytes can be uploaded again. A claim another document took since is left. */
export async function deleteContentClaims(
  document: DocumentRow,
  hashes: Array<string | null | undefined>,
  documentClient: DynamoDBDocumentClient,
  tableName: string,
): Promise<void> {
  for (const hash of new Set(hashes)) {
    if (!hash) continue;
    try {
      await documentClient.send(
        new DeleteCommand({
          TableName: tableName,
          Key: { pk: `USER#${document.userId}`, sk: `CONTENT#${hash}` },
          ConditionExpression: "documentId = :id",
          ExpressionAttributeValues: { ":id": docId(document.pk) },
        }),
      );
    } catch (error) {
      if (!(error instanceof ConditionalCheckFailedException)) throw error;
    }
  }
}

/** Batch deletes chunk records 25 at a time, retrying unprocessed items.
 * Throws when some records still fail after three attempts. */
export async function deleteDocumentChunkRecords(
  chunkItems: ChunkItem[],
  documentClient: DynamoDBDocumentClient,
  tableName: string,
): Promise<void> {
  for (let i = 0; i < chunkItems.length; i += 25) {
    let requests: NonNullable<BatchWriteCommandInput["RequestItems"]>[string] =
      chunkItems.slice(i, i + 25).map((item) => ({
        DeleteRequest: { Key: { pk: item.pk, sk: item.sk } },
      }));

    for (let attempt = 0; requests.length > 0 && attempt < 3; attempt += 1) {
      // Back off before resending throttled items so retries don't hammer the
      // same throttling window.
      if (attempt > 0)
        await delay(2 ** (attempt - 1) * CHUNK_DELETE_BACKOFF_MS);
      const response = await documentClient.send(
        new BatchWriteCommand({
          RequestItems: { [tableName]: requests },
        }),
      );
      requests = response.UnprocessedItems?.[tableName] ?? [];
    }

    if (requests.length > 0) {
      throw new Error("Failed to delete DynamoDB chunk records");
    }
  }
}

export async function deleteDocumentS3Data(
  documentId: string,
  s3Client: S3Client,
  storageBucketName: string,
): Promise<void> {
  await deleteS3Prefix(`chunks/${documentId}/`, s3Client, storageBucketName);
  await deleteS3Prefix(`parsed/${documentId}/`, s3Client, storageBucketName);
}

/** Deletes all of a document's vectors and returns its chunk records.
 * Callers pass the records to deleteDocumentChunkRecords afterwards. */
export async function deleteDocumentVectors(
  documentId: string,
  documentClient: DynamoDBDocumentClient,
  vectorClient: S3VectorsClient,
  tableName: string,
  vectorBucketName: string,
  vectorIndexName: string,
): Promise<ChunkItem[]> {
  const chunkItems = await listDocumentChunkItems(
    documentId,
    documentClient,
    tableName,
  );

  const vectorKeys = chunkItems
    .map((item) => chunkId(item.sk))
    .filter((id): id is string => Boolean(id));
  const deletes: Promise<unknown>[] = [];
  for (let i = 0; i < vectorKeys.length; i += VECTOR_DELETE_BATCH) {
    deletes.push(
      vectorClient.send(
        new DeleteVectorsCommand({
          vectorBucketName: vectorBucketName,
          indexName: vectorIndexName,
          keys: vectorKeys.slice(i, i + VECTOR_DELETE_BATCH),
        }),
      ),
    );
  }
  // Every batch settles before a failure is thrown, so no delete is still in flight.
  const deleted = await Promise.allSettled(deletes);
  const failedDelete = deleted.find((result) => result.status === "rejected");
  if (failedDelete) throw failedDelete.reason;

  return chunkItems;
}

/** Deletes every object version and delete marker under a prefix.
 * Returns the number of versions removed; used by delete and cleanup flows. */
export async function deleteS3Prefix(
  prefix: string,
  s3Client: S3Client,
  storageBucketName: string,
): Promise<number> {
  let keyMarker: string | undefined;
  let versionIdMarker: string | undefined;
  let count = 0;

  do {
    const list = await s3Client.send(
      new ListObjectVersionsCommand({
        Bucket: storageBucketName,
        Prefix: prefix,
        KeyMarker: keyMarker,
        VersionIdMarker: versionIdMarker,
      }),
    );
    const objects = [...(list.Versions ?? []), ...(list.DeleteMarkers ?? [])];
    if (objects.length === 0) return count;

    const response = await s3Client.send(
      new DeleteObjectsCommand({
        Bucket: storageBucketName,
        Delete: {
          Objects: objects.map((object) => ({
            Key: object.Key!,
            VersionId: object.VersionId,
          })),
          Quiet: true,
        },
      }),
    );
    if (response.Errors?.length) {
      throw new Error("Failed to delete S3 versions");
    }
    count += objects.length;
    keyMarker = list.IsTruncated ? list.NextKeyMarker : undefined;
    versionIdMarker = list.IsTruncated ? list.NextVersionIdMarker : undefined;
  } while (keyMarker);

  return count;
}

/** Loads the deploy-owned default plan, or null when it is missing. Read fresh on
 * every call so a lowered allowance is enforced at once. */
export async function getDefaultPlan(
  plansTableName?: string,
): Promise<Plan | null> {
  const result = await dynamo.send(
    new GetCommand({
      TableName: plansTableName ?? process.env.PLANS_TABLE_NAME!,
      Key: { pk: `PLAN#${defaultPlanId()}`, sk: "PLAN" },
    }),
  );

  return (result?.Item as Plan | undefined) ?? null;
}

/** Loads a document's META row, or null when it does not exist. Consistent unless a
 * caller that tolerates staleness opts out to halve the read cost.
 * Used by the pipeline stages, update handler and S3 adapters to decide on writes. */
export async function getDocument(
  documentId: string,
  documentClient: DynamoDBDocumentClient,
  tableName: string,
  consistentRead = true,
): Promise<DocumentRow | null> {
  const result = await documentClient.send(
    new GetCommand({
      TableName: tableName,
      Key: { pk: `DOC#${documentId}`, sk: "META" },
      ConsistentRead: consistentRead,
    }),
  );

  return (result.Item as DocumentRow | undefined) ?? null;
}

/** Reads document rows strongly, 100 per call, keyed by document id. A folder-limited search
 * and list check each result against its row, which a move updates before the index settles. */
export async function getDocumentsById(
  documentIds: string[],
  tableName: string,
): Promise<Map<string, DocumentRow>> {
  const rows = new Map<string, DocumentRow>();
  const ids = [...new Set(documentIds)];
  for (let start = 0; start < ids.length; start += 100) {
    let keys = ids
      .slice(start, start + 100)
      .map((id) => ({ pk: `DOC#${id}`, sk: "META" }));
    for (let attempt = 0; keys.length > 0 && attempt < 3; attempt += 1) {
      const result = await dynamo.send(
        new BatchGetCommand({
          RequestItems: { [tableName]: { Keys: keys, ConsistentRead: true } },
        }),
      );
      for (const item of result.Responses?.[tableName] ?? []) {
        rows.set(docId(String(item.pk)), item as DocumentRow);
      }
      keys = (result.UnprocessedKeys?.[tableName]?.Keys ?? []) as typeof keys;
    }
    if (keys.length > 0) throw new Error("Failed to read documents");
  }

  return rows;
}

/** Returns the user's account profile, creating it on the default plan once.
 * Used by getUsageSummary so every caller has an account row. */
export async function getOrCreateAccount(
  userId: string,
  tableName: string,
): Promise<AccountRow> {
  const pk = `ACCOUNT#${userId}`;
  const sk = "PROFILE";
  const existing = await dynamo.send(
    new GetCommand({ TableName: tableName, Key: { pk: pk, sk: sk } }),
  );
  if (existing.Item) return existing.Item as AccountRow;

  const now = new Date().toISOString();
  const defaultPlan = await getDefaultPlan();
  const account: AccountRow = {
    pk: pk,
    sk: sk,
    planId: defaultPlan?.planId ?? defaultPlanId(),
    priceMonthlyCents: defaultPlan?.priceMonthlyCents ?? 0,
    monthlyAllowanceCents: defaultPlan?.monthlyAllowanceCents ?? 0,
    storageBytes: 0,
    storageCostCycleStart: now,
    storageCostNano: 0,
    storageCostUpdatedAt: now,
    createdAt: now,
    updatedAt: now,
  };
  try {
    await dynamo.send(
      new PutCommand({
        TableName: tableName,
        Item: account,
        ConditionExpression: "attribute_not_exists(pk)",
      }),
    );
    return account;
  } catch (error) {
    if (error instanceof ConditionalCheckFailedException) {
      const retry = await dynamo.send(
        new GetCommand({ TableName: tableName, Key: { pk: pk, sk: sk } }),
      );
      return retry.Item as AccountRow;
    }
    throw error;
  }
}

/** Builds the current billing cycle's spend, storage and allowance summary.
 * Served by the usage handler and used by checkUsageLimit. */
export async function getUsageSummary(
  userId: string,
  tableName: string,
): Promise<UsageSummary> {
  // The plan is still read fresh on every call, alongside the account it does not depend on.
  const [account, plan] = await Promise.all([
    getOrCreateAccount(userId, tableName),
    getDefaultPlan(),
  ]);
  const storageUpdatedAt = Date.parse(account.storageCostUpdatedAt ?? "");
  const nowMs = skewTolerantNow(storageUpdatedAt);
  const cycle = currentCycle(account, nowMs);

  const startDay = dayKey(cycle.startMs);
  const endDay = dayKey(cycle.endMs - 1);
  const spentNano = await sumUsageNano(userId, tableName, startDay, endDay);

  const tracksCurrentCycle =
    startsSameDay(account.storageCostCycleStart, cycle.startMs) &&
    Number.isFinite(storageUpdatedAt) &&
    storageUpdatedAt >= cycle.startMs &&
    storageUpdatedAt <= nowMs;
  const storageNano = tracksCurrentCycle
    ? (account.storageCostNano ?? 0) +
      storageCostNanoUsd(
        account.storageBytes ?? 0,
        (nowMs - storageUpdatedAt) / 1000,
      )
    : storageCostNanoUsd(
        account.storageBytes ?? 0,
        (nowMs - cycle.startMs) / 1000,
      );
  const totalSpentNano = spentNano + storageNano;
  const priceMonthlyCents = plan?.priceMonthlyCents ?? 0;
  const monthlyAllowanceCents = plan?.monthlyAllowanceCents ?? 0;
  const allowanceNano = monthlyAllowanceCents * NANO_PER_CENT;

  return {
    planId: plan?.planId ?? defaultPlanId(),
    planLabel: plan?.label ?? defaultPlanId(),
    priceMonthlyUsd: nanoUsdToUsd(priceMonthlyCents * NANO_PER_CENT),
    allowanceUsd: nanoUsdToUsd(allowanceNano),
    spentUsd: nanoUsdToUsd(totalSpentNano),
    storageUsd: nanoUsdToUsd(storageNano),
    pctUsed:
      allowanceNano > 0
        ? Math.min((totalSpentNano / allowanceNano) * 100, 999)
        : 0,
    paused: totalSpentNano >= allowanceNano,
    resetAt: new Date(cycle.endMs).toISOString(),
    storageBytes: account.storageBytes ?? 0,
  };
}

/** Calls the Cohere embedding model and returns one vector per input, plus the started
 * write that bills its input tokens. The embed stage and the query handler await it. */
export async function invokeEmbeddingModel(
  bedrock: BedrockRuntimeClient,
  body: Record<string, unknown>,
  userId: string,
  accountsTableName: string,
  operation: "ingest" | "query",
  modality: "image" | "mixed" | "text",
): Promise<{ embeddings: number[][]; billing: Promise<void> }> {
  let inputTokenCount: number | undefined;
  const command = new InvokeModelCommand({
    modelId: embeddingModel(),
    contentType: "application/json",
    accept: "application/json",
    requestMetadata: JSON.stringify({
      cheapkbEmbeddingModel: embeddingModel(),
      cheapkbInputModality: modality,
      cheapkbOperation: operation,
      cheapkbStage: process.env.DEPLOYMENT_STAGE ?? "unknown",
      cheapkbUsageCategory: "embed",
      cheapkbUserId: userId,
    }),
    trace: "ENABLED",
    body: JSON.stringify(body),
  });
  // The SDK output drops response headers, so the billed token count is read here.
  command.middlewareStack.add(
    (next) => async (args) => {
      const result = await next(args);
      const headers = (
        result as typeof result & {
          response?: { headers?: Record<string, string> };
        }
      ).response?.headers;
      const tokenHeader = headers?.["x-amzn-bedrock-input-token-count"];
      const parsed = tokenHeader ? Number.parseInt(tokenHeader, 10) : NaN;
      inputTokenCount =
        Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
      return result;
    },
    {
      name: "captureBedrockInputTokens",
      priority: "low",
      step: "deserialize",
    },
  );
  const response = await bedrock.send(command);
  const billing = inputTokenCount
    ? recordUsage(userId, accountsTableName, "embed", inputTokenCount)
    : Promise.resolve();
  if (!inputTokenCount) {
    console.warn(
      `[${operation}] Bedrock response omitted its input token count`,
      { requestId: response.$metadata.requestId },
    );
  }
  let embeddings: number[][] | undefined;
  try {
    const payload = JSON.parse(
      new TextDecoder().decode(response.body),
    ) as CohereEmbeddingResponse;
    embeddings = Array.isArray(payload.embeddings)
      ? payload.embeddings
      : payload.embeddings?.float;
    const dimension = embeddingDimension();
    if (
      !embeddings?.length ||
      embeddings.some((embedding) => embedding.length !== dimension)
    ) {
      throw new Error(
        `Cohere Embed v4 returned an invalid ${dimension}D vector`,
      );
    }
  } catch (error) {
    // Bedrock bills a bad response too, so its usage write lands before the error.
    await billing;
    throw error;
  }

  return { embeddings: embeddings, billing: billing };
}

/** Lists every chunk record of a document, following DynamoDB pagination.
 * Used by deleteDocumentVectors and by the update handler before a retag. */
export async function listDocumentChunkItems(
  documentId: string,
  documentClient: DynamoDBDocumentClient,
  tableName: string,
): Promise<ChunkItem[]> {
  const chunkItems: ChunkItem[] = [];
  let lastKey: Record<string, unknown> | undefined;

  do {
    const chunkRecords = await documentClient.send(
      new QueryCommand({
        TableName: tableName,
        KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
        ExpressionAttributeValues: {
          ":pk": `DOC#${documentId}`,
          ":prefix": "CHUNK#",
        },
        // An edit or move right after indexing must see every chunk the row already counts.
        ConsistentRead: true,
        ExclusiveStartKey: lastKey,
      }),
    );
    chunkItems.push(
      ...((chunkRecords.Items ?? []) as ChunkItem[]).map((item) => ({
        pk: item.pk,
        sk: item.sk,
        pageStart: item.pageStart,
        pageEnd: item.pageEnd,
        tokenCount: item.tokenCount,
        status: item.status,
        text: item.text,
      })),
    );
    lastKey = chunkRecords.LastEvaluatedKey;
  } while (lastKey);

  return chunkItems;
}

/** Adds one search and the results it returned to the user's daily usage row in one write.
 * Called by the query function; a search without results leaves queryResults untouched. */
export async function recordQueryUsage(
  userId: string,
  tableName: string,
  resultCount: number,
): Promise<void> {
  const now = new Date();
  const day = dayKey(now.getTime());

  await dynamo.send(
    new UpdateCommand({
      TableName: tableName,
      Key: { pk: `ACCOUNT#${userId}`, sk: `USAGE#${day}` },
      UpdateExpression: `SET queryOps = if_not_exists(queryOps, :zero) + :one, ${resultCount > 0 ? "queryResults = if_not_exists(queryResults, :zero) + :n, " : ""}costNano = if_not_exists(costNano, :zero) + :c, #day = :day, updatedAt = :t, #ttl = :ttl`,
      ExpressionAttributeNames: { "#day": "day", "#ttl": "ttl" },
      ExpressionAttributeValues: {
        ":one": 1,
        ...(resultCount > 0 ? { ":n": resultCount } : {}),
        ":c": PRICING.queryPerRequest + resultCount * PRICING.queryPerResult,
        ":zero": 0,
        ":day": day,
        ":t": now.toISOString(),
        ":ttl": Math.floor(now.getTime() / 1000) + 90 * 24 * 60 * 60,
      },
    }),
  );
}

/** Records a pipeline stage failure on its document, marking it FAILED on the third
 * attempt. A deleted document has nothing left to record the error on. */
export async function recordStageError(
  documentId: string,
  tableName: string,
  step: "CHUNKING" | "EMBEDDING" | "PARSING",
  err: unknown,
  attempt: number,
): Promise<void> {
  const now = new Date().toISOString();
  const failed = attempt >= 3;
  // The private log keeps the real cause; the document only shows a safe summary.
  console.error(`[pipeline] ${step} failed for ${documentId}:`, err);
  // Raw SDK messages can name buckets and ARNs, so only content errors are shown.
  let lastError = "Processing failed. Reindex to try again.";
  if (step === "EMBEDDING")
    lastError = "Embedding failed. Reindex to try again.";
  // Parser messages can repeat the file, so a long one would not fit the item.
  else if (err instanceof ContentError) lastError = err.message.slice(0, 500);

  try {
    const { Attributes } = await dynamo.send(
      new UpdateCommand({
        TableName: tableName,
        Key: { pk: `DOC#${documentId}`, sk: "META" },
        ReturnValues: "ALL_OLD",
        UpdateExpression: failed
          ? "SET #s = :s, lastError = :e, retryCount = :r, failedStep = :f, updatedAt = :t"
          : "SET lastError = :e, retryCount = :r, failedStep = :f, updatedAt = :t",
        ConditionExpression: "attribute_exists(pk) AND #s <> :deleting",
        ExpressionAttributeNames: { "#s": "status" },
        ExpressionAttributeValues: {
          ":deleting": "DELETING",
          ...(failed ? { ":s": "FAILED" } : {}),
          ":e": lastError,
          ":r": attempt,
          ":f": step,
          ":t": now,
        },
      }),
    );
    if (failed && Attributes?.status !== "FAILED") {
      await captureEvent(String(Attributes?.userId ?? ""), "document_failed", {
        document_id: documentId,
        mime_type: Attributes?.mimeType,
        step: step,
      });
    }
  } catch (error) {
    if (error instanceof ConditionalCheckFailedException) return;
    throw error;
  }

  console.log(
    failed
      ? `[pipeline] Marked ${documentId} as FAILED in ${step} after ${attempt} attempts`
      : `[pipeline] ${step} retry ${attempt}/3 for ${documentId}`,
  );
}

/** Adds billable units to the user's daily usage row, once per operationId.
 * Called by the upload, ingest and embed functions. */
export async function recordUsage(
  userId: string,
  tableName: string,
  category: UsageCategory,
  units: number,
  operationId?: string,
): Promise<void> {
  if (units <= 0) return;

  let costNano = 0;
  if (category === "upload") costNano = units * PRICING.uploadPerRequest;
  if (category === "ingest") costNano = units * PRICING.ingestPerDocument;
  if (category === "embed")
    costNano = Math.round(units * PRICING.embedPerToken);

  const now = new Date();
  const day = dayKey(now.getTime());
  const pk = `ACCOUNT#${userId}`;
  const sk = `USAGE#${day}`;
  const field = categoryField(category);
  const ttl = Math.floor(now.getTime() / 1000) + 90 * 24 * 60 * 60;

  const update = {
    TableName: tableName,
    Key: { pk: pk, sk: sk },
    UpdateExpression: `SET ${field} = if_not_exists(${field}, :zero) + :u, costNano = if_not_exists(costNano, :zero) + :c, #day = :day, updatedAt = :t, #ttl = :ttl`,
    ExpressionAttributeNames: { "#day": "day", "#ttl": "ttl" },
    ExpressionAttributeValues: {
      ":u": units,
      ":c": costNano,
      ":zero": 0,
      ":day": day,
      ":t": now.toISOString(),
      ":ttl": ttl,
    },
  };
  if (!operationId) {
    await dynamo.send(new UpdateCommand(update));
    return;
  }

  try {
    await dynamo.send(
      new TransactWriteCommand({
        TransactItems: [
          { Update: update },
          {
            Put: {
              TableName: tableName,
              Item: { pk: pk, sk: `USAGEEVENT#${operationId}`, ttl: ttl },
              ConditionExpression: "attribute_not_exists(pk)",
            },
          },
        ],
      }),
    );
  } catch (error) {
    if ((error as Error).name !== "TransactionCanceledException") throw error;
    const existing = await dynamo.send(
      new GetCommand({
        TableName: tableName,
        Key: { pk: pk, sk: `USAGEEVENT#${operationId}` },
        ConsistentRead: true,
      }),
    );
    if (!existing.Item) throw error;
  }
}

/** Sets the tags and folder on a document's vectors and returns how many were rewritten.
 * PutVectors replaces metadata, so each vector is fetched and re-put whole with its embedding. */
export async function rewriteDocumentVectors(
  chunkItems: ChunkItem[],
  fields: {
    folder: string;
    tags: string[] | null;
    title?: string | null;
    authors?: string[] | null;
    sourceKey?: string;
  },
  vectorClient: S3VectorsClient,
  vectorBucketName: string,
  vectorIndexName: string,
): Promise<number> {
  const vectorKeys = chunkItems.map((item) => chunkId(item.sk)).filter(Boolean);
  const batches: string[][] = [];
  for (let i = 0; i < vectorKeys.length; i += VECTOR_GET_BATCH) {
    batches.push(vectorKeys.slice(i, i + VECTOR_GET_BATCH));
  }

  // Every batch settles before a failure is thrown, so no stale put lands after
  // the caller releases its update lease.
  const results = await Promise.allSettled(
    batches.map(async (keys) => {
      const existing = await vectorClient.send(
        new GetVectorsCommand({
          vectorBucketName: vectorBucketName,
          indexName: vectorIndexName,
          keys: keys,
          returnData: true,
          returnMetadata: true,
        }),
      );

      const vectors = (existing.vectors ?? [])
        // A chunk with no text is never embedded, so it has no vector to rewrite.
        .filter((vector) => vector.key && vector.data)
        .map((vector) => ({
          key: vector.key!,
          data: vector.data!,
          metadata: applyDocumentFields(vector.metadata, fields),
        }));
      if (vectors.length === 0) return 0;

      await vectorClient.send(
        new PutVectorsCommand({
          vectorBucketName: vectorBucketName,
          indexName: vectorIndexName,
          vectors: vectors,
        }),
      );
      return vectors.length;
    }),
  );

  const failed = results.find((result) => result.status === "rejected");
  if (failed) throw failed.reason;

  return results.reduce(
    (total, result) =>
      total + (result.status === "fulfilled" ? result.value : 0),
    0,
  );
}

/** Sets a pipeline document's status unless it is gone or being deleted. A stage
 * that finishes passes clearError to reset the failure fields in the same write. */
export async function setDocumentStatus(
  documentId: string,
  tableName: string,
  status: DocumentStatus,
  now: string,
  clearError: boolean,
): Promise<void> {
  await dynamo.send(
    new UpdateCommand({
      TableName: tableName,
      Key: { pk: `DOC#${documentId}`, sk: "META" },
      UpdateExpression: clearError
        ? "SET #s = :s, updatedAt = :t, lastError = :null, retryCount = :zero, failedStep = :null"
        : "SET #s = :s, updatedAt = :t",
      ConditionExpression: "attribute_exists(pk) AND #s <> :deleting",
      ExpressionAttributeNames: { "#s": "status" },
      ExpressionAttributeValues: {
        ":deleting": "DELETING",
        ":s": status,
        ":t": now,
        ...(clearError ? { ":null": null, ":zero": 0 } : {}),
      },
    }),
  );
}

/** Moves a document into the parse or chunk stage. Reindex and replacement leave EMBEDDED
 * first, so an EMBEDDED document means a late redelivery, refused like a deleted one.
 * Returns the updated row, so a stage does not read it again. */
export async function startStage(
  documentId: string,
  tableName: string,
  status: "CHUNKING" | "PARSING",
  now: string,
): Promise<DocumentRow> {
  const { Attributes } = await dynamo.send(
    new UpdateCommand({
      TableName: tableName,
      Key: { pk: `DOC#${documentId}`, sk: "META" },
      ReturnValues: "ALL_NEW",
      UpdateExpression: "SET #s = :s, updatedAt = :t",
      ConditionExpression:
        "attribute_exists(pk) AND NOT #s IN (:deleting, :embedded)",
      ExpressionAttributeNames: { "#s": "status" },
      ExpressionAttributeValues: {
        ":deleting": "DELETING",
        ":embedded": "EMBEDDED",
        ":s": status,
        ":t": now,
      },
    }),
  );

  return Attributes as DocumentRow;
}

/** Adds deltaBytes to the account's storage and accrued cost, once per operationId.
 * alsoWrite commits atomically with it; expectedBytes skips it unless the total matches.
 * Returns false, writing nothing, when growth would take the total past capBytes. */
export async function updateStorageBytes(
  userId: string,
  tableName: string,
  deltaBytes: number,
  operationId?: string,
  alsoWrite?: TransactItem,
  expectedBytes?: number,
  capBytes?: number,
): Promise<boolean> {
  // A paired write must still run, with its condition, when the bytes do not change.
  if (deltaBytes === 0 && !alsoWrite) return true;
  const pk = `ACCOUNT#${userId}`;
  const operationKey = operationId ? `STORAGE#${operationId}` : undefined;

  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (operationKey) {
      const existing = await dynamo.send(
        new GetCommand({
          TableName: tableName,
          Key: { pk: pk, sk: operationKey },
          ConsistentRead: true,
        }),
      );
      if (existing.Item) return true;
    }

    const result = await dynamo.send(
      new GetCommand({
        TableName: tableName,
        Key: { pk: pk, sk: "PROFILE" },
        ConsistentRead: true,
      }),
    );
    const account = result.Item as AccountRow | undefined;
    if (!account) throw new Error("Account profile not found");

    const previousUpdateMs = Date.parse(account.storageCostUpdatedAt ?? "");
    // Within the skew allowance accrued cost is never dropped.
    const nowMs = skewTolerantNow(previousUpdateMs);
    const now = new Date(nowMs).toISOString();
    const cycle = currentCycle(account, nowMs);
    const cycleStart = new Date(cycle.startMs).toISOString();
    const storageBytes = account.storageBytes ?? 0;
    if (expectedBytes !== undefined && storageBytes !== expectedBytes) {
      return true;
    }
    if (
      capBytes !== undefined &&
      deltaBytes > 0 &&
      storageBytes + deltaBytes > capBytes
    ) {
      return false;
    }
    // A delete can outrun a reset that already removed its bytes; it settles at
    // 0 instead of failing, so the cleanup never gets stuck.
    const nextStorageBytes = Math.max(0, storageBytes + deltaBytes);
    if (storageBytes + deltaBytes < 0) {
      console.warn("[storage] Clamped negative storage to 0", {
        userId: userId,
      });
    }

    const tracksCurrentCycle =
      startsSameDay(account.storageCostCycleStart, cycle.startMs) &&
      Number.isFinite(previousUpdateMs) &&
      previousUpdateMs >= cycle.startMs &&
      previousUpdateMs <= nowMs;
    const previousCost = tracksCurrentCycle
      ? (account.storageCostNano ?? 0)
      : 0;
    const elapsedSeconds = tracksCurrentCycle
      ? (nowMs - previousUpdateMs) / 1000
      : (nowMs - cycle.startMs) / 1000;
    const storageCostNano =
      previousCost + storageCostNanoUsd(storageBytes, elapsedSeconds);
    const storageUpdatedCondition = account.storageCostUpdatedAt
      ? "storageCostUpdatedAt = :previousUpdate"
      : "attribute_not_exists(storageCostUpdatedAt)";
    const transactItems: TransactItem[] = [
      {
        Update: {
          TableName: tableName,
          Key: { pk: pk, sk: "PROFILE" },
          UpdateExpression:
            "SET storageBytes = :nextBytes, storageCostNano = :cost, storageCostUpdatedAt = :now, storageCostCycleStart = :cycleStart, updatedAt = :now",
          ConditionExpression: `storageBytes = :currentBytes AND ${storageUpdatedCondition}`,
          ExpressionAttributeValues: {
            ":cost": storageCostNano,
            ":currentBytes": storageBytes,
            ":cycleStart": cycleStart,
            ":nextBytes": nextStorageBytes,
            ":now": now,
            ...(account.storageCostUpdatedAt
              ? { ":previousUpdate": account.storageCostUpdatedAt }
              : {}),
          },
        },
      },
    ];
    if (alsoWrite) transactItems.push(alsoWrite);
    if (operationKey) {
      transactItems.push({
        Put: {
          TableName: tableName,
          Item: {
            pk: pk,
            sk: operationKey,
            ttl: Math.floor(nowMs / 1000) + 90 * 24 * 60 * 60,
          },
          ConditionExpression: "attribute_not_exists(pk)",
        },
      });
    }

    try {
      await dynamo.send(
        new TransactWriteCommand({ TransactItems: transactItems }),
      );
      return true;
    } catch (error) {
      if ((error as Error).name !== "TransactionCanceledException") throw error;
      if (attempt < 2) {
        await delay((attempt + 1 + Math.random()) * STORAGE_RETRY_BACKOFF_MS);
      }
    }
  }
  throw new Error("Storage usage changed concurrently");
}

export function accountId(pk: string): string {
  return pk.replace("ACCOUNT#", "");
}

export function chunkId(sk: string): string {
  return sk.replace("CHUNK#", "");
}

/** The document's identity within its owner: folder, file name and type. Upload and move
 * key the file-name row by it; a top-level document keeps the key it had before folders. */
export function createDedupeKey(
  userId: string,
  folder: string,
  filename: string,
  mimeType: string,
): string {
  return createHash("sha256")
    .update(`${userId}\0${folder}${filename}\0${mimeType}`)
    .digest("hex");
}

/** Returns the billing cycle containing nowMs, from midnight UTC on the creation
 * day-of-month (29-31 clamp to month end), so each usage day is in one cycle. */
export function currentCycle(
  account: Account,
  nowMs: number,
): { startMs: number; endMs: number } {
  const created = new Date(account.createdAt);
  const anchorDay = created.getUTCDate();
  const year = created.getUTCFullYear();
  const month = created.getUTCMonth();

  let index = 0;
  while (monthAnchor(year, month + index + 1, anchorDay) <= nowMs) index += 1;

  return {
    startMs: monthAnchor(year, month + index, anchorDay),
    endMs: monthAnchor(year, month + index + 1, anchorDay),
  };
}

/** Reads a /tags/{name} path's tag name, or returns a 400 response when it is invalid. */
export function decodeTagName(
  pathParameters: APIGatewayProxyEventV2["pathParameters"],
): string | APIGatewayProxyStructuredResultV2 {
  const raw = pathParameters?.name;
  let decoded: string;
  try {
    decoded = raw ? decodeURIComponent(raw) : "";
  } catch {
    return {
      statusCode: 400,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ error: "Tag name contains invalid URL encoding" }),
    };
  }
  const name = decoded.trim();
  if (!name) {
    return {
      statusCode: 400,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ error: "Tag name is required" }),
    };
  }

  return name;
}

export function defaultPlanId(): string {
  return process.env.DEFAULT_PLAN_ID ?? "basic";
}

export function docId(pk: string): string {
  return pk.replace("DOC#", "");
}

export function embeddingDimension(): number {
  return parseInt(process.env.EMBEDDING_DIMENSION ?? "1024", 10);
}

export function embeddingModel(): string {
  return process.env.BEDROCK_EMBEDDING_MODEL ?? COHERE_EMBEDDING_MODEL;
}

/** Returns the caller's user id, which the API's Lambda authorizer verified.
 * Handlers return `response` as-is when it is set, which is a 401. */
export function extractUserId(
  event: APIGatewayProxyEventV2WithLambdaAuthorizer<{
    userId: string;
    folder?: string;
  }>,
): {
  userId: string;
  folder: string;
  response?: APIGatewayProxyStructuredResultV2;
} {
  const userId = event.requestContext.authorizer?.lambda?.userId;
  if (!userId) {
    return {
      userId: "",
      folder: "",
      response: {
        statusCode: 401,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ error: "Missing authorization token" }),
      },
    };
  }

  // Only the MCP server sets folder, for a key limited to one; "" is the whole account.
  return {
    userId: userId,
    folder: event.requestContext.authorizer?.lambda?.folder ?? "",
  };
}

/** Keeps a vector's filterable metadata under the S3 Vectors cap. When it is over,
 * sourceKey, title, tags and then authors are added back while they fit. */
export function fitFilterableMetadata<T extends Record<string, unknown>>(
  metadata: T,
): T {
  const fits = (candidate: Record<string, unknown>): boolean =>
    Buffer.byteLength(
      JSON.stringify({
        ...candidate,
        chunkPreview: undefined,
        s3ChunkKey: undefined,
        text: undefined,
      }),
    ) <= MAX_FILTERABLE_METADATA_BYTES;
  if (fits(metadata)) return metadata;
  console.warn(
    `Trimmed metadata of ${String(metadata.chunkId)} to fit the filterable cap`,
  );

  // The short sourceKey goes first, so a search result keeps its file link over a long title.
  const { authors, sourceKey, tags, title, ...required } = metadata;
  const fitted: Record<string, unknown> = { ...required };
  if (sourceKey !== undefined && fits({ ...fitted, sourceKey: sourceKey })) {
    fitted.sourceKey = sourceKey;
  }
  if (title !== undefined && fits({ ...fitted, title: title })) {
    fitted.title = title;
  }
  for (const [field, values] of [
    ["tags", tags],
    ["authors", authors],
  ] as const) {
    for (const value of Array.isArray(values) ? values : []) {
      const next = [...((fitted[field] as unknown[] | undefined) ?? []), value];
      if (fits({ ...fitted, [field]: next })) fitted[field] = next;
    }
  }

  return fitted as T;
}

/** SHA-256 of an MCP API key; the key route stores it and the MCP route compares it. */
export function hashMcpKey(apiKey: string): string {
  return createHash("sha256").update(apiKey).digest("hex");
}

/** True once the parse stage has written a document's text, so reindex can re-chunk it
 * and the preview can link its Markdown. */
export function hasParsedText(
  status: string,
  failedStep: string | null | undefined,
): boolean {
  return (
    status === "PARSED" ||
    status === "CHUNKING" ||
    status === "CHUNKED" ||
    status === "EMBEDDING" ||
    status === "EMBEDDED" ||
    (status === "FAILED" &&
      (failedStep === "CHUNKING" || failedStep === "EMBEDDING"))
  );
}

/** Whether a document counts against the in-flight limit: a pending replacement until it can
 * no longer land, UPLOADED for 15 minutes and other unsettled statuses for an hour. */
export function isDocumentInFlight(
  item: {
    status?: unknown;
    updatedAt?: unknown;
    replacementExpiresAt?: unknown;
  },
  nowMs: number,
): boolean {
  const replacementEnd =
    Date.parse(String(item.replacementExpiresAt ?? "")) +
    LATE_REPLACEMENT_GRACE_MS;
  if (replacementEnd > nowMs) return true;
  if (SETTLED_STATUSES.has(String(item.status))) return false;
  const windowMs =
    item.status === "UPLOADED" ? REPLACEMENT_TTL_MS : IN_FLIGHT_WINDOW_MS;

  return nowMs - Date.parse(String(item.updatedAt ?? "")) < windowMs;
}

/** Whether the caller owns the row and it sits, and any queued move keeps it, in their key's
 * folder ("" for the whole account). A row outside answers as not found. */
export function isOwnedInScope(
  document: DocumentRow | null | undefined,
  userId: string,
  scope: string,
): document is DocumentRow {
  return (
    document?.userId === userId &&
    (document.folder ?? "").startsWith(scope) &&
    (document.movingTo ?? scope).startsWith(scope)
  );
}

/** Checks a tags or authors list: at most 20 strings of at most 100 characters.
 * Upload and update share it so both accept the same lists. */
export function isShortStringArray(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length <= 20 &&
    value.every((item) => typeof item === "string" && item.length <= 100)
  );
}

/** Checks the leading magic bytes match the declared image MIME type.
 * Used by the parse stage for uploads and the query handler for data URIs. */
export function matchesImageSignature(
  bytes: Uint8Array,
  mimeType: string,
): boolean {
  if (mimeType === "image/jpeg") {
    return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  if (mimeType === "image/png") {
    return (
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47 &&
      bytes[4] === 0x0d &&
      bytes[5] === 0x0a &&
      bytes[6] === 0x1a &&
      bytes[7] === 0x0a
    );
  }
  if (mimeType === "image/gif") {
    const signature = new TextDecoder().decode(bytes.slice(0, 6));
    return signature === "GIF87a" || signature === "GIF89a";
  }
  if (mimeType === "image/webp") {
    return (
      new TextDecoder().decode(bytes.slice(0, 4)) === "RIFF" &&
      new TextDecoder().decode(bytes.slice(8, 12)) === "WEBP"
    );
  }

  return false;
}

/** UTF-8 size of the searchable metadata, measured the same way as the web client.
 * Used by the upload and update handlers to hold title, tags and authors to budget. */
export function metadataBytes(
  title: unknown,
  tags: unknown,
  authors: unknown,
): number {
  return Buffer.byteLength(
    JSON.stringify([title ?? "", tags ?? [], authors ?? []]),
  );
}

/** Trims tags and drops blanks and case-insensitive duplicates; null when none remain.
 * Upload and edit store tags through it, so both keep the same set. */
export function normalizeTags(tags: unknown): string[] | null {
  if (!Array.isArray(tags)) return null;
  const deduped = new Map<string, string>();
  for (const tag of tags as string[]) {
    const trimmed = tag.trim();
    if (!trimmed) continue;
    // First occurrence wins, so the casing the user picked first survives a
    // case-insensitive duplicate.
    const key = trimmed.toLowerCase();
    if (!deduped.has(key)) deduped.set(key, trimmed);
  }

  return deduped.size > 0 ? [...deduped.values()] : null;
}

/** Reads a folder path into its stored form, "a/b/" or "" for the top level, like an S3 key prefix.
 * Upload, move, the folder routes and the MCP key share it, so every path follows one rule. */
export function parseFolder(
  value: unknown,
): { folder: string } | { error: string } {
  if (value === undefined || value === null || value === "") {
    return { folder: "" };
  }
  if (typeof value !== "string") return { error: "Folder must be a string" };
  const path = value.normalize("NFC");
  if (path.startsWith("/")) return { error: "Folder must not start with /" };
  const names = (path.endsWith("/") ? path.slice(0, -1) : path).split("/");
  for (const name of names) {
    if (!name.trim() || name === "." || name === "..") {
      return { error: "Folder names must not be blank, . or .." };
    }
    if (name.length > MAX_FOLDER_NAME_LENGTH) {
      return {
        error: `Each folder name must be ${MAX_FOLDER_NAME_LENGTH} characters or fewer`,
      };
    }
    if (/\p{Cc}/u.test(name)) {
      return { error: "Folder names must not contain control characters" };
    }
  }
  const folder = `${names.join("/")}/`;
  if (Buffer.byteLength(folder) > MAX_FOLDER_BYTES) {
    return { error: `Folder path must be ${MAX_FOLDER_BYTES} bytes or fewer` };
  }

  return { folder: folder };
}

/** A named key row's permissions in their fixed order; a row without any can only read.
 * The key route and the MCP route share it. */
export function readMcpPermissions(value: unknown): McpPermission[] {
  return Array.isArray(value)
    ? MCP_PERMISSIONS.filter((permission) => value.includes(permission))
    : ["read"];
}

export function storageCostNanoUsd(bytes: number, seconds: number): number {
  const gb = bytes / (1024 * 1024 * 1024);
  const prorated = (seconds / SECONDS_PER_MONTH) * gb;

  return Math.round(prorated * PRICING.storagePerGbMonth);
}

/** Sums the nano USD cost of a user's daily usage rows between two days.
 * Used by getUsageSummary for the current cycle. */
async function sumUsageNano(
  userId: string,
  tableName: string,
  startDay: string,
  endDay: string,
): Promise<number> {
  let total = 0;
  let lastKey: Record<string, unknown> | undefined;
  do {
    const result = await dynamo.send(
      new QueryCommand({
        TableName: tableName,
        KeyConditionExpression: "pk = :pk AND sk BETWEEN :start AND :end",
        ExpressionAttributeValues: {
          ":pk": `ACCOUNT#${userId}`,
          ":start": `USAGE#${startDay}`,
          ":end": `USAGE#${endDay}`,
        },
        ExclusiveStartKey: lastKey,
      }),
    );
    for (const item of result?.Items ?? []) {
      total += (item.costNano as number) ?? 0;
    }
    lastKey = result?.LastEvaluatedKey;
  } while (lastKey);

  return total;
}

/** Returns vector metadata with its tags and folder replaced, dropping a key when empty, and
 * the row's title, authors and file link put back. Used by rewriteDocumentVectors. */
function applyDocumentFields(
  metadata: DocumentType | undefined,
  fields: Parameters<typeof rewriteDocumentVectors>[1],
): DocumentType {
  const next: Record<string, DocumentType> = {
    ...(metadata as Record<string, DocumentType> | undefined),
  };
  // The embed step omits a key rather than storing an empty value; match it so
  // rewritten vectors keep the same shape as freshly built ones.
  if (fields.tags && fields.tags.length > 0) next.tags = fields.tags;
  else delete next.tags;
  if (fields.folder) next.folder = fields.folder;
  else delete next.folder;
  if (fields.title) next.title = fields.title;
  if (fields.authors?.length) next.authors = fields.authors;
  if (fields.sourceKey) next.sourceKey = fields.sourceKey;

  return fitFilterableMetadata(next);
}

// embedTokens tracks input tokens (not chunk count) so cost is based on
// the configured embedding model price per 1M input tokens.
function categoryField(category: UsageCategory): string {
  if (category === "upload") return "uploadOps";
  if (category === "ingest") return "ingestOps";

  return "embedTokens";
}

function dayKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function monthAnchor(year: number, monthIndex: number, day: number): number {
  const lastDay = new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();

  return Date.UTC(year, monthIndex, Math.min(day, lastDay));
}

function nanoUsdToUsd(nano: number): number {
  return nano / NANO_PER_USD;
}

/** Returns now, or the last write's time when this clock trails it by at most the skew
 * allowance. Used where a row's time must not move back. */
function skewTolerantNow(lastWriteMs: number): number {
  const nowMs = Date.now();

  return lastWriteMs > nowMs && lastWriteMs - nowMs <= MAX_CLOCK_SKEW_MS
    ? lastWriteMs
    : nowMs;
}

// Cycles used to start at the account's creation time; one stored from that
// time still counts as the current cycle, so accrued cost carries over.
function startsSameDay(
  storedStart: string | undefined,
  startMs: number,
): boolean {
  const storedMs = Date.parse(storedStart ?? "");

  return Number.isFinite(storedMs) && dayKey(storedMs) === dayKey(startMs);
}
