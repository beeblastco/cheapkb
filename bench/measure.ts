import { writeFileSync } from "node:fs";
import {
  Cloud,
  control,
  dynamo,
  postFile,
  type Reply,
  startServices,
  stopServices,
  TABLES,
  type Trace,
} from "./cloud.ts";
import { docx, pdf, png, text } from "./corpus.ts";
import { type Cost, gbSeconds, price, PRICES, total } from "./cost.ts";
import { FUNCTIONS } from "./functions.ts";
import type { Version } from "./lambda.ts";

// Usage: node bench/measure.ts node|rust [--only a,b] [--skip-journeys] [--cold 3] [--warm 15]
//   [--memory pipeline=512,query=128] [--scale 1] [--out file.json]
const args = process.argv.slice(2);
const version = args[0] as Version;
const only = option("only")?.split(",");
const coldRuns = Number(option("cold") ?? 3);
const warmRuns = Number(option("warm") ?? 15);
const latencyScale = Number(option("scale") ?? 1);
const memory = Object.fromEntries(
  (option("memory") ?? "")
    .split(",")
    .filter(Boolean)
    .map((entry) => [entry.split("=")[0], Number(entry.split("=")[1])]),
);
const DOCX =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const SEED_DOCUMENTS = 40;
const USER = "ps_bench";

type Row = {
  name: string;
  memory: number;
  initMs: number;
  coldMs: number;
  warmMs: number;
  warmP95Ms: number;
  cpuMs: number;
  waitMs: number;
  peakMb: number;
  // USD per million warm calls: Lambda on x86 and Arm, then every AWS service together on x86.
  lambdaX86: number;
  lambdaArm: number;
  allAws: number;
  calls: string;
};

await startServices();
let failed = false;
try {
  const cloud = new Cloud(version, memory);
  const session = await seed(cloud);
  await control("/scale", { scale: latencyScale });
  const rows = await measureFunctions(cloud, session);
  const journeys = args.includes("--skip-journeys")
    ? []
    : await measureJourneys(cloud, session);
  report(rows, journeys);
  const out = option("out");
  if (out) {
    writeFileSync(
      out,
      JSON.stringify(
        { version: version, rows: rows, journeys: journeys },
        undefined,
        2,
      ),
    );
  }
  await cloud.stop();
} catch (error) {
  console.error(error);
  failed = true;
}
stopServices();
process.exit(failed ? 1 : 0);

/** One realistic request per function, against an account with 40 indexed documents. */
async function measureFunctions(
  cloud: Cloud,
  session: { token: string; mcpKey: string; shoo: string; ids: string[] },
): Promise<Row[]> {
  const { token, mcpKey, shoo, ids } = session;
  let turn = 0;
  const next = (): number => {
    turn += 1;
    return turn;
  };
  // Close to the most a request can carry: Lambda takes 6 MB and the MCP server 4 MB.
  const [image, mcpImage] = [4_000_000, 3_000_000].map(
    (bytes) => `data:image/png;base64,${png(bytes, 20).toString("base64")}`,
  );
  // Named after the function a case measures, plus what is special about the call.
  const cases: Record<string, () => Promise<unknown>> = {
    authorizer: async () => {
      cloud.clearVerdicts();
      await ok(cloud.request("GET", "/account", token));
    },
    "admin-list": () => ok(cloud.request("GET", "/documents?limit=50", token)),
    "admin-get": () =>
      ok(cloud.request("GET", `/documents/${ids[next() % ids.length]}`, token)),
    query: () =>
      ok(
        cloud.request("POST", "/query", token, {
          query: "how does the pipeline queue retry failed documents",
          topK: 10,
        }),
      ),
    upload: () =>
      ok(
        cloud.request("POST", "/upload", token, {
          filename: `measured-${next()}.txt`,
          mimeType: "text/plain",
          title: "Measured upload",
          tags: ["bench"],
        }),
      ),
    ingest: () =>
      ok(cloud.request("POST", "/ingest", token, { documentId: ids[0] })),
    "admin-update": () =>
      ok(
        cloud.request(
          "PATCH",
          `/documents/${ids[next() % ids.length]}`,
          token,
          { tags: ["bench", `t${next()}`] },
        ),
      ),
    "admin-reindex": async () => {
      const id = ids[next() % ids.length];
      await ok(cloud.request("POST", `/documents/${id}/reindex`, token));
      await setStatus(id, "EMBEDDED");
    },
    "admin-folders": () =>
      ok(
        cloud.request("POST", "/folders", token, { path: `folder-${next()}` }),
      ),
    "tags-list": () => ok(cloud.request("GET", "/tags", token)),
    "tags-create": () =>
      ok(cloud.request("POST", "/tags", token, { name: `tag-${next()}` })),
    "tags-update": () =>
      ok(
        cloud.request("PATCH", "/tags/seeded", token, {
          color: next() % 2 ? "blue" : "green",
        }),
      ),
    "tags-delete": async () => {
      const name = `gone-${next()}`;
      await ok(cloud.request("POST", "/tags", token, { name: name }));
      await ok(cloud.request("DELETE", `/tags/${name}`, token));
    },
    billing: () => ok(cloud.request("GET", "/account/usage", token)),
    "billing-account": () => ok(cloud.request("GET", "/account", token)),
    "mcp-key": () => ok(cloud.request("GET", "/account/mcp-keys", token)),
    session: () => ok(cloud.request("POST", "/session", shoo)),
    mcp: () =>
      ok(
        mcpCall(cloud, mcpKey, "search", {
          query: "how does the pipeline queue retry failed documents",
        }),
      ),
    "query image": () =>
      ok(cloud.request("POST", "/query", token, { image: image })),
    "mcp image": () =>
      ok(mcpCall(cloud, mcpKey, "search", { image: mcpImage })),
    sweeper: () => cloud.invoke("sweeper", {}),
    "cleanup-adapter": async () => {
      await control("/delete-file", { documentId: ids.pop() });
      await cloud.settle();
    },
    "admin-delete": async () => {
      const id = ids.pop()!;
      await ok(cloud.request("DELETE", `/documents/${id}`, token));
    },
  };

  const rows: Row[] = [];
  for (const [label, run] of Object.entries(cases)) {
    if (only && !only.includes(label)) continue;
    const [name] = label.split(" ");
    const deletes = label === "admin-delete" || label === "cleanup-adapter";
    const cold: Trace[] = [];
    // Warm one environment for every function the case also touches, such as the authorizer.
    await run();
    await tidy();
    for (let i = 0; i < coldRuns; i += 1) {
      await cloud.stopOne(name);
      await run();
      cold.push(lastTrace(cloud, name));
      await tidy();
    }
    const warm: Trace[] = [];
    // The first warm calls still compile code, so they are not counted.
    const settleRuns = deletes ? 0 : 5;
    const runs = deletes || name === "sweeper" ? 5 : warmRuns;
    for (let i = 0; i < settleRuns + runs; i += 1) {
      await run();
      if (i >= settleRuns) warm.push(lastTrace(cloud, name));
      await tidy();
    }
    const row = { ...summarize(name, cold, warm, cloud), name: label };
    rows.push(row);
    console.error(`${label}: init ${row.initMs} warm ${row.warmMs}`);
  }

  return rows;
}

/** Whole user actions, priced across every function and AWS call they cause. */
async function measureJourneys(
  cloud: Cloud,
  { token }: { token: string },
): Promise<
  Array<{
    name: string;
    byFunction: Record<string, { ms: number; count: number; peakMb: number }>;
    gbSeconds: number;
    x86: Cost;
    arm: Cost;
  }>
> {
  // The documents that need the most memory: --only heavy, with a trial size in --memory.
  if (only?.includes("heavy")) {
    const images = Array.from({ length: 10 }, (_, i) =>
      png(5 * 1024 * 1024, 10 + i),
    );
    const heavy: Array<[string, string, Buffer[]]> = [
      ["PDF, 2,000 pages", "application/pdf", [pdf(2000, 6, 4)]],
      ["PDF, 50 MB", "application/pdf", [pdf(100, 8, 12, 51_000_000)]],
      ["Word file, 9 MB of XML", DOCX, [docx(18_000, 7)]],
      ["Word file, 50 MB", DOCX, [docx(18_000, 9, 50_000_000)]],
      ["Text file, 50 MB", "text/plain", [text(6_000_000, 10)]],
      ["Ten 5 MB images at once", "image/png", images],
    ];
    const results = [];
    for (const [name, mimeType, batch] of heavy) {
      await cloud.stop();
      cloud.traces.length = 0;
      for (const [i, bytes] of batch.entries()) {
        await addFile(cloud, token, `${name} ${i}`, mimeType, bytes);
      }
      await cloud.settle();
      await clearLimits();
      results.push(summarizeJourney(`Add: ${name}`, cloud));
      console.error(name);
    }
    return results;
  }
  const files: Array<[string, string, Buffer]> = [
    ["Text note, 300 words", "text/plain", text(300, 1)],
    ["Word file, 200 paragraphs", DOCX, docx(200, 2)],
    ["PDF, 10 pages", "application/pdf", pdf(10, 3)],
    ["PDF, 100 pages", "application/pdf", pdf(100, 4)],
    ["Image, 1 MB", "image/png", png(1024 * 1024, 5)],
  ];
  const journeys = [];
  for (const [name, mimeType, bytes] of files) {
    if (only && !only.includes("journeys")) continue;
    // The first file warms the environments and the code; the second is measured.
    await addFile(cloud, token, `warm ${name}`, mimeType, bytes);
    await cloud.settle();
    await clearLimits();
    cloud.traces.length = 0;
    await addFile(cloud, token, name, mimeType, bytes);
    await cloud.settle();
    await clearLimits();
    journeys.push(summarizeJourney(`Add: ${name}`, cloud));
    console.error(name);
  }

  return journeys;
}

function summarizeJourney(name: string, cloud: Cloud) {
  const byFunction: Record<
    string,
    { ms: number; count: number; peakMb: number }
  > = {};
  for (const trace of cloud.traces) {
    const entry = (byFunction[trace.name] ??= {
      ms: 0,
      count: 0,
      peakMb: Math.round(cloud.sandbox(trace.name)?.peakMemoryMb() ?? 0),
    });
    entry.ms += Math.ceil(trace.initMs + trace.invocation.durationMs);
    entry.count += 1;
    if (trace.invocation.error) {
      throw new Error(`${name}: ${JSON.stringify(trace.invocation.error)}`);
    }
  }

  return {
    name: name,
    byFunction: byFunction,
    gbSeconds: cloud.traces.reduce(
      (sum, trace) => sum + gbSeconds(trace, memory[trace.name]),
      0,
    ),
    x86: price(cloud.traces, PRICES.lambdaX86GbSecond, memory),
    arm: price(cloud.traces, PRICES.lambdaArmGbSecond, memory),
  };
}

/** Median, 95th percentile and the split of a warm call between CPU and waiting on AWS. */
function summarize(
  name: string,
  cold: Trace[],
  warm: Trace[],
  cloud: Cloud,
): Row {
  const durations = warm.map((trace) => trace.invocation.durationMs);
  const middle = median(durations);
  const sample = warm.find((trace) => trace.invocation.durationMs === middle)!;
  const x86 = price([sample], PRICES.lambdaX86GbSecond, memory);
  const arm = price([sample], PRICES.lambdaArmGbSecond, memory);

  return {
    name: name,
    memory: memory[name] ?? FUNCTIONS[name].memory,
    initMs: round(median(cold.map((trace) => trace.initMs))),
    coldMs: round(
      median(cold.map((trace) => trace.initMs + trace.invocation.durationMs)),
    ),
    warmMs: round(middle),
    warmP95Ms: round(percentile(durations, 0.95)),
    cpuMs: round(median(warm.map((trace) => trace.invocation.cpuMs))),
    waitMs: round(median(warm.map(busyMs))),
    peakMb: Math.round(cloud.sandbox(name)?.peakMemoryMb() ?? 0),
    lambdaX86: round((x86.lambdaCompute + x86.lambdaRequests) * 1e6),
    lambdaArm: round((arm.lambdaCompute + arm.lambdaRequests) * 1e6),
    allAws: round((total(x86) + PRICES.apiRequest) * 1e6),
    calls: sample.calls.map((call) => call.op).join(" "),
  };
}

function report(
  rows: Row[],
  journeys: Awaited<ReturnType<typeof measureJourneys>>,
): void {
  console.log(
    "| Function | Memory | Init | Cold total | Warm median | Warm p95 | CPU | Waiting on AWS | Peak memory | Lambda per 1M (x86) | Lambda per 1M (Arm) | All AWS per 1M |\n| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  );
  for (const row of rows) {
    console.log(
      `| ${row.name} | ${row.memory} MB | ${row.initMs} | ${row.coldMs} | ${row.warmMs} | ${row.warmP95Ms} | ${row.cpuMs} | ${row.waitMs} | ${row.peakMb} MB | $${row.lambdaX86} | $${row.lambdaArm} | $${row.allAws} |`,
    );
  }
  if (journeys.length === 0) return;
  console.log(
    "\n| Action | Lambda ms by function | GB-s | Lambda compute | Lambda requests | DynamoDB | S3 | SQS | S3 Vectors | Bedrock | Total per 1,000 (x86) |\n| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  );
  for (const { name, byFunction, gbSeconds: used, x86 } of journeys) {
    const cells = [
      x86.lambdaCompute,
      x86.lambdaRequests,
      x86.dynamodb,
      x86.s3,
      x86.sqs,
      x86.vectors,
      x86.bedrock,
      total(x86),
    ].map((value) => `$${(value * 1000).toFixed(4)}`);
    console.log(
      `| ${name} | ${Object.entries(byFunction)
        .map(
          ([fn, entry]) =>
            `${fn} ${entry.ms}${entry.count > 1 ? ` (${entry.count}x)` : ""}, ${entry.peakMb} MB`,
        )
        .join("; ")} | ${used.toFixed(3)} | ${cells.join(" | ")} |`,
    );
  }
}

/** Signs in and indexes 40 documents, with no CPU limit or added latency to save time. */
async function seed(cloud: Cloud): Promise<{
  token: string;
  mcpKey: string;
  shoo: string;
  ids: string[];
}> {
  const seeder = new Cloud(version, {}, false);
  await seeder.reset();
  await control("/scale", { scale: 0 });
  const { token: shoo } = (await control("/shoo", {})) as { token: string };
  const { token } = JSON.parse(
    (await ok(seeder.request("POST", "/session", shoo))).body,
  ) as { token: string };
  const key = JSON.parse(
    (
      await ok(
        seeder.request("POST", "/account/mcp-keys", token, {
          name: "bench",
          permissions: ["read", "write", "delete"],
        }),
      )
    ).body,
  ) as { apiKey: string };
  await ok(seeder.request("POST", "/tags", token, { name: "seeded" }));
  const ids: string[] = [];
  for (let i = 0; i < SEED_DOCUMENTS; i += 1) {
    ids.push(
      await addFile(
        seeder,
        token,
        `seed ${i}`,
        "text/plain",
        text(1500, 100 + i),
      ),
    );
    if (i % 8 === 7) {
      await seeder.settle();
      await clearLimits();
    }
  }
  await seeder.settle();
  await clearLimits();
  await seeder.stop();
  cloud.traces.length = 0;

  return { token: token, mcpKey: key.apiKey, shoo: shoo, ids: ids };
}

async function addFile(
  cloud: Cloud,
  token: string,
  name: string,
  mimeType: string,
  bytes: Buffer,
): Promise<string> {
  const upload = JSON.parse(
    (
      await ok(
        cloud.request("POST", "/upload", token, {
          filename: name,
          mimeType: mimeType,
          title: name,
          tags: ["bench"],
        }),
      )
    ).body,
  );
  const status = await postFile(upload, bytes);
  if (status !== 204) throw new Error(`S3 refused ${name}: ${status}`);

  return upload.documentId;
}

/** Forgets recent requests and uploads, so a run is never refused for its own volume. */
async function clearLimits(): Promise<void> {
  const page = (await dynamo("Scan", { TableName: TABLES.rateLimits })) as {
    Items: Array<Record<string, unknown>>;
  };
  for (const { pk, sk } of page.Items) {
    await dynamo("DeleteItem", {
      TableName: TABLES.rateLimits,
      Key: { pk: pk, sk: sk },
    });
  }
  await dynamo("UpdateItem", {
    TableName: TABLES.accounts,
    Key: { pk: { S: `ACCOUNT#${USER}` }, sk: { S: "PROFILE" } },
    UpdateExpression: "REMOVE recentUploads",
  });
}

function mcpCall(
  cloud: Cloud,
  key: string,
  tool: string,
  input: Record<string, unknown>,
): Promise<Reply> {
  return cloud.request(
    "POST",
    "/mcp",
    key,
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: tool,
        arguments: input,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": {
            name: "bench",
            version: "1.0.0",
          },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    },
    {
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/call",
      "mcp-name": tool,
    },
  );
}

async function ok(reply: Promise<Reply>): Promise<Reply> {
  const { status, headers, body } = await reply;
  if (status >= 300) throw new Error(`HTTP ${status}: ${body}`);

  return { status: status, headers: headers, body: body };
}

async function setStatus(id: string, status: string): Promise<void> {
  await dynamo("UpdateItem", {
    TableName: TABLES.meta,
    Key: { pk: { S: `DOC#${id}` }, sk: { S: "META" } },
    UpdateExpression: "SET #s = :s",
    ExpressionAttributeNames: { "#s": "status" },
    ExpressionAttributeValues: { ":s": { S: status } },
  });
}

/** Drops side effects between runs: queued work, S3 events, limits and unfinished uploads. */
async function tidy(): Promise<void> {
  await control("/events");
  await control("/purge");
  await clearLimits();
  const uploaded = (await dynamo("Scan", {
    TableName: TABLES.meta,
    FilterExpression: "#s = :s",
    ExpressionAttributeNames: { "#s": "status" },
    ExpressionAttributeValues: { ":s": { S: "UPLOADED" } },
    ProjectionExpression: "pk, sk",
  })) as { Items: Array<Record<string, unknown>> };
  for (const key of uploaded.Items) {
    await dynamo("DeleteItem", { TableName: TABLES.meta, Key: key });
  }
}

/** Milliseconds of the call during which at least one AWS request was open. */
function busyMs(trace: Trace): number {
  let busy = 0;
  let until = 0;
  for (const { startMs, endMs } of [...trace.calls].sort(
    (a, b) => a.startMs - b.startMs,
  )) {
    busy += Math.max(0, endMs - Math.max(startMs, until));
    until = Math.max(until, endMs);
  }

  return busy;
}

function lastTrace(cloud: Cloud, name: string): Trace {
  const trace = cloud.traces.findLast((entry) => entry.name === name);
  if (!trace) throw new Error(`${name} was not invoked`);
  if (trace.invocation.error) {
    throw new Error(`${name}: ${JSON.stringify(trace.invocation.error)}`);
  }

  return trace;
}

function median(values: number[]): number {
  return percentile(values, 0.5);
}

function option(name: string): string | undefined {
  const index = args.indexOf(`--${name}`);

  return index < 0 ? undefined : args[index + 1];
}

function percentile(values: number[], share: number): number {
  const sorted = [...values].sort((a, b) => a - b);

  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))];
}

function round(value: number): number {
  return Number(value.toFixed(1));
}
