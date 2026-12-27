import { type ChildProcess, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { FUNCTIONS, ROUTES } from "./functions.ts";
import { type Invocation, Sandbox, type Version } from "./lambda.ts";

const LAB = process.env.BENCH_LAB ?? "/root/lab";
const SLOT = Number(process.env.BENCH_SLOT ?? 0) * 10;
const CONTROL = `http://127.0.0.1:${4568 + SLOT}`;
const DYNAMO = `http://127.0.0.1:${8000 + SLOT}`;
const AWS = `https://127.0.0.1:${4566 + SLOT}`;
const FAKE_CPUS = "2,3";
const ACCOUNT = "123456789012";
const BUCKET = `cheapkb-storage-${ACCOUNT}-us-east-1`;
const QUEUE = `cheapkb-pipeline-queue-${ACCOUNT}-us-east-1`;
export const PIPELINE_DLQ = `cheapkb-pipeline-dlq-${ACCOUNT}-us-east-1`;
export const ADAPTER_DLQ = `cheapkb-adapter-dlq-${ACCOUNT}-us-east-1`;
export const TABLES = {
  accounts: `cheapkb-accounts-${ACCOUNT}-us-east-1`,
  meta: `cheapkb-meta-${ACCOUNT}-us-east-1`,
  plans: `cheapkb-plans-${ACCOUNT}-us-east-1`,
  rateLimits: `cheapkb-rate-limits-${ACCOUNT}-us-east-1`,
  tags: `cheapkb-tags-${ACCOUNT}-us-east-1`,
};
const ENV = {
  AWS_REGION: "us-east-1",
  AWS_DEFAULT_REGION: "us-east-1",
  AWS_ACCESS_KEY_ID: "ASIABENCHBENCHBENCH0",
  AWS_SECRET_ACCESS_KEY: "bench-secret",
  AWS_SESSION_TOKEN: "bench-session",
  AWS_ENDPOINT_URL: AWS,
  AWS_ENDPOINT_URL_BEDROCK_RUNTIME: `https://127.0.0.1:${4567 + SLOT}`,
  TABLE_NAME: TABLES.meta,
  PLANS_TABLE_NAME: TABLES.plans,
  ACCOUNTS_TABLE_NAME: TABLES.accounts,
  TAGS_TABLE_NAME: TABLES.tags,
  RATE_LIMITS_TABLE_NAME: TABLES.rateLimits,
  DEFAULT_PLAN_ID: "basic",
  INGEST_ADAPTER_NAME: "ingest-adapter",
  STORAGE_BUCKET_NAME: BUCKET,
  PIPELINE_QUEUE_URL: `${AWS}/${ACCOUNT}/${QUEUE}`,
  PIPELINE_DLQ_URL: `${AWS}/${ACCOUNT}/${PIPELINE_DLQ}`,
  ADAPTER_DLQ_URL: `${AWS}/${ACCOUNT}/${ADAPTER_DLQ}`,
  VECTOR_BUCKET_NAME: `cheapkb-vecs-${ACCOUNT}-us-east-1`,
  VECTOR_INDEX_NAME: "default",
  CHUNK_MAX_TOKENS: "700",
  CHUNK_OVERLAP_TOKENS: "100",
  MAX_UPLOAD_BYTES: "52428800",
  MAX_IMAGE_UPLOAD_BYTES: "5242880",
  MAX_CHUNKS_PER_DOCUMENT: "1000",
  MAX_STORAGE_BYTES: "1073741824",
  EMBEDDING_INPUT_PRICE_PER_1M_TOKENS: "0.12",
  DEPLOYMENT_STAGE: "production",
  POSTHOG_KEY: "",
  POSTHOG_HOST: "https://eu.i.posthog.com",
  APP_ORIGIN: "https://app.example.com",
  BEDROCK_EMBEDDING_MODEL: "us.cohere.embed-v4:0",
  EMBEDDING_DIMENSION: "1024",
  VECTOR_BATCH: "500",
  EMBED_BATCH: "10",
};

export type Call = {
  service: string;
  op: string;
  input: Record<string, unknown>;
  status: number;
  error?: string;
  startMs: number;
  endMs: number;
  requestBytes: number;
  responseBytes: number;
  capacity?: { read: number; write: number };
  inputTokens?: number;
};
export type Reply = {
  status: number;
  headers: Record<string, string>;
  body: string;
};
export type Trace = {
  name: string;
  cold: boolean;
  initMs: number;
  invocation: Invocation;
  calls: Call[];
};

let services: ChildProcess[] = [];

/** The deployed stack for one version: API routes, S3 and queue triggers, and warm functions. */
export class Cloud {
  readonly version: Version;
  readonly queue = QUEUE;
  readonly traces: Trace[] = [];
  private readonly memory: Record<string, number>;
  private readonly limited: boolean;
  private readonly sandboxes = new Map<string, Sandbox>();
  private readonly verdicts = new Map<string, Record<string, unknown> | null>();

  constructor(
    version: Version,
    memory: Record<string, number> = {},
    limited = true,
  ) {
    this.version = version;
    this.memory = memory;
    this.limited = limited;
  }

  /** Empties every table, bucket, queue and index, and stops the running functions. */
  async reset(): Promise<void> {
    await this.stop();
    this.verdicts.clear();
    this.traces.length = 0;
    await control("/reset");
    await createTables();
  }

  async stop(): Promise<void> {
    await Promise.all([...this.sandboxes.values()].map((box) => box.stop()));
    this.sandboxes.clear();
  }

  /** Stops one function's environment, so its next call is a cold start. */
  async stopOne(name: string): Promise<void> {
    await this.sandboxes.get(name)?.stop();
    this.sandboxes.delete(name);
  }

  /** Forgets cached authorizer verdicts, as API Gateway does after 5 minutes. */
  clearVerdicts(): void {
    this.verdicts.clear();
  }

  sandbox(name: string): Sandbox | undefined {
    return this.sandboxes.get(name);
  }

  /** Invokes a function by name, starting it first when it is not warm. */
  async invoke(name: string, event: unknown): Promise<Invocation> {
    let sandbox = this.sandboxes.get(name);
    const cold = !sandbox;
    if (!sandbox) {
      sandbox = new Sandbox(
        name,
        this.version,
        this.memory[name] ?? FUNCTIONS[name].memory,
        this.limited,
      );
      await sandbox.start(ENV);
      this.sandboxes.set(name, sandbox);
    }
    await control("/calls");
    let invocation: Invocation;
    try {
      invocation = await sandbox.invoke(event);
    } catch (error) {
      await sandbox.stop();
      this.sandboxes.delete(name);
      invocation = {
        result: undefined,
        error: {
          errorType: "Runtime.ExitError",
          errorMessage: (error as Error).message,
        },
        startMs: 0,
        endMs: 0,
        durationMs: 0,
        cpuMs: 0,
      };
    }
    this.traces.push({
      name: name,
      cold: cold,
      initMs: cold ? sandbox.initMs : 0,
      invocation: invocation,
      calls: (await control("/calls")) as Call[],
    });

    return invocation;
  }

  /** Calls the HTTP API as a client would, through the authorizer and the route's function. */
  async request(
    method: string,
    path: string,
    token: string | undefined,
    body?: unknown,
    extraHeaders: Record<string, string> = {},
  ): Promise<Reply> {
    const url = new URL(path, "https://api.example.com");
    const headers: Record<string, string> = {
      accept: "application/json",
      host: "api.example.com",
      "user-agent": "bench",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...extraHeaders,
    };
    const route =
      url.pathname === "/mcp" ? "ANY /mcp" : matchRoute(method, url);
    if (!route) return { status: 404, headers: {}, body: "Not Found" };
    let authorizer: Record<string, unknown> | undefined;
    if (route !== "ANY /mcp") {
      if (!token) return { status: 401, headers: {}, body: "Unauthorized" };
      if (!this.verdicts.has(token)) {
        const { result, error } = await this.invoke("authorizer", {
          version: "2.0",
          type: "REQUEST",
          routeArn: `arn:aws:execute-api:us-east-1:${ACCOUNT}:api/v1/${method}${url.pathname}`,
          identitySource: [headers.authorization],
          routeKey: route,
          rawPath: `/v1${url.pathname}`,
          rawQueryString: url.search.slice(1),
          headers: headers,
          requestContext: requestContext(method, url, route),
        });
        if (error) return { status: 500, headers: {}, body: "Internal error" };
        const verdict = result as {
          isAuthorized: boolean;
          context: Record<string, unknown>;
        };
        this.verdicts.set(token, verdict.isAuthorized ? verdict.context : null);
      }
      const context = this.verdicts.get(token);
      if (!context) return { status: 403, headers: {}, body: "Forbidden" };
      authorizer = { lambda: context };
    }
    const pattern = route.split(" ")[1].split("/");
    const parameters = Object.fromEntries(
      pattern.flatMap((part, i) =>
        part.startsWith("{")
          ? [
              [
                part.slice(1, -1),
                decodeURIComponent(url.pathname.split("/")[i]),
              ],
            ]
          : [],
      ),
    );
    const { result, error } = await this.invoke(
      route === "ANY /mcp" ? "mcp" : ROUTES[route],
      {
        version: "2.0",
        routeKey: route,
        rawPath: `/v1${url.pathname}`,
        rawQueryString: url.search.slice(1),
        headers: headers,
        ...(url.search
          ? { queryStringParameters: Object.fromEntries(url.searchParams) }
          : {}),
        ...(Object.keys(parameters).length > 0
          ? { pathParameters: parameters }
          : {}),
        requestContext: {
          ...requestContext(method, url, route),
          ...(authorizer ? { authorizer: authorizer } : {}),
        },
        ...(body === undefined
          ? {}
          : { body: typeof body === "string" ? body : JSON.stringify(body) }),
        isBase64Encoded: false,
      },
    );
    if (error) {
      return { status: 500, headers: {}, body: "Internal Server Error" };
    }
    const reply = result as {
      statusCode?: number;
      headers?: Record<string, string>;
      body?: string;
    };

    return {
      status: reply.statusCode ?? 200,
      headers: Object.fromEntries(
        Object.entries(reply.headers ?? {}).map(([name, value]) => [
          name.toLowerCase(),
          String(value),
        ]),
      ),
      body: reply.body ?? "",
    };
  }

  /** Delivers S3 events and queue messages until nothing is left to process. */
  async settle(): Promise<void> {
    for (let round = 0; round < 2000; round += 1) {
      const events = (await control("/events")) as Array<
        Record<string, unknown>
      >;
      for (const event of events) await this.deliver(event);
      const messages = (await control("/receive", {
        queue: QUEUE,
        max: 10,
      })) as Array<{ id: string; body: string; receives: number }>;
      if (messages.length > 0) {
        const { result, error } = await this.invoke("pipeline", {
          Records: messages.map((message) => ({
            messageId: message.id,
            receiptHandle: message.id,
            body: message.body,
            attributes: {
              ApproximateReceiveCount: String(message.receives),
              SentTimestamp: String(Date.now()),
              SenderId: "sender",
              ApproximateFirstReceiveTimestamp: String(Date.now()),
            },
            messageAttributes: {},
            md5OfBody: "",
            eventSource: "aws:sqs",
            eventSourceARN: `arn:aws:sqs:us-east-1:${ACCOUNT}:${QUEUE}`,
            awsRegion: "us-east-1",
          })),
        });
        const failed = error
          ? messages.map((message) => message.id)
          : (
              (
                result as {
                  batchItemFailures?: Array<{ itemIdentifier: string }>;
                }
              ).batchItemFailures ?? []
            ).map((entry) => entry.itemIdentifier);
        await control("/settle", {
          queue: QUEUE,
          deleted: messages
            .map((message) => message.id)
            .filter((id) => !failed.includes(id)),
          returned: failed,
          dlq: PIPELINE_DLQ,
        });
      }
      if (events.length === 0 && messages.length === 0) return;
    }
    throw new Error("The pipeline did not settle");
  }

  /** Runs the function an S3 or Lambda event targets, retrying twice, then dead-letters it. */
  private async deliver(event: Record<string, unknown>): Promise<void> {
    const name =
      event.source === "lambda"
        ? String(event.function).split(":").pop()!
        : String(event.eventName).startsWith("ObjectCreated")
          ? "ingest-adapter"
          : "cleanup-adapter";
    const payload =
      event.source === "lambda"
        ? event.payload
        : { Records: [s3Record(event)] };
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (!(await this.invoke(name, payload)).error) return;
    }
    await control("/send", {
      queue: ADAPTER_DLQ,
      body: JSON.stringify({
        version: "1.0",
        requestContext: {
          functionArn: `arn:aws:lambda:us-east-1:${ACCOUNT}:function:${name}`,
          condition: "RetriesExhausted",
          approximateInvokeCount: 3,
        },
        requestPayload: payload,
      }),
    });
  }
}

/** Starts DynamoDB Local and the AWS fakes on their own cores. */
export async function startServices(): Promise<void> {
  setDefaultCACertificates([
    ...getCACertificates("default"),
    readFileSync(`${LAB}/tls/ca.pem`, "utf8"),
  ]);
  services = [
    spawn(
      "taskset",
      [
        "-c",
        FAKE_CPUS,
        "java",
        `-Djava.library.path=${LAB}/ddb/DynamoDBLocal_lib`,
        "-jar",
        `${LAB}/ddb/DynamoDBLocal.jar`,
        "-inMemory",
        "-sharedDb",
        "-disableTelemetry",
        "-port",
        String(8000 + SLOT),
      ],
      { stdio: "ignore" },
    ),
    spawn(
      "taskset",
      ["-c", FAKE_CPUS, process.execPath, `${import.meta.dirname}/aws.ts`],
      { stdio: ["ignore", "inherit", "inherit"] },
    ),
  ];
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      await control("/calls");
      await dynamo("ListTables", {});
      await warmDynamo();
      return;
    } catch {
      await new Promise((resolve) => {
        setTimeout(resolve, 200);
      });
    }
  }
  throw new Error("The local services did not start");
}

export function stopServices(): void {
  for (const service of services) service.kill("SIGKILL");
}

export async function control(path: string, body?: unknown): Promise<unknown> {
  const response = await fetch(`${CONTROL}${path}`, {
    method: "POST",
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  return response.json();
}

export async function dynamo(
  op: string,
  input: unknown,
): Promise<Record<string, unknown>> {
  const response = await fetch(DYNAMO, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-amz-json-1.0",
      "X-Amz-Target": `DynamoDB_20120810.${op}`,
      Authorization:
        "AWS4-HMAC-SHA256 Credential=bench/20260101/us-east-1/dynamodb/aws4_request, SignedHeaders=host, Signature=0",
    },
    body: JSON.stringify(input),
  });
  const output = (await response.json()) as Record<string, unknown>;
  if (!response.ok) throw new Error(JSON.stringify(output));

  return output;
}

/** Posts a file to the presigned form an upload returned, as a browser does. */
export async function postFile(
  upload: { uploadUrl: string; uploadFields: Record<string, string> },
  bytes: Buffer,
): Promise<number> {
  const form = new FormData();
  for (const [name, value] of Object.entries(upload.uploadFields)) {
    form.append(name, value);
  }
  form.append("file", new Blob([new Uint8Array(bytes)]));
  const response = await fetch(upload.uploadUrl, {
    method: "POST",
    body: form,
  });

  return response.status;
}

/** Every row of every table, for comparing what two versions stored. */
export async function tableRows(): Promise<
  Record<string, Array<Record<string, unknown>>>
> {
  const rows: Record<string, Array<Record<string, unknown>>> = {};
  for (const [name, table] of Object.entries(TABLES)) {
    rows[name] = [];
    let startKey: unknown;
    do {
      const page = await dynamo("Scan", {
        TableName: table,
        ConsistentRead: true,
        ...(startKey ? { ExclusiveStartKey: startKey } : {}),
      });
      rows[name].push(...(page.Items as Array<Record<string, unknown>>));
      startKey = page.LastEvaluatedKey;
    } while (startKey);
  }

  return rows;
}

async function createTables(): Promise<void> {
  const { TableNames } = await dynamo("ListTables", {});
  for (const table of TableNames as string[]) {
    await dynamo("DeleteTable", { TableName: table });
  }
  for (const table of Object.values(TABLES)) {
    const keys = ["pk", "sk"];
    const isMeta = table === TABLES.meta;
    await dynamo("CreateTable", {
      TableName: table,
      BillingMode: "PAY_PER_REQUEST",
      AttributeDefinitions: [
        ...keys,
        ...(isMeta ? ["gsi2pk", "gsi2sk"] : []),
      ].map((name) => ({ AttributeName: name, AttributeType: "S" })),
      KeySchema: [
        { AttributeName: "pk", KeyType: "HASH" },
        { AttributeName: "sk", KeyType: "RANGE" },
      ],
      ...(isMeta
        ? {
            GlobalSecondaryIndexes: [
              {
                IndexName: "GSI2",
                KeySchema: [
                  { AttributeName: "gsi2pk", KeyType: "HASH" },
                  { AttributeName: "gsi2sk", KeyType: "RANGE" },
                ],
                Projection: { ProjectionType: "ALL" },
              },
            ],
          }
        : {}),
    });
  }
  await dynamo("PutItem", {
    TableName: TABLES.plans,
    Item: {
      pk: { S: "PLAN#basic" },
      sk: { S: "PLAN" },
      planId: { S: "basic" },
      label: { S: "Basic" },
      priceMonthlyCents: { N: "0" },
      monthlyAllowanceCents: { N: "100" },
    },
  });
}

/** DynamoDB Local starts slower than the latency it stands in for, so its JVM is warmed first. */
async function warmDynamo(): Promise<void> {
  await createTables();
  const key = { pk: { S: "WARM" }, sk: { S: "WARM" } };
  for (let i = 0; i < 400; i += 1) {
    await dynamo("TransactWriteItems", {
      TransactItems: [
        {
          Update: {
            TableName: TABLES.meta,
            Key: key,
            UpdateExpression: "SET n = if_not_exists(n, :z) + :o",
            ConditionExpression: "attribute_not_exists(pk) OR n >= :z",
            ExpressionAttributeValues: { ":z": { N: "0" }, ":o": { N: "1" } },
          },
        },
        { Put: { TableName: TABLES.accounts, Item: key } },
      ],
    });
    await dynamo("UpdateItem", {
      TableName: TABLES.meta,
      Key: key,
      UpdateExpression: "SET n = if_not_exists(n, :z) + :o",
      ExpressionAttributeValues: { ":z": { N: "0" }, ":o": { N: "1" } },
    });
    await dynamo("GetItem", { TableName: TABLES.meta, Key: key });
    await dynamo("Query", {
      TableName: TABLES.meta,
      KeyConditionExpression: "pk = :pk AND begins_with(sk, :sk)",
      ExpressionAttributeValues: { ":pk": key.pk, ":sk": key.sk },
    });
  }
}

function matchRoute(method: string, url: URL): string | undefined {
  const parts = url.pathname.split("/");

  return Object.keys(ROUTES)
    .sort((a, b) => Number(a.includes("{")) - Number(b.includes("{")))
    .find((route) => {
      const [routeMethod, path] = route.split(" ");
      const pattern = path.split("/");
      return (
        routeMethod === method &&
        pattern.length === parts.length &&
        pattern.every((part, i) => part.startsWith("{") || part === parts[i])
      );
    });
}

function requestContext(
  method: string,
  url: URL,
  route: string,
): Record<string, unknown> {
  return {
    accountId: ACCOUNT,
    apiId: "api",
    domainName: "api.example.com",
    domainPrefix: "api",
    http: {
      method: method,
      path: `/v1${url.pathname}`,
      protocol: "HTTP/1.1",
      sourceIp: "127.0.0.1",
      userAgent: "bench",
    },
    requestId: "request-id",
    routeKey: route,
    stage: "v1",
    time: new Date().toUTCString(),
    timeEpoch: Date.now(),
  };
}

function s3Record(event: Record<string, unknown>): Record<string, unknown> {
  return {
    eventVersion: "2.1",
    eventSource: "aws:s3",
    awsRegion: "us-east-1",
    eventTime: new Date().toISOString(),
    eventName: event.eventName,
    userIdentity: { principalId: "AWS:BENCH" },
    requestParameters: { sourceIPAddress: "127.0.0.1" },
    responseElements: {
      "x-amz-request-id": "request-id",
      "x-amz-id-2": "id-2",
    },
    s3: {
      s3SchemaVersion: "1.0",
      configurationId: "bench",
      bucket: {
        name: event.bucket,
        ownerIdentity: { principalId: "BENCH" },
        arn: `arn:aws:s3:::${String(event.bucket)}`,
      },
      object: {
        key: event.key,
        size: event.size,
        eTag: "etag",
        versionId: event.versionId,
        sequencer: event.sequencer,
      },
    },
  };
}
