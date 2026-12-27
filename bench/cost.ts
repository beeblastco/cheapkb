import type { Call, Trace } from "./cloud.ts";
import { FUNCTIONS } from "./functions.ts";

// On-demand us-east-1 list prices in USD, checked December 2026. No free tier is applied.
export const PRICES = {
  apiRequest: 1 / 1e6,
  bedrockToken: 0.12 / 1e6,
  dynamoRead: 0.125 / 1e6,
  dynamoWrite: 0.625 / 1e6,
  lambdaArmGbSecond: 0.0000133334,
  lambdaRequest: 0.2 / 1e6,
  lambdaX86GbSecond: 0.0000166667,
  s3Get: 0.4 / 1e6,
  s3Put: 5 / 1e6,
  sqsRequest: 0.4 / 1e6,
  vectorsPutGb: 0.2,
  vectorsQuery: 2.5 / 1e6,
};
const GB = 1024 ** 3;
const VECTORS_PUT_MINIMUM = 128 * 1024;
const S3_WRITES = new Set(["ListObjectVersions", "PostObject", "PutObject"]);

export type Cost = {
  lambdaCompute: number;
  lambdaRequests: number;
  dynamodb: number;
  s3: number;
  sqs: number;
  vectors: number;
  bedrock: number;
};

/** The GB-seconds Lambda bills for one invocation, its init included on a cold start. */
export function gbSeconds(trace: Trace, memory?: number): number {
  const ms = Math.ceil(trace.initMs + trace.invocation.durationMs);

  return (ms / 1000) * ((memory ?? FUNCTIONS[trace.name].memory) / 1024);
}

/** Prices a set of invocations with every AWS call they made. */
export function price(
  traces: Trace[],
  gbSecondPrice: number,
  memory: Record<string, number> = {},
): Cost {
  const cost: Cost = {
    lambdaCompute: 0,
    lambdaRequests: 0,
    dynamodb: 0,
    s3: 0,
    sqs: 0,
    vectors: 0,
    bedrock: 0,
  };
  for (const trace of traces) {
    cost.lambdaCompute += gbSeconds(trace, memory[trace.name]) * gbSecondPrice;
    cost.lambdaRequests += PRICES.lambdaRequest;
    // The event source mapping's own receive and delete calls.
    if (trace.name === "pipeline") cost.sqs += 2 * PRICES.sqsRequest;
    for (const call of trace.calls) addCall(cost, call);
  }

  return cost;
}

export function total(cost: Cost): number {
  return Object.values(cost).reduce((sum, value) => sum + value, 0);
}

function addCall(cost: Cost, call: Call): void {
  if (call.service === "dynamodb") {
    cost.dynamodb +=
      (call.capacity?.read ?? 0) * PRICES.dynamoRead +
      (call.capacity?.write ?? 0) * PRICES.dynamoWrite;
  } else if (call.service === "s3") {
    if (S3_WRITES.has(call.op)) cost.s3 += PRICES.s3Put;
    else if (!call.op.startsWith("Delete")) cost.s3 += PRICES.s3Get;
  } else if (call.service === "sqs") {
    // Each 64 KB of a request counts as one request.
    cost.sqs +=
      Math.max(1, Math.ceil(call.requestBytes / 65536)) * PRICES.sqsRequest;
  } else if (call.service === "s3vectors") {
    if (call.op === "QueryVectors") cost.vectors += PRICES.vectorsQuery;
    if (call.op === "PutVectors") {
      const vectors = call.input.vectors as Array<{
        key: string;
        data: { float32: number[] };
        metadata: unknown;
      }>;
      const bytes = vectors.reduce(
        (sum, vector) =>
          sum +
          vector.key.length +
          vector.data.float32.length * 4 +
          Buffer.byteLength(JSON.stringify(vector.metadata)),
        0,
      );
      cost.vectors +=
        (Math.max(VECTORS_PUT_MINIMUM, bytes) / GB) * PRICES.vectorsPutGb;
    }
  } else if (call.service === "bedrock") {
    cost.bedrock += (call.inputTokens ?? 0) * PRICES.bedrockToken;
  }
}
