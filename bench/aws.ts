import {
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  sign,
} from "node:crypto";
import { readFileSync } from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import http2 from "node:http2";
import https from "node:https";

// Local stand-in for the AWS services cheapkb calls, plus shoo.dev. DynamoDB requests go to
// DynamoDB Local; the rest is held in memory. Every call is delayed to a fixed latency and logged.
// BENCH_SLOT moves every port, so two runs can share a machine.
const SLOT = Number(process.env.BENCH_SLOT ?? 0) * 10;
const PORT = 4566 + SLOT;
const BEDROCK_PORT = 4567 + SLOT;
const CONTROL_PORT = 4568 + SLOT;
const DYNAMO_PORT = 8000 + SLOT;
const LAB = process.env.BENCH_LAB ?? "/root/lab";
const TLS = {
  key: readFileSync(`${LAB}/tls/server.key`),
  cert: readFileSync(`${LAB}/tls/server.pem`),
};
const SECRET_KEY = "bench-secret";
const SESSION_TOKEN = "bench-session";
const DIMENSION = 1024;
// Assumed same-region service times in milliseconds, before transfer. README.md explains them.
const LATENCY: Record<string, number> = {
  "bedrock:InvokeModel": 120,
  "bedrock:InvokeModel:perInput": 8,
  "dynamodb:BatchGetItem": 6,
  "dynamodb:BatchWriteItem": 10,
  "dynamodb:DeleteItem": 6,
  "dynamodb:GetItem": 4,
  "dynamodb:PutItem": 6,
  "dynamodb:Query": 5,
  "dynamodb:TransactWriteItems": 14,
  "dynamodb:UpdateItem": 6,
  "lambda:Invoke": 20,
  "s3:DeleteObject": 20,
  "s3:DeleteObjects": 40,
  "s3:GetObject": 20,
  "s3:HeadObject": 15,
  "s3:ListObjectVersions": 25,
  "s3:PostObject": 35,
  "s3:PutObject": 35,
  "s3vectors:DeleteVectors": 60,
  "s3vectors:GetVectors": 60,
  "s3vectors:PutVectors": 90,
  "s3vectors:QueryVectors": 100,
  "shoo:check": 60,
  "shoo:jwks": 60,
  "sqs:DeleteMessage": 6,
  "sqs:ReceiveMessage": 6,
  "sqs:SendMessage": 8,
  "sqs:SendMessageBatch": 10,
};
// S3 body transfer at about 100 MB/s.
const S3_BYTES_PER_MS = 100_000;

type Call = {
  service: string;
  op: string;
  input: unknown;
  status: number;
  error?: string;
  startMs: number;
  endMs: number;
  requestBytes: number;
  responseBytes: number;
  capacity?: { read: number; write: number };
  inputTokens?: number;
};
type Reply = {
  status: number;
  headers?: Record<string, string>;
  body?: string | Buffer;
};
type S3Version = {
  versionId: string;
  marker: boolean;
  body: Buffer;
  headers: Record<string, string>;
  modified: string;
};
type Vector = {
  key: string;
  data: { float32: number[] };
  metadata: Record<string, unknown>;
};

const agent = new http.Agent({ keepAlive: true, maxSockets: 64 });
const shooKey = createPrivateKey(readFileSync(`${LAB}/tls/shoo.key`));
const objects = new Map<string, S3Version[]>();
const queues = new Map<
  string,
  Array<{ id: string; body: string; receives: number; hidden: boolean }>
>();
const vectors = new Map<string, Vector>();
let calls: Call[] = [];
let events: Array<Record<string, unknown>> = [];
let faults: Array<{ op: string; reply: Reply; skip: number }> = [];
let scale = 1;
let sequence = 0;
let s3Events = 0;

https
  .createServer(TLS, (req, res) => void serve(req, res))
  .listen(PORT, "127.0.0.1");
https
  .createServer(TLS, (req, res) => void serve(req, res))
  .listen({ host: "127.0.0.1", port: 443, reusePort: true });
http2
  .createSecureServer({ ...TLS, allowHTTP1: true }, (req, res) => {
    void serve(
      req as unknown as IncomingMessage,
      res as unknown as ServerResponse,
    );
  })
  .listen(BEDROCK_PORT, "127.0.0.1");
http
  .createServer((req, res) => void control(req, res))
  .listen(CONTROL_PORT, "127.0.0.1");

/** Harness-only endpoint: resets state, sets latency and faults, and hands over events and logs. */
async function control(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://control");
  const body = await readBody(req);
  const input = body.length > 0 ? JSON.parse(body.toString()) : {};
  let output: unknown = {};
  if (url.pathname === "/reset") {
    objects.clear();
    queues.clear();
    vectors.clear();
    calls = [];
    events = [];
    faults = [];
    s3Events = 0;
  } else if (url.pathname === "/purge-faults") {
    faults = [];
  } else if (url.pathname === "/purge") {
    queues.clear();
  } else if (url.pathname === "/scale") {
    ({ scale } = input);
  } else if (url.pathname === "/shoo") {
    output = { token: signShooToken(input.claims ?? {}) };
  } else if (url.pathname === "/fault") {
    faults.push({ skip: 0, ...input });
  } else if (url.pathname === "/calls") {
    output = calls;
    calls = [];
  } else if (url.pathname === "/events") {
    output = events;
    events = [];
  } else if (url.pathname === "/delete-file") {
    // Someone deletes an uploaded file in the S3 console, which hides it behind a marker.
    for (const key of [...objects.keys()].filter((name) =>
      name.includes(`/raw/${input.documentId}/`),
    )) {
      markDeleted(key);
    }
  } else if (url.pathname === "/receive") {
    output = receive(input.queue, input.max);
  } else if (url.pathname === "/settle") {
    settle(input.queue, input.deleted, input.returned, input.dlq);
  } else if (url.pathname === "/send") {
    enqueue(input.queue, input.body);
  } else if (url.pathname === "/state") {
    output = {
      objects: Object.fromEntries(
        [...objects].map(([key, versions]) => [
          key,
          versions.map(({ marker, body: bytes, headers }) => ({
            marker: marker,
            // Derived files hold times and ids, so their text is compared after normalizing.
            ...(key.includes("/parsed/")
              ? { text: bytes.toString() }
              : { sha256: createHash("sha256").update(bytes).digest("hex") }),
            contentType: headers["content-type"],
          })),
        ]),
      ),
      queues: Object.fromEntries(queues),
      vectors: [...vectors.values()].sort((a, b) => (a.key < b.key ? -1 : 1)),
    };
  }
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(output));
}

/** Forwards one DynamoDB call, asking for consumed capacity so the cost model can use it. */
async function dynamodb(
  op: string,
  body: Buffer,
): Promise<Reply & { capacity?: Call["capacity"] }> {
  const input = {
    ...JSON.parse(body.toString()),
    ReturnConsumedCapacity: "TOTAL",
  };
  const response = await new Promise<{ status: number; text: string }>(
    (resolve, reject) => {
      const request = http.request(
        {
          agent: agent,
          port: DYNAMO_PORT,
          method: "POST",
          headers: {
            "Content-Type": "application/x-amz-json-1.0",
            "X-Amz-Target": `DynamoDB_20120810.${op}`,
            Authorization:
              "AWS4-HMAC-SHA256 Credential=bench/20260101/us-east-1/dynamodb/aws4_request, SignedHeaders=host, Signature=0",
          },
        },
        (reply) => {
          readBody(reply)
            .then((bytes) =>
              resolve({
                status: reply.statusCode ?? 500,
                text: bytes.toString(),
              }),
            )
            .catch(reject);
        },
      );
      request.on("error", reject);
      request.end(JSON.stringify(input));
    },
  );
  const output = JSON.parse(response.text || "{}");
  const consumed = [output.ConsumedCapacity ?? []].flat() as Array<{
    CapacityUnits?: number;
  }>;
  const units = consumed.reduce(
    (total, entry) => total + (entry.CapacityUnits ?? 0),
    0,
  );
  delete output.ConsumedCapacity;
  const reads = op === "GetItem" || op === "Query" || op === "BatchGetItem";

  return {
    status: response.status,
    headers: { "content-type": "application/x-amz-json-1.0" },
    body: JSON.stringify(output),
    capacity: { read: reads ? units : 0, write: reads ? 0 : units },
  };
}

function readBody(stream: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    stream.on("data", (part: Buffer) => parts.push(part));
    stream.on("end", () => resolve(Buffer.concat(parts)));
    stream.on("error", reject);
  });
}

/** Routes one AWS request to its fake, then answers once the service's latency has passed. */
async function serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const startMs = performance.timeOrigin + performance.now();
  const url = new URL(req.url ?? "/", "https://aws");
  const raw = await readBody(req);
  const body = decodeAwsChunked(req, raw);
  const target = String(req.headers["x-amz-target"] ?? "");
  const host = String(req.headers.host ?? req.headers[":authority"] ?? "");
  let service: string;
  let op: string;
  let input: unknown;
  let handle: () => Reply | Promise<Reply>;

  if (host.startsWith("shoo.dev")) {
    service = "shoo";
    op = url.pathname === "/.well-known/jwks.json" ? "jwks" : "check";
    input = { path: url.pathname, origin: req.headers.origin };
    handle = () => shoo(op, String(req.headers.authorization));
  } else if (target.startsWith("DynamoDB_")) {
    service = "dynamodb";
    [, op] = target.split(".");
    input = JSON.parse(body.toString());
    handle = () => dynamodb(op, body);
  } else if (target.startsWith("AmazonSQS.")) {
    service = "sqs";
    [, op] = target.split(".");
    input = JSON.parse(body.toString());
    handle = () => sqs(op, input as Record<string, unknown>);
  } else if (/^\/(Put|Get|Delete|Query)Vectors$/.test(url.pathname)) {
    service = "s3vectors";
    op = url.pathname.slice(1);
    input = JSON.parse(body.toString());
    handle = () => s3vectors(op, input as Record<string, unknown>);
  } else if (url.pathname.startsWith("/model/")) {
    service = "bedrock";
    op = "InvokeModel";
    input = {
      model: decodeURIComponent(url.pathname.split("/")[2]),
      metadata: req.headers["x-amzn-bedrock-request-metadata"],
      trace: req.headers["x-amzn-bedrock-trace"],
      body: JSON.parse(body.toString()),
    };
    handle = () => bedrock(JSON.parse(body.toString()));
  } else if (url.pathname.startsWith("/2015-03-31/functions/")) {
    service = "lambda";
    op = "Invoke";
    input = {
      function: decodeURIComponent(url.pathname.split("/")[3]),
      type: req.headers["x-amz-invocation-type"],
      payload: JSON.parse(body.toString()),
    };
    handle = () => {
      events.push({ source: "lambda", ...(input as object) });
      return { status: 202 };
    };
  } else {
    service = "s3";
    op = s3Operation(req.method ?? "GET", url);
    input = {
      key: decodeURIComponent(url.pathname),
      query: url.search,
      range: req.headers.range,
      contentType: req.headers["content-type"],
      body:
        op === "PutObject" && body.length < 200_000
          ? body.toString()
          : op === "DeleteObjects"
            ? body.toString()
            : undefined,
    };
    handle = () => s3(op, url, req, body);
  }

  let reply: Reply & { capacity?: Call["capacity"] };
  const fault = faults.find((entry) => entry.op === `${service}:${op}`);
  if (fault && fault.skip > 0) fault.skip -= 1;
  else if (fault) faults = faults.filter((entry) => entry !== fault);
  if (fault && !faults.includes(fault)) {
    ({ reply } = fault);
  } else {
    try {
      // A browser form carries its signature in its fields, checked with the policy.
      const problem =
        service === "shoo" || op === "PostObject"
          ? ""
          : signatureProblem(req, url, raw);
      reply = problem
        ? s3Error(403, "SignatureDoesNotMatch", problem)
        : await handle();
      if (problem) console.error("[aws] %s:%s %s", service, op, problem);
    } catch (error) {
      console.error("[aws] %s:%s", service, op, error);
      reply = {
        status: 500,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: "The fake failed, see its log" }),
      };
    }
  }

  const responseBytes = Buffer.byteLength(reply.body ?? "");
  let latency = LATENCY[`${service}:${op}`] ?? 0;
  if (service === "s3") {
    latency += (raw.length + responseBytes) / S3_BYTES_PER_MS;
  }
  if (service === "bedrock") {
    const { inputs } = (input as { body: { inputs: unknown[] } }).body;
    latency += LATENCY["bedrock:InvokeModel:perInput"] * (inputs.length - 1);
  }
  // A long poll of an empty queue holds the call open for its wait time.
  if (op === "ReceiveMessage" && reply.body === "{}") {
    latency +=
      Number((input as { WaitTimeSeconds?: number }).WaitTimeSeconds ?? 0) *
      1000;
  }
  const waitMs =
    startMs + latency * scale - (performance.timeOrigin + performance.now());
  if (waitMs > 0) {
    await new Promise((resolve) => {
      setTimeout(resolve, waitMs);
    });
  }
  calls.push({
    service: service,
    op: op,
    input: input,
    status: reply.status,
    error:
      reply.status >= 400 ? String(reply.body ?? "").slice(0, 300) : undefined,
    startMs: startMs,
    endMs: performance.timeOrigin + performance.now(),
    requestBytes: raw.length,
    responseBytes: responseBytes,
    capacity: reply.capacity,
    inputTokens: Number(
      reply.headers?.["x-amzn-bedrock-input-token-count"] ?? 0,
    ),
  });
  sequence += 1;
  res.writeHead(reply.status, {
    "x-amzn-requestid": `request-${sequence}`,
    "x-amz-request-id": `request-${sequence}`,
    ...(reply.status === 204 || req.method === "HEAD"
      ? {}
      : { "content-length": String(responseBytes) }),
    ...reply.headers,
  });
  res.end(req.method === "HEAD" ? undefined : reply.body);
}

/** Embeds each input as a normalized bag of hashed words, so related texts score close. */
function bedrock(body: {
  inputs: Array<{
    content: Array<{
      type: string;
      text?: string;
      image_url?: { url: string };
    }>;
  }>;
}): Reply {
  let tokens = 0;
  const float = body.inputs.map(({ content }) => {
    const embedding = new Float64Array(DIMENSION);
    for (const part of content) {
      const words =
        part.type === "text"
          ? ((part.text ?? "").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
          : [
              createHash("sha1")
                .update(part.image_url?.url ?? "")
                .digest("hex"),
            ];
      tokens += part.type === "text" ? Math.ceil(words.length * 1.3) : 1000;
      for (const word of words) {
        let hash = 2166136261;
        for (let i = 0; i < word.length; i += 1) {
          hash = Math.imul(hash ^ word.charCodeAt(i), 16777619) >>> 0;
        }
        embedding[hash % DIMENSION] += 1;
        embedding[(hash >>> 12) % DIMENSION] += hash & 1 ? 0.5 : -0.5;
      }
    }
    const norm = Math.hypot(...embedding) || 1;

    // A small floor keeps every float at a realistic printed length.
    return Array.from(embedding, (value, i) =>
      Number((value / norm + Math.sin(i + 1) * 1e-3).toFixed(9)),
    );
  });

  return {
    status: 200,
    headers: {
      "content-type": "application/json",
      "x-amzn-bedrock-input-token-count": String(tokens),
    },
    body: JSON.stringify({
      id: "embedding",
      embeddings: { float: float },
      response_type: "embeddings_by_type",
    }),
  };
}

/** Undoes the aws-chunked encoding an SDK may use to append a checksum to an upload. */
function decodeAwsChunked(req: IncomingMessage, raw: Buffer): Buffer {
  const encoding = String(req.headers["content-encoding"] ?? "");
  const payload = String(req.headers["x-amz-content-sha256"] ?? "");
  if (!encoding.includes("aws-chunked") && !payload.startsWith("STREAMING-")) {
    return raw;
  }
  const parts: Buffer[] = [];
  let offset = 0;
  while (offset < raw.length) {
    const lineEnd = raw.indexOf("\r\n", offset);
    const size = parseInt(raw.subarray(offset, lineEnd).toString(), 16);
    if (!size) break;
    parts.push(raw.subarray(lineEnd + 2, lineEnd + 2 + size));
    offset = lineEnd + 2 + size + 2;
  }

  return Buffer.concat(parts);
}

function enqueue(queue: string, body: string): string {
  sequence += 1;
  const id = `message-${sequence}`;
  const messages = queues.get(queue) ?? [];
  messages.push({ id: id, body: body, receives: 0, hidden: false });
  queues.set(queue, messages);

  return id;
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function hmacHex(key: Buffer, text: string): string {
  return createHmac("sha256", key).update(text).digest("hex");
}

function latest(key: string): S3Version | undefined {
  const version = objects.get(key)?.[0];

  return version && !version.marker ? version : undefined;
}

/** Evaluates the S3 Vectors filter operators cheapkb uses; an array value matches any member. */
function matches(
  metadata: Record<string, unknown>,
  filter: Record<string, unknown>,
): boolean {
  return Object.entries(filter).every(([key, condition]) => {
    if (key === "$and") {
      return (condition as Array<Record<string, unknown>>).every((entry) =>
        matches(metadata, entry),
      );
    }
    if (key === "$or") {
      return (condition as Array<Record<string, unknown>>).some((entry) =>
        matches(metadata, entry),
      );
    }
    const values = [metadata[key] ?? []].flat() as Array<string | number>;

    return Object.entries(condition as Record<string, unknown>).every(
      ([operator, expected]) =>
        values.some((value) => {
          if (operator === "$eq") return value === expected;
          if (operator === "$in") {
            return (expected as unknown[]).includes(value);
          }
          if (operator === "$gte") return Number(value) >= Number(expected);
          if (operator === "$lte") return Number(value) <= Number(expected);
          if (operator === "$startsWith") {
            return String(value).startsWith(String(expected));
          }
          throw new Error(`Unknown filter operator ${operator}`);
        }),
    );
  });
}

function putObject(
  key: string,
  body: Buffer,
  headers: Record<string, string>,
  eventName: string,
): S3Version {
  sequence += 1;
  const version = {
    versionId: `v${sequence}`,
    marker: false,
    body: body,
    headers: headers,
    modified: new Date().toISOString(),
  };
  objects.set(key, [version, ...(objects.get(key) ?? [])]);
  pushS3Event(eventName, key, version);

  return version;
}

function markDeleted(key: string): void {
  sequence += 1;
  const marker = {
    versionId: `v${sequence}`,
    marker: true,
    body: Buffer.alloc(0),
    headers: {},
    modified: new Date().toISOString(),
  };
  objects.set(key, [marker, ...(objects.get(key) ?? [])]);
  pushS3Event("ObjectRemoved:DeleteMarkerCreated", key, marker);
}

function pushS3Event(
  eventName: string,
  path: string,
  version: S3Version,
): void {
  const [, bucket, ...rest] = path.split("/");
  const key = rest.join("/");
  if (!key.startsWith("raw/")) return;
  s3Events += 1;
  events.push({
    source: "s3",
    eventName: eventName,
    bucket: bucket,
    key: encodeURIComponent(key).replaceAll("%2F", "/").replaceAll("%20", "+"),
    size: version.body.length,
    versionId: version.versionId,
    sequencer: s3Events.toString(16).toUpperCase().padStart(18, "0"),
  });
}

function receive(
  queue: string,
  max: number,
): Array<{ id: string; body: string; receives: number }> {
  const messages = (queues.get(queue) ?? [])
    .filter((message) => !message.hidden)
    .slice(0, max);
  for (const message of messages) {
    message.hidden = true;
    message.receives += 1;
  }

  return messages;
}

/** Answers one S3 call on a versioned bucket. Paths keep the bucket, as in path-style requests. */
function s3(op: string, url: URL, req: IncomingMessage, body: Buffer): Reply {
  const key = decodeURIComponent(url.pathname);
  const headers = Object.fromEntries(
    Object.entries(req.headers)
      .filter(
        ([name]) => name === "content-type" || name.startsWith("x-amz-meta-"),
      )
      .map(([name, value]) => [name, String(value)]),
  );
  if (op === "PutObject") {
    const version = putObject(key, body, headers, "ObjectCreated:Put");
    return {
      status: 200,
      headers: { etag: '"etag"', "x-amz-version-id": version.versionId },
    };
  }
  if (op === "GetObject" || op === "HeadObject") {
    const versionId = url.searchParams.get("versionId");
    const version = versionId
      ? objects.get(key)?.find((entry) => entry.versionId === versionId)
      : latest(key);
    if (!version || version.marker) {
      return s3Error(404, "NoSuchKey", "The specified key does not exist.");
    }
    const range = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range ?? ""));
    const start = range ? Number(range[1]) : 0;
    const end = range?.[2]
      ? Math.min(Number(range[2]) + 1, version.body.length)
      : version.body.length;
    const bytes = version.body.subarray(start, end);
    return {
      status: range ? 206 : 200,
      headers: {
        ...version.headers,
        etag: '"etag"',
        "last-modified": new Date(version.modified).toUTCString(),
        "x-amz-version-id": version.versionId,
        ...(range
          ? {
              "content-range": `bytes ${start}-${end - 1}/${version.body.length}`,
            }
          : {}),
        ...Object.fromEntries(
          ["content-disposition", "content-type"].flatMap((name) => {
            const value = url.searchParams.get(`response-${name}`);
            return value ? [[name, value]] : [];
          }),
        ),
        ...(op === "HeadObject"
          ? { "content-length": String(bytes.length) }
          : {}),
      },
      body: op === "HeadObject" ? undefined : bytes,
    };
  }
  if (op === "DeleteObject") {
    const versionId = url.searchParams.get("versionId");
    if (versionId) {
      removeVersion(key, versionId);
    } else {
      markDeleted(key);
    }
    return { status: 204 };
  }
  const [, bucket] = key.split("/");
  if (op === "DeleteObjects") {
    for (const [, entry] of body
      .toString()
      .matchAll(/<Object>(.*?)<\/Object>/gs)) {
      const name = unescapeXml(/<Key>(.*?)<\/Key>/s.exec(entry)?.[1] ?? "");
      const id = /<VersionId>(.*?)<\/VersionId>/s.exec(entry)?.[1] ?? "";
      removeVersion(`/${bucket}/${name}`, id);
    }
    return xml(
      '<DeleteResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"/>',
    );
  }
  if (op === "ListObjectVersions") {
    const prefix = `/${bucket}/${url.searchParams.get("prefix") ?? ""}`;
    const entries = [...objects]
      .filter(([name]) => name.startsWith(prefix))
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .flatMap(([name, versions]) =>
        versions.map((version, i) => {
          const tag = version.marker ? "DeleteMarker" : "Version";
          return `<${tag}><Key>${escapeXml(name.slice(bucket.length + 2))}</Key><VersionId>${version.versionId}</VersionId><IsLatest>${i === 0}</IsLatest><LastModified>${version.modified}</LastModified>${version.marker ? "" : `<ETag>&quot;etag&quot;</ETag><Size>${version.body.length}</Size><StorageClass>STANDARD</StorageClass>`}</${tag}>`;
        }),
      );
    return xml(
      `<ListVersionsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>${bucket}</Name><Prefix>${escapeXml(url.searchParams.get("prefix") ?? "")}</Prefix><MaxKeys>1000</MaxKeys><IsTruncated>false</IsTruncated>${entries.join("")}</ListVersionsResult>`,
    );
  }
  if (op === "PostObject") {
    return s3PostForm(bucket, String(req.headers["content-type"]), body);
  }

  return s3Error(501, "NotImplemented", op);
}

function removeVersion(key: string, versionId: string): void {
  const left = (objects.get(key) ?? []).filter(
    (version) => version.versionId !== versionId,
  );
  if (left.length > 0) objects.set(key, left);
  else objects.delete(key);
}

function s3Error(status: number, code: string, message: string): Reply {
  return {
    status: status,
    headers: { "content-type": "application/xml" },
    body: `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${message}</Message></Error>`,
  };
}

function s3Operation(method: string, url: URL): string {
  if (method === "GET" && url.searchParams.has("versions")) {
    return "ListObjectVersions";
  }
  if (method === "POST") {
    return url.searchParams.has("delete") ? "DeleteObjects" : "PostObject";
  }

  return `${method[0]}${method.slice(1).toLowerCase()}Object`;
}

/** Accepts a browser upload form, checking its policy conditions and SHA-256 as S3 does. */
function s3PostForm(bucket: string, contentType: string, body: Buffer): Reply {
  const boundary = `--${/boundary="?([^";]+)/.exec(contentType)?.[1]}`;
  const fields: Record<string, string> = {};
  let file: Buffer | undefined;
  let offset = body.indexOf(boundary) + boundary.length + 2;
  while (offset < body.length) {
    const headerEnd = body.indexOf("\r\n\r\n", offset);
    if (headerEnd < 0) break;
    const header = body.subarray(offset, headerEnd).toString();
    const end = body.indexOf(`\r\n${boundary}`, headerEnd + 4);
    const value = body.subarray(headerEnd + 4, end);
    const name = /name="([^"]*)"/.exec(header)?.[1] ?? "";
    if (name === "file") file = value;
    else fields[name.toLowerCase()] = value.toString();
    offset = end + 2 + boundary.length + 2;
  }
  if (!file) return s3Error(400, "InvalidArgument", "No file");
  const policy = JSON.parse(
    Buffer.from(fields.policy ?? "", "base64").toString() || "{}",
  ) as { expiration?: string; conditions?: unknown[] };
  if (!policy.expiration || Date.parse(policy.expiration) < Date.now()) {
    return s3Error(403, "AccessDenied", "Policy expired");
  }
  for (const condition of policy.conditions ?? []) {
    const rule = Array.isArray(condition)
      ? condition
      : ["eq", ...Object.entries(condition as Record<string, string>)[0]];
    if (rule[0] === "content-length-range") {
      if (file.length < Number(rule[1])) {
        return s3Error(400, "EntityTooSmall", "Too small");
      }
      if (file.length > Number(rule[2])) {
        return s3Error(400, "EntityTooLarge", "Too large");
      }
      continue;
    }
    const name = String(rule[1]).replace(/^\$/, "").toLowerCase();
    const actual = name === "bucket" ? bucket : fields[name];
    if (rule[0] === "eq" && actual !== rule[2]) {
      return s3Error(403, "AccessDenied", `Policy condition failed: ${name}`);
    }
  }
  if (
    fields["x-amz-signature"] !==
    hmacHex(signingKey(fields["x-amz-credential"] ?? ""), fields.policy ?? "")
  ) {
    return s3Error(403, "SignatureDoesNotMatch", "Form signature");
  }
  const checksum = fields["x-amz-checksum-sha256"];
  if (
    checksum &&
    checksum !== createHash("sha256").update(file).digest("base64")
  ) {
    return s3Error(400, "BadDigest", "The SHA256 you specified did not match");
  }
  putObject(
    `/${bucket}/${fields.key}`,
    file,
    Object.fromEntries(
      Object.entries(fields).filter(
        ([name]) => name === "content-type" || name.startsWith("x-amz-meta-"),
      ),
    ),
    "ObjectCreated:Post",
  );

  return { status: 204 };
}

function s3vectors(op: string, input: Record<string, unknown>): Reply {
  let output: Record<string, unknown> = {};
  if (op === "PutVectors") {
    const batch = input.vectors as Vector[];
    if (batch.length < 1 || batch.length > 500) {
      return vectorsError("vectors must hold 1 to 500 entries");
    }
    for (const vector of batch) {
      if (vector.data.float32.length !== DIMENSION) {
        return vectorsError("Wrong dimension");
      }
      const {
        text: _text,
        chunkPreview: _preview,
        s3ChunkKey: _key,
        ...filterable
      } = vector.metadata;
      if (Buffer.byteLength(JSON.stringify(filterable)) > 2048) {
        return vectorsError(
          `Filterable metadata of ${vector.key} is over 2 KB`,
        );
      }
      vectors.set(vector.key, {
        key: vector.key,
        data: { float32: Array.from(new Float32Array(vector.data.float32)) },
        metadata: vector.metadata,
      });
    }
  } else if (op === "DeleteVectors") {
    for (const key of input.keys as string[]) vectors.delete(key);
  } else if (op === "GetVectors") {
    output = {
      vectors: (input.keys as string[]).flatMap((key) => {
        const vector = vectors.get(key);
        return vector
          ? [
              {
                key: key,
                ...(input.returnData ? { data: vector.data } : {}),
                ...(input.returnMetadata ? { metadata: vector.metadata } : {}),
              },
            ]
          : [];
      }),
    };
  } else {
    // S3 Vectors keeps 32 bits of every number, in the query as in the stored vectors.
    const query = Float32Array.from(
      (input.queryVector as { float32: number[] }).float32,
    );
    const norm = Math.hypot(...query);
    output = {
      distanceMetric: "cosine",
      vectors: [...vectors.values()]
        .filter((vector) =>
          matches(
            vector.metadata,
            (input.filter ?? {}) as Record<string, unknown>,
          ),
        )
        .map((vector) => {
          const { float32 } = vector.data;
          const dot = float32.reduce(
            (sum, value, i) => sum + value * query[i],
            0,
          );
          return {
            key: vector.key,
            distance: Math.fround(1 - dot / (norm * Math.hypot(...float32))),
            metadata: vector.metadata,
          };
        })
        .sort((a, b) => a.distance - b.distance || (a.key < b.key ? -1 : 1))
        .slice(0, input.topK as number),
    };
  }

  return {
    status: 200,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(output),
  };
}

/** Ends a batch: deletes finished messages and returns failed ones, or moves them to the DLQ
 * after three receives. */
function settle(
  queue: string,
  deleted: string[],
  returned: string[],
  dlq: string,
): void {
  const messages = queues.get(queue) ?? [];
  for (const message of messages) {
    if (!returned.includes(message.id)) continue;
    message.hidden = false;
    if (message.receives >= 3) {
      deleted.push(message.id);
      enqueue(dlq, message.body);
    }
  }
  queues.set(
    queue,
    messages.filter((message) => !deleted.includes(message.id)),
  );
}

function shoo(op: string, authorization: string): Reply {
  if (op === "check") {
    // A token minted with this claim stands for an account that disconnected the app.
    const claims = Buffer.from(authorization.split(".")[1] ?? "", "base64");
    return {
      status: claims.includes('"disconnected":true') ? 401 : 200,
      body: "{}",
    };
  }
  const jwk = createPublicKey(shooKey).export({ format: "jwk" });

  return {
    status: 200,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      keys: [{ ...jwk, kid: "bench", alg: "ES256", use: "sig" }],
    }),
  };
}

/** Checks an AWS Signature Version 4, in the header or a presigned link; "" when it is valid. */
function signatureProblem(req: IncomingMessage, url: URL, raw: Buffer): string {
  const presigned = url.searchParams.get("X-Amz-Signature");
  const header = String(req.headers.authorization ?? "");
  const credential =
    url.searchParams.get("X-Amz-Credential") ??
    /Credential=([^,\s]+)/.exec(header)?.[1] ??
    "";
  const signedHeaders =
    url.searchParams.get("X-Amz-SignedHeaders") ??
    /SignedHeaders=([^,\s]+)/.exec(header)?.[1] ??
    "";
  const signature = presigned ?? /Signature=([0-9a-f]+)/.exec(header)?.[1];
  if (!signature) return "Missing signature";
  const isS3 = credential.split("/")[3] === "s3";
  const token = presigned
    ? url.searchParams.get("X-Amz-Security-Token")
    : req.headers["x-amz-security-token"];
  if (token !== SESSION_TOKEN) return "Missing session token";
  const bodyHash = createHash("sha256").update(raw).digest("hex");
  const declared = String(req.headers["x-amz-content-sha256"] ?? "");
  if (/^[0-9a-f]{64}$/.test(declared) && declared !== bodyHash) {
    return "Body hash differs";
  }
  const time = String(
    url.searchParams.get("X-Amz-Date") ?? req.headers["x-amz-date"],
  );
  const encode = (text: string): string =>
    encodeURIComponent(text).replace(
      /[!'()*]/g,
      (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
    );
  const [rawPath, rawQuery = ""] = (req.url ?? "").split("?");
  const canonical = [
    req.method,
    // S3 signs the path as sent; the other services sign it encoded once more.
    isS3 ? rawPath : rawPath.split("/").map(encode).join("/"),
    rawQuery
      .split("&")
      .filter((part) => part && !part.startsWith("X-Amz-Signature="))
      .map((part) => {
        const [name, value = ""] = part.split("=");
        return `${encode(decodeURIComponent(name))}=${encode(decodeURIComponent(value))}`;
      })
      .sort()
      .join("&"),
    ...signedHeaders.split(";").map((name) => {
      const value =
        req.headers[name] ??
        req.headers[`:${name === "host" ? "authority" : name}`];
      return `${name}:${String(value).trim().replace(/ +/g, " ")}`;
    }),
    "",
    signedHeaders,
    presigned ? "UNSIGNED-PAYLOAD" : declared || bodyHash,
  ].join("\n");
  const expected = hmacHex(
    signingKey(credential),
    [
      "AWS4-HMAC-SHA256",
      time,
      credential.split("/").slice(1).join("/"),
      createHash("sha256").update(canonical).digest("hex"),
    ].join("\n"),
  );

  return expected === signature ? "" : "Signature differs";
}

function signingKey(credential: string): Buffer {
  return credential
    .split("/")
    .slice(1)
    .reduce(
      (key, part) => createHmac("sha256", key).update(part).digest(),
      Buffer.from(`AWS4${SECRET_KEY}`),
    );
}

function signShooToken(claims: Record<string, unknown>): string {
  const now = Math.floor(Date.now() / 1000);
  const head = [
    { alg: "ES256", typ: "JWT", kid: "bench" },
    {
      iss: "https://shoo.dev",
      aud: "origin:https://app.example.com",
      sub: "subject",
      pairwise_sub: "ps_bench",
      iat: now,
      exp: now + 3600,
      ...claims,
    },
  ]
    .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
    .join(".");
  const signature = sign("sha256", Buffer.from(head), {
    key: shooKey,
    dsaEncoding: "ieee-p1363",
  });

  return `${head}.${signature.toString("base64url")}`;
}

function sqs(op: string, input: Record<string, unknown>): Reply {
  const queue = String(input.QueueUrl).split("/").pop()!;
  const md5 = (text: string): string =>
    createHash("md5").update(text).digest("hex");
  let output: Record<string, unknown> = {};
  if (op === "SendMessage") {
    const body = String(input.MessageBody);
    output = { MessageId: enqueue(queue, body), MD5OfMessageBody: md5(body) };
  } else if (op === "SendMessageBatch") {
    const entries = input.Entries as Array<{ Id: string; MessageBody: string }>;
    const bytes = entries.reduce(
      (total, entry) => total + Buffer.byteLength(entry.MessageBody),
      0,
    );
    if (entries.length > 10 || bytes > 1024 * 1024) {
      return {
        status: 400,
        body: JSON.stringify({ message: "Batch too big" }),
      };
    }
    output = {
      Successful: entries.map((entry) => ({
        Id: entry.Id,
        MessageId: enqueue(queue, entry.MessageBody),
        MD5OfMessageBody: md5(entry.MessageBody),
      })),
    };
  } else if (op === "ReceiveMessage") {
    const messages = receive(queue, Number(input.MaxNumberOfMessages ?? 1));
    output =
      messages.length > 0
        ? {
            Messages: messages.map((message) => ({
              MessageId: message.id,
              ReceiptHandle: message.id,
              Body: message.body,
              MD5OfBody: md5(message.body),
            })),
          }
        : {};
  } else if (op === "DeleteMessage") {
    settle(queue, [String(input.ReceiptHandle)], [], "");
  }

  return {
    status: 200,
    headers: { "content-type": "application/x-amz-json-1.0" },
    body: JSON.stringify(output),
  };
}

function unescapeXml(value: string): string {
  return value
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

function vectorsError(message: string): Reply {
  return {
    status: 400,
    headers: {
      "content-type": "application/json",
      "x-amzn-errortype": "ValidationException",
    },
    body: JSON.stringify({ message: message }),
  };
}

function xml(body: string): Reply {
  return {
    status: 200,
    headers: { "content-type": "application/xml" },
    body: `<?xml version="1.0" encoding="UTF-8"?>${body}`,
  };
}
