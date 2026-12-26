import { BedrockRuntimeClient } from "@aws-sdk/client-bedrock-runtime";
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import {
  QueryVectorsCommand,
  S3VectorsClient,
} from "@aws-sdk/client-s3vectors";
import type { DocumentType } from "@smithy/types";
import type {
  APIGatewayProxyEventV2WithLambdaAuthorizer,
  APIGatewayProxyStructuredResultV2,
} from "aws-lambda";
import type { QueryResult } from "../types";
import {
  checkRateLimit,
  checkUsageLimit,
  embeddingDimension,
  embeddingModel,
  extractUserId,
  getDocumentsById,
  invokeEmbeddingModel,
  isOwnedInScope,
  matchesImageSignature,
  recordUsage,
} from "../utils";

const s3 = new S3Client({});
const vectors = new S3VectorsClient({});
const bedrock = new BedrockRuntimeClient({});
const FILTER_KEYS = new Set([
  "authors",
  "documentId",
  "folder",
  "mimeType",
  "modality",
  "tags",
  "title",
  "year",
]);
// $startsWith limits a search to a folder and its subfolders, like an S3 prefix.
const FILTER_OPERATORS = new Set(["$eq", "$gte", "$lte", "$in", "$startsWith"]);
// S3 Vectors caps a filter at 100 constraints, counting each $in value
const MAX_FILTER_CONSTRAINTS = 100;
const IMAGE_DATA_URI =
  /^data:(image\/(?:gif|jpeg|png|webp));base64,([A-Za-z0-9+/]+={0,2})$/;

interface QueryBody {
  image?: unknown;
  query?: unknown;
  topK?: unknown;
  filters?: unknown;
}

interface VectorMetadata {
  s3ChunkKey?: string;
  text?: string;
  documentId?: string;
  embeddingModel?: string;
  folder?: string;
  title?: string;
  pageStart?: number;
  pageEnd?: number;
  sourceKey?: string;
  modality?: "image" | "text";
  mimeType?: string;
}

/** API handler for POST /query; embeds the text or image and searches the caller's vectors. */
export async function handler(
  event: APIGatewayProxyEventV2WithLambdaAuthorizer<{
    userId: string;
    folder?: string;
  }>,
): Promise<APIGatewayProxyStructuredResultV2> {
  const { userId, folder: scope, response: authError } = extractUserId(event);
  if (authError) return authError;
  // Both limits are read at once; the rate limit still answers first.
  const [{ allowed: rateAllowed, remaining }, { allowed: usageAllowed }] =
    await Promise.all([
      checkRateLimit(userId, env("RATE_LIMITS_TABLE_NAME"), "QUERY", 100, 100),
      checkUsageLimit(userId, env("ACCOUNTS_TABLE_NAME")),
    ]);
  if (!rateAllowed) {
    return {
      statusCode: 429,
      headers: {
        "Content-Type": "application/json",
        "X-RateLimit-Remaining": String(remaining),
      },
      body: JSON.stringify({ error: "Rate limit exceeded. Try again later." }),
    };
  }
  if (!usageAllowed) {
    return {
      statusCode: 429,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        error: "Monthly usage allowance reached. Upgrade to continue.",
      }),
    };
  }

  try {
    if (!event.body) {
      return {
        statusCode: 400,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ error: "Request body is required" }),
      };
    }
    let body: QueryBody;
    try {
      body = JSON.parse(event.body) as QueryBody;
    } catch (err) {
      return {
        statusCode: 400,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          error: `Invalid JSON: ${(err as Error).message}`,
        }),
      };
    }
    const query = typeof body.query === "string" ? body.query : undefined;
    const image = typeof body.image === "string" ? body.image : undefined;
    const topK = typeof body.topK === "number" ? body.topK : 10;
    const { filters } = body;
    if (!query?.trim() && !image) {
      return {
        statusCode: 400,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ error: "Query text or image is required" }),
      };
    }
    if (query && query.length > 4000) {
      return {
        statusCode: 400,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          error: "Query must be 4000 characters or fewer",
        }),
      };
    }
    if (image && !isValidImageDataUri(image)) {
      return {
        statusCode: 400,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          error: "Image must be a JPEG, PNG, WebP, or GIF data URI up to 5 MB",
        }),
      };
    }
    if (!Number.isInteger(topK) || topK < 1 || topK > 100) {
      return {
        statusCode: 400,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          error: "TopK must be an integer from 1 to 100",
        }),
      };
    }
    if (
      filters !== undefined &&
      (!filters || typeof filters !== "object" || Array.isArray(filters))
    ) {
      return {
        statusCode: 400,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ error: "Filters must be an object" }),
      };
    }

    let vectorFilter: Record<string, DocumentType>;
    try {
      vectorFilter = buildFilter(
        scopeFilters(filters as Record<string, unknown> | undefined, scope),
        userId,
      );
    } catch (err) {
      return {
        statusCode: 400,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ error: (err as Error).message }),
      };
    }
    const queryText = query?.trim() ?? "";
    const inputModality = image ? (queryText ? "mixed" : "image") : "text";
    const {
      embeddings: [queryVector],
      billing,
    } = await invokeEmbeddingModel(
      bedrock,
      buildEmbeddingRequest(queryText, image),
      userId,
      env("ACCOUNTS_TABLE_NAME"),
      "query",
      inputModality,
    );
    // The embed usage write overlaps the search; both settle before either error is thrown.
    const [billed, search] = await Promise.allSettled([
      billing,
      vectors.send(
        new QueryVectorsCommand({
          vectorBucketName: env("VECTOR_BUCKET_NAME"),
          indexName: env("VECTOR_INDEX_NAME"),
          queryVector: { float32: Array.from(queryVector) },
          topK: topK,
          filter: vectorFilter,
          // Filter by owner before ranking, even on a CLASSIC index
          queryMode: "ENHANCED",
          returnMetadata: true,
          returnDistance: true,
        }),
      ),
    ]);
    if (billed.status === "rejected") throw billed.reason;
    if (search.status === "rejected") throw search.reason;
    let matches = search.value.vectors ?? [];
    // A move rewrites vectors before its row, so a folder key keeps only documents whose row
    // is in its folder too.
    if (scope && matches.length > 0) {
      const rows = await getDocumentsById(
        matches.map(
          (match) =>
            (match.metadata as VectorMetadata | undefined)?.documentId ?? "",
        ),
        env("TABLE_NAME"),
      );
      matches = matches.filter((match) => {
        const row = rows.get(
          (match.metadata as VectorMetadata | undefined)?.documentId ?? "",
        );
        return isOwnedInScope(row, userId, scope);
      });
    }
    // Vectors carry their full chunk text. Only legacy vectors, cut to 500
    // characters, point at a chunk object that still holds the full text.
    const chunks = await Promise.all(
      matches.map(
        async (match): Promise<{ text: string; sourceKey?: string }> => {
          const metadata = (match.metadata ?? {}) as VectorMetadata;
          if (!metadata.s3ChunkKey) return { text: metadata.text ?? "" };
          try {
            const resp = await s3.send(
              new GetObjectCommand({
                Bucket: env("STORAGE_BUCKET_NAME"),
                Key: metadata.s3ChunkKey,
              }),
            );
            const chunkData = JSON.parse(await resp.Body!.transformToString());
            return {
              text: chunkData.text ?? metadata.text ?? "",
              sourceKey: chunkData.sourceKey,
            };
          } catch {
            return { text: metadata.text ?? "" };
          }
        },
      ),
    );

    const results: QueryResult[] = matches.map((match, i) => {
      const metadata = (match.metadata ?? {}) as VectorMetadata;
      return {
        documentId: metadata.documentId ?? "",
        chunkId: match.key ?? "",
        score: 1 - (match.distance ?? 0),
        folder: metadata.folder ?? "",
        title: metadata.title,
        pageStart: metadata.pageStart,
        pageEnd: metadata.pageEnd,
        modality: metadata.modality,
        mimeType: metadata.mimeType,
        text: chunks[i].text,
        source: {
          bucket: env("STORAGE_BUCKET_NAME"),
          key:
            metadata.sourceKey ??
            chunks[i].sourceKey ??
            `raw/${metadata.documentId}/`,
        },
      };
    });

    await Promise.all([
      recordUsage(userId, env("ACCOUNTS_TABLE_NAME"), "query", 1),
      recordUsage(
        userId,
        env("ACCOUNTS_TABLE_NAME"),
        "queryResult",
        matches.length,
      ),
    ]);

    return {
      statusCode: 200,
      headers: {
        "Content-Type": "application/json",
        "X-RateLimit-Remaining": String(remaining),
      },
      body: JSON.stringify({
        query: queryText,
        inputModality: inputModality,
        topK: topK,
        resultCount: results.length,
        results: results,
      }),
    };
  } catch (err) {
    console.error("[query]", err);
    return {
      statusCode: 500,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ error: "Query failed" }),
    };
  }
}

/** S3 Vectors rejects a filter with several top-level keys, so every condition
 * goes inside $and. The caller's userId is always replaced with their own. */
export function buildFilter(
  filters: Record<string, unknown> | undefined,
  userId: string,
): Record<string, DocumentType> {
  const conditions: DocumentType[] = [
    { embeddingModel: { $eq: embeddingModel() } },
    { userId: { $eq: userId } },
  ];
  let constraints = conditions.length;
  for (const [key, value] of Object.entries(filters ?? {})) {
    if (key === "userId") continue;
    if (!FILTER_KEYS.has(key)) {
      throw new Error(
        `Unsupported filter: ${key}. Allowed keys: ${[...FILTER_KEYS].join(", ")}`,
      );
    }
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const entries = Object.entries(value as Record<string, unknown>);
      if (
        entries.length === 0 ||
        entries.some(
          ([operator, operatorValue]) =>
            !FILTER_OPERATORS.has(operator) ||
            !isValidOperatorValue(operator, operatorValue),
        )
      ) {
        throw new Error(
          `Unsupported operator for filter: ${key}. Allowed operators: ${[...FILTER_OPERATORS].join(", ")}`,
        );
      }
      for (const [operator, operatorValue] of entries) {
        conditions.push({
          [key]: { [operator]: operatorValue as DocumentType },
        });
        constraints += Array.isArray(operatorValue) ? operatorValue.length : 1;
      }
    } else {
      // JSON like 1e999 parses to Infinity, which S3 Vectors rejects with a 500.
      if (
        typeof value !== "string" &&
        !(typeof value === "number" && Number.isFinite(value)) &&
        typeof value !== "boolean"
      ) {
        throw new Error(
          `Invalid filter value for: ${key}. Must be a string, number, boolean, or operator object`,
        );
      }
      conditions.push({ [key]: { $eq: value } });
      constraints += 1;
    }
  }
  if (constraints > MAX_FILTER_CONSTRAINTS) {
    throw new Error(
      `Filters allow at most ${MAX_FILTER_CONSTRAINTS - 2} values in total, counting each $in value`,
    );
  }

  return { $and: conditions };
}

/** Narrows a folder key's filters to its folder. A $startsWith inside it is kept, and any other
 * folder condition stays ANDed, so a caller can only narrow the search further. */
export function scopeFilters(
  filters: Record<string, unknown> | undefined,
  scope: string,
): Record<string, unknown> | undefined {
  if (!scope) return filters;
  const requested = filters?.folder;
  const conditions: Record<string, unknown> =
    requested && typeof requested === "object" && !Array.isArray(requested)
      ? { ...(requested as Record<string, unknown>) }
      : requested === undefined
        ? {}
        : { $eq: requested };
  const prefix = conditions.$startsWith;
  // A prefix above the key's folder narrows to it; one beside it is refused, not widened.
  if (
    typeof prefix === "string" &&
    !prefix.startsWith(scope) &&
    !scope.startsWith(prefix)
  ) {
    throw new Error(`This key only reaches folder "${scope.slice(0, -1)}"`);
  }
  // A non-string prefix is left for buildFilter to refuse with a 400.
  if (prefix === undefined || typeof prefix === "string") {
    conditions.$startsWith =
      typeof prefix === "string" && prefix.startsWith(scope) ? prefix : scope;
  }

  return { ...filters, folder: conditions };
}

/** Builds the Cohere Embed v4 search_query request body for text, image or both.
 * The handler already validated the image data URI, so it is sent as given. */
function buildEmbeddingRequest(
  text: string,
  image: string | undefined,
): Record<string, unknown> {
  const content: Array<Record<string, unknown>> = [];
  if (text) content.push({ type: "text", text: text });
  if (image) content.push({ type: "image_url", image_url: { url: image } });

  return {
    input_type: "search_query",
    inputs: [{ content: content }],
    embedding_types: ["float"],
    output_dimension: embeddingDimension(),
    max_tokens: 128000,
    truncate: "RIGHT",
  };
}

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

/** Checks a base64 image data URI is well formed, at most 5 MB, and that its
 * magic bytes match the type it names. */
function isValidImageDataUri(value: string): boolean {
  const match = IMAGE_DATA_URI.exec(value);
  if (!match) return false;
  const bytes = Buffer.from(match[2], "base64");

  return (
    bytes.byteLength <= 5 * 1024 * 1024 &&
    matchesImageSignature(bytes, match[1])
  );
}

/** Checks that a filter operator's value has the type S3 Vectors accepts for it. */
function isValidOperatorValue(operator: string, value: unknown): boolean {
  if (operator === "$gte" || operator === "$lte") {
    return typeof value === "number" && Number.isFinite(value);
  }
  if (operator === "$startsWith") return typeof value === "string";
  if (operator === "$in") {
    return (
      Array.isArray(value) &&
      value.length > 0 &&
      value.length <= 100 &&
      value.every(
        (item) =>
          typeof item === "string" ||
          (typeof item === "number" && Number.isFinite(item)) ||
          typeof item === "boolean",
      )
    );
  }
  return (
    typeof value === "string" ||
    (typeof value === "number" && Number.isFinite(value)) ||
    typeof value === "boolean"
  );
}
