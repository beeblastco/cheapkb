import {
  BedrockRuntimeClient,
  InvokeModelCommand,
} from "@aws-sdk/client-bedrock-runtime";
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  ListObjectVersionsCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import {
  DeleteVectorsCommand,
  GetVectorsCommand,
  PutVectorsCommand,
  QueryVectorsCommand,
  S3VectorsClient,
} from "@aws-sdk/client-s3vectors";
import {
  DeleteMessageCommand,
  ReceiveMessageCommand,
  SendMessageBatchCommand,
  SendMessageCommand,
  SQSClient,
} from "@aws-sdk/client-sqs";
import {
  BatchGetCommand,
  BatchWriteCommand,
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { convertToAttr, convertToNative } from "@aws-sdk/util-dynamodb";
import { type ChildProcess, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { vi } from "vitest";

/** One HTTP request the Rust code sent, and what the test answers it with. */
type WireRequest = {
  body: string;
  headers: Record<string, string>;
  id: number;
  method: string;
  url: string;
};
type WireResponse = {
  body: Uint8Array | string;
  headers?: Record<string, string>;
  status: number;
};
type Call = { reject: (error: Error) => void; resolve: (value: any) => void };

const HARNESS = "functions/target/debug/harness";
const REGION = { region: "us-east-1" };
const DYNAMO_COMMANDS: Record<string, new (input: any) => any> = {
  BatchGetItem: BatchGetCommand,
  BatchWriteItem: BatchWriteCommand,
  DeleteItem: DeleteCommand,
  GetItem: GetCommand,
  PutItem: PutCommand,
  Query: QueryCommand,
  TransactWriteItems: TransactWriteCommand,
  UpdateItem: UpdateCommand,
};
const SQS_COMMANDS: Record<string, new (input: any) => any> = {
  DeleteMessage: DeleteMessageCommand,
  ReceiveMessage: ReceiveMessageCommand,
  SendMessage: SendMessageCommand,
  SendMessageBatch: SendMessageBatchCommand,
};
const VECTOR_COMMANDS: Record<string, new (input: any) => any> = {
  DeleteVectors: DeleteVectorsCommand,
  GetVectors: GetVectorsCommand,
  PutVectors: PutVectorsCommand,
  QueryVectors: QueryVectorsCommand,
};
const USAGE_CATEGORIES: Record<string, string> = {
  embedTokens: "embed",
  ingestOps: "ingest",
  queryOps: "query",
  queryResults: "queryResult",
  uploadOps: "upload",
};
// Keys whose value is one attribute map, or a map of tables to requests.
const ITEM_KEYS = new Set([
  "Attributes",
  "ExclusiveStartKey",
  "ExpressionAttributeValues",
  "Item",
  "Key",
  "LastEvaluatedKey",
]);
const ITEM_LIST_KEYS = new Set(["Items", "Keys"]);

const dynamo = DynamoDBDocumentClient.from(new DynamoDBClient(REGION));
const s3 = new S3Client(REGION);
const sqs = new SQSClient(REGION);
const vectors = new S3VectorsClient(REGION);
const bedrock = new BedrockRuntimeClient(REGION);
const lambda = new LambdaClient(REGION);
const calls = new Map<number, Call>();
const sentEnvNames = new Set<string>();
let harness: ChildProcess | undefined;

/** Stands in for the limits and billing on the wire, so a test about something else does not
 * script them. Each one is off, and reaches the test's own mocks, until stubLimits turns it on. */
export const limits = {
  checkRateLimit: vi.fn(),
  checkUsageLimit: vi.fn(),
  recordUsage: vi.fn(),
};
let rateTokens = 0;
let stubbed: Array<keyof typeof limits> = [];

/** Runs a Rust function with the test's environment and clock, and its AWS calls against the
 * test's own SDK mocks. */
export async function callRust(name: string, ...args: unknown[]): Promise<any> {
  const process_ = harness ?? startHarness();
  const call = calls.size + Math.floor(Math.random() * 1e9);
  const finished = new Promise<any>((resolve, reject) => {
    calls.set(call, { resolve: resolve, reject: reject });
  });
  process_.stdin!.write(
    `${JSON.stringify({ call: call, fn: name, args: args, env: testEnv(), nowMs: Date.now() })}\n`,
  );

  return finished;
}

/** The Rust Lambda function or pipeline stage of that name, as a handler a test calls. */
export function rustHandler(name: string): (event: unknown) => Promise<any> {
  return (event) => callRust(name, event);
}

/** Answers these limits from `limits` instead of the test's DynamoDB mocks. */
export function stubLimits(...names: Array<keyof typeof limits>): void {
  stubbed = names;
  limits.checkRateLimit.mockReset();
  limits.checkUsageLimit.mockReset();
  limits.recordUsage.mockReset();
  limits.checkRateLimit.mockResolvedValue({ allowed: true, remaining: 49 });
  limits.checkUsageLimit.mockResolvedValue({ allowed: true });
}

async function answer(request: WireRequest): Promise<void> {
  let response: Record<string, unknown>;
  try {
    const { body, headers, status } = await route(request);
    response = {
      status: status,
      headers: headers ?? {},
      body: Buffer.from(body).toString("base64"),
    };
  } catch (error) {
    response = { error: String((error as Error)?.message ?? error) };
  }
  harness!.stdin!.write(`${JSON.stringify({ id: request.id, ...response })}\n`);
}

async function answerBedrock(request: WireRequest): Promise<WireResponse> {
  const command = new InvokeModelCommand({
    modelId: decodeURIComponent(new URL(request.url).pathname.split("/")[2]),
    contentType: request.headers["content-type"],
    accept: request.headers.accept,
    trace: request.headers["x-amzn-bedrock-trace"] as "ENABLED",
    requestMetadata: request.headers["x-amzn-bedrock-request-metadata"],
    body: Buffer.from(request.body, "base64").toString(),
  });
  const headers: Record<string, string> = {};
  // The token count is a response header, which only the command's middleware sees.
  command.middlewareStack.add(
    (next) => async (args) => {
      const result = await next(args);
      Object.assign(headers, (result.response as any)?.headers);
      return result;
    },
    { step: "initialize", priority: "high" },
  );
  const output = await bedrock.send(command);

  return {
    status: 200,
    headers: { ...headers, "content-type": "application/json" },
    body: output.body,
  };
}

async function answerDynamo(
  operation: string,
  request: WireRequest,
): Promise<WireResponse> {
  const wire = JSON.parse(Buffer.from(request.body, "base64").toString());
  const input = mapItems(wire, (item) => unmarshall(item));
  const stub = await answerLimits(operation, input);
  const output =
    stub ?? (await dynamo.send(new DYNAMO_COMMANDS[operation](input) as any));

  return json(
    mapItems(output ?? {}, (item) => marshall(item)),
    { "x-amz-crc32": undefined },
  );
}

async function answerLambda(request: WireRequest): Promise<WireResponse> {
  const [, , , name] = new URL(request.url).pathname.split("/");
  await lambda.send(
    new InvokeCommand({
      FunctionName: decodeURIComponent(name),
      InvocationType: request.headers["x-amz-invocation-type"] as "Event",
      Payload: Buffer.from(request.body, "base64").toString() as any,
    }),
  );

  return { status: 202, body: "" };
}

/** Answers the rate limit, allowance and usage rows a test stubbed, or undefined for the rest. */
async function answerLimits(operation: string, input: any): Promise<unknown> {
  const pk = String((input.Key ?? input.Item)?.pk ?? "");
  if (stubbed.includes("checkRateLimit") && pk.startsWith("RATE#")) {
    return answerRateLimit(operation);
  }
  const allowance = stubbed.includes("checkUsageLimit")
    ? await answerUsageLimit(operation, pk, input)
    : undefined;
  if (allowance) return allowance;

  return stubbed.includes("recordUsage") ? answerUsage(input) : undefined;
}

/** A bucket with tokens left, or an empty one when the test refuses the call. */
async function answerRateLimit(operation: string): Promise<unknown> {
  if (operation !== "GetItem") return { Attributes: { tokens: rateTokens } };
  const { allowed, remaining } = await limits.checkRateLimit();
  rateTokens = remaining ?? 0;

  return {
    Item: {
      tokens: allowed ? (remaining ?? 0) + 1 : 0,
      lastRefill: new Date(Date.now()).toISOString(),
    },
  };
}

async function answerS3(request: WireRequest): Promise<WireResponse> {
  const url = new URL(request.url);
  const query = Object.fromEntries(url.searchParams);
  const host = url.hostname.split(".");
  const path = decodeURIComponent(url.pathname.slice(1));
  const isPathStyle = host[0] === "s3";
  const Bucket = isPathStyle ? path.split("/")[0] : host[0];
  const Key = isPathStyle ? path.slice(Bucket.length + 1) : path;
  const body = Buffer.from(request.body, "base64");
  const { method } = request;

  if (method === "POST") return deleteObjects(Bucket, body.toString());
  if (method === "GET" && "versions" in query) {
    return listObjectVersions(Bucket, query);
  }
  if (method === "GET" && !Key) return listObjects(Bucket, query);

  const target = {
    Bucket: Bucket,
    Key: Key,
    ...(query.versionId ? { VersionId: query.versionId } : {}),
  };
  if (method === "DELETE") {
    await s3.send(new DeleteObjectCommand(target));
    return { status: 204, body: "" };
  }
  if (method === "PUT") {
    await s3.send(
      new PutObjectCommand({
        ...target,
        Body: body.toString(),
        ContentType: request.headers["content-type"],
      }),
    );
    return { status: 200, body: "" };
  }
  if (method === "HEAD") {
    const output = await s3.send(new HeadObjectCommand(target));
    return { status: 200, headers: objectHeaders(output), body: "" };
  }
  const { range } = request.headers;
  const output = await s3.send(
    new GetObjectCommand({ ...target, ...(range ? { Range: range } : {}) }),
  );

  return {
    status: 200,
    headers: objectHeaders(output),
    body: await readBody(output?.Body),
  };
}

/** Hands a usage write to the test's recordUsage mock, or returns undefined for other writes. */
async function answerUsage(input: any): Promise<unknown> {
  const update = input.TransactItems?.[0]?.Update ?? input;
  if (!String(update.Key?.sk ?? "").startsWith("USAGE#")) return undefined;
  const [, field] = /^SET (\w+)/.exec(update.UpdateExpression)!;
  const event = input.TransactItems?.[1]?.Put?.Item?.sk;
  await limits.recordUsage(
    String(update.Key.pk).slice("ACCOUNT#".length),
    USAGE_CATEGORIES[field],
    update.ExpressionAttributeValues[":u"],
    ...(event ? [String(event).slice("USAGEEVENT#".length)] : []),
  );

  return {};
}

/** A new account under an allowance that is spent or not, as the test says. */
async function answerUsageLimit(
  operation: string,
  pk: string,
  input: any,
): Promise<unknown> {
  const condition = String(input.KeyConditionExpression);
  if (operation === "Query" && condition.includes("sk BETWEEN")) {
    return { Items: [] };
  }
  if (pk.startsWith("PLAN#")) {
    const { allowed } = await limits.checkUsageLimit();
    return { Item: { monthlyAllowanceCents: allowed ? 100 : 0 } };
  }
  const isProfileRead = operation === "GetItem" && input.Key.sk === "PROFILE";
  if (!isProfileRead || input.ConsistentRead) return undefined;

  return {
    Item: { createdAt: new Date(Date.now()).toISOString(), storageBytes: 0 },
  };
}

async function deleteObjects(
  bucket: string,
  body: string,
): Promise<WireResponse> {
  const quiet = xmlText(body, "Quiet");
  const objects = xmlBlocks(body, "Object").map((object) => {
    const versionId = xmlText(object, "VersionId");
    return {
      Key: xmlText(object, "Key")!,
      ...(versionId === undefined ? {} : { VersionId: versionId }),
    };
  });
  const output = await s3.send(
    new DeleteObjectsCommand({
      Bucket: bucket,
      Delete: {
        Objects: objects,
        ...(quiet === undefined ? {} : { Quiet: quiet === "true" }),
      },
    }),
  );
  const errors = (output?.Errors ?? []).map(
    (error) => `<Error>${xml(error)}</Error>`,
  );

  return xmlResponse("DeleteResult", errors.join(""));
}

async function listObjects(
  bucket: string,
  query: Record<string, string>,
): Promise<WireResponse> {
  const token = query["continuation-token"];
  const output = await s3.send(
    new ListObjectsV2Command({
      Bucket: bucket,
      Prefix: query.prefix,
      ...(token ? { ContinuationToken: token } : {}),
    }),
  );
  const objects = (output?.Contents ?? []).map(
    (object) => `<Contents>${xml(object)}</Contents>`,
  );

  return xmlResponse(
    "ListBucketResult",
    [
      `<IsTruncated>${output?.IsTruncated ?? false}</IsTruncated>`,
      xml({ NextContinuationToken: output?.NextContinuationToken }),
      ...objects,
    ].join(""),
  );
}

async function listObjectVersions(
  bucket: string,
  query: Record<string, string>,
): Promise<WireResponse> {
  const keyMarker = query["key-marker"];
  const versionIdMarker = query["version-id-marker"];
  const output = await s3.send(
    new ListObjectVersionsCommand({
      Bucket: bucket,
      Prefix: query.prefix,
      ...(keyMarker ? { KeyMarker: keyMarker } : {}),
      ...(versionIdMarker ? { VersionIdMarker: versionIdMarker } : {}),
    }),
  );
  const versions = (output?.Versions ?? []).map(
    (version) => `<Version>${xml(version)}</Version>`,
  );
  const markers = (output?.DeleteMarkers ?? []).map(
    (marker) => `<DeleteMarker>${xml(marker)}</DeleteMarker>`,
  );

  return xmlResponse(
    "ListVersionsResult",
    [
      `<IsTruncated>${output?.IsTruncated ?? false}</IsTruncated>`,
      xml({
        NextKeyMarker: output?.NextKeyMarker,
        NextVersionIdMarker: output?.NextVersionIdMarker,
      }),
      ...versions,
      ...markers,
    ].join(""),
  );
}

/** Reads a mocked object body, whichever of the SDK's readers the test gave it. */
async function readBody(body: any): Promise<Uint8Array | string> {
  if (body === undefined || body === null) return "";
  if (typeof body === "string" || body instanceof Uint8Array) return body;
  if (typeof body.transformToByteArray === "function") {
    return body.transformToByteArray();
  }
  if (typeof body.transformToString === "function") {
    return body.transformToString();
  }

  return Buffer.concat(await Array.fromAsync(body as AsyncIterable<Buffer>));
}

/** Sends one request to the mock of the service it names, or to the test's fetch. */
async function route(request: WireRequest): Promise<WireResponse> {
  const { hostname, pathname } = new URL(request.url);
  const target = request.headers["x-amz-target"] ?? "";
  const [, operation = ""] = target.split(".");
  try {
    if (target.startsWith("DynamoDB")) {
      return await answerDynamo(operation, request);
    }
    if (target.startsWith("AmazonSQS")) {
      const input = JSON.parse(Buffer.from(request.body, "base64").toString());
      const output = await sqs.send(new SQS_COMMANDS[operation](input) as any);
      return json({ Successful: [], Failed: [], ...output });
    }
    if (hostname.startsWith("s3vectors")) {
      const input = JSON.parse(Buffer.from(request.body, "base64").toString());
      const command = new VECTOR_COMMANDS[pathname.slice(1)](input);
      const output: any = await vectors.send(command as any);
      return json({ distanceMetric: "cosine", vectors: [], ...output });
    }
    if (hostname.startsWith("bedrock-runtime")) {
      return await answerBedrock(request);
    }
    if (hostname.startsWith("lambda.")) return await answerLambda(request);
    // A browser-style upload form is a plain request, so it reaches the test's fetch.
    const isForm = request.headers["content-type"]?.startsWith("multipart/");
    if (hostname.endsWith(".amazonaws.com") && !isForm) {
      return await answerS3(request);
    }
  } catch (error) {
    const isXml = /(^|\.)s3\./.test(hostname);
    return awsError(error as any, isXml, request.method === "HEAD");
  }

  const isRead = request.method === "GET";
  const response = await globalThis.fetch(request.url, {
    method: request.method,
    headers: request.headers,
    ...(isRead ? {} : { body: Buffer.from(request.body, "base64") }),
  });

  return {
    status: response.status,
    headers: Object.fromEntries(response.headers ?? []),
    body: new Uint8Array(await response.arrayBuffer()),
  };
}

/** An SDK error as the service would send it. A plain Error stands for a failed connection. */
function awsError(error: any, isXml: boolean, isHead: boolean): WireResponse {
  if (!error?.$metadata && error?.name === "Error") throw error;
  const status = error.$metadata?.httpStatusCode ?? 400;
  if (isHead) {
    return { status: error.name === "NotFound" ? 404 : status, body: "" };
  }
  if (isXml) {
    const code = `<Code>${error.name}</Code><Message>${error.message}</Message>`;
    return xmlResponse("Error", code, status);
  }

  return {
    ...json({
      __type: `com.amazonaws#${error.name}`,
      message: error.message,
      ...(error.Item ? { Item: error.Item } : {}),
      ...(error.CancellationReasons
        ? { CancellationReasons: error.CancellationReasons }
        : {}),
    }),
    headers: { "x-amzn-errortype": error.name },
    status: status,
  };
}

function json(
  body: unknown,
  headers: Record<string, string | undefined> = {},
): WireResponse {
  return {
    status: 200,
    headers: Object.fromEntries(
      Object.entries(headers).filter(([, value]) => value !== undefined),
    ) as Record<string, string>,
    body: JSON.stringify(body),
  };
}

/** Converts every item in a DynamoDB request or response, leaving the envelope as it is. */
function mapItems(value: any, convert: (item: any) => any): any {
  if (Array.isArray(value))
    return value.map((entry) => mapItems(entry, convert));
  if (value === null || typeof value !== "object") return value;

  return Object.fromEntries(
    Object.entries(value).flatMap(([key, entry]: [string, any]) => {
      if (key === "$metadata" || entry === undefined) return [];
      if (ITEM_KEYS.has(key)) return [[key, convert(entry)]];
      if (ITEM_LIST_KEYS.has(key)) return [[key, entry.map(convert)]];
      if (key === "Responses" && !Array.isArray(entry)) {
        return [
          [
            key,
            Object.fromEntries(
              Object.entries(entry).map(([table, items]) => [
                table,
                (items as any[]).map(convert),
              ]),
            ),
          ],
        ];
      }
      return [[key, mapItems(entry, convert)]];
    }),
  );
}

function marshall(item: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(item)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => [
        key,
        convertToAttr(value as any, { removeUndefinedValues: true }),
      ]),
  );
}

function objectHeaders(output: any): Record<string, string> {
  return {
    ...(output?.ContentLength === undefined
      ? {}
      : { "content-length": String(output.ContentLength) }),
    ...(output?.VersionId ? { "x-amz-version-id": output.VersionId } : {}),
    ...Object.fromEntries(
      Object.entries(output?.Metadata ?? {}).map(([name, value]) => [
        `x-amz-meta-${name}`,
        String(value),
      ]),
    ),
  };
}

function startHarness(): ChildProcess {
  harness = spawn(HARNESS, { stdio: ["pipe", "pipe", "pipe"] });
  // A call's result follows its log lines on stderr, so both have arrived when it resolves.
  createInterface({ input: harness.stderr! }).on("line", (line) => {
    if (!line.startsWith('{"done":')) {
      console.error(line);
      return;
    }
    const message = JSON.parse(line);
    const call = calls.get(message.done);
    calls.delete(message.done);
    if (message.error === undefined) call?.resolve(message.result ?? undefined);
    else call?.reject(new Error(message.error));
  });
  harness.on("exit", (code) => {
    for (const call of calls.values()) {
      call.reject(new Error(`The Rust harness stopped with code ${code}`));
    }
    calls.clear();
    harness = undefined;
  });
  createInterface({ input: harness.stdout! }).on("line", (line) => {
    // The handlers log to stdout too, as they do on Lambda.
    if (!line.startsWith("{")) return;
    void answer(JSON.parse(line));
  });
  process.on("exit", () => harness?.kill());

  return harness;
}

/** The test's environment, with null for each variable a test has removed since. */
function testEnv(): Record<string, string | null> {
  for (const name of Object.keys(process.env)) sentEnvNames.add(name);

  return {
    ...Object.fromEntries([...sentEnvNames].map((name) => [name, null])),
    ACCOUNTS_TABLE_NAME: "accounts",
    DEPLOYMENT_STAGE: null,
    PIPELINE_QUEUE_URL: "https://sqs.us-east-1.amazonaws.com/1/pipeline",
    PLANS_TABLE_NAME: "plans",
    RATE_LIMITS_TABLE_NAME: "rate-limits",
    STORAGE_BUCKET_NAME: "storage",
    TABLE_NAME: "meta",
    TAGS_TABLE_NAME: "tags",
    VECTOR_BUCKET_NAME: "vectors",
    VECTOR_INDEX_NAME: "index",
    ...process.env,
    AWS_ACCESS_KEY_ID: "test",
    AWS_ENDPOINT_URL: null,
    AWS_REGION: "us-east-1",
    AWS_SECRET_ACCESS_KEY: "test",
    AWS_SESSION_TOKEN: null,
  } as Record<string, string | null>;
}

function unmarshall(item: Record<string, any>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(item).map(([key, value]) => [key, convertToNative(value)]),
  );
}

function xml(fields: object): string {
  return Object.entries(fields)
    .filter(([, value]) => ["string", "number"].includes(typeof value))
    .map(
      ([name, value]) =>
        `<${name}>${String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;")}</${name}>`,
    )
    .join("");
}

function xmlBlocks(text: string, name: string): string[] {
  return [...text.matchAll(new RegExp(`<${name}>(.*?)</${name}>`, "gs"))].map(
    ([, block]) => block,
  );
}

function xmlResponse(name: string, body: string, status = 200): WireResponse {
  return { status: status, body: `<${name}>${body}</${name}>` };
}

function xmlText(text: string, name: string): string | undefined {
  return xmlBlocks(text, name)[0]
    ?.replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}
