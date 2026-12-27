import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  GetQueueAttributesCommand,
  GetQueueUrlCommand,
  SQSClient,
} from "@aws-sdk/client-sqs";
import {
  BatchWriteCommand,
  DynamoDBDocumentClient,
} from "@aws-sdk/lib-dynamodb";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { crc32, deflateSync } from "node:zlib";
import { docx, pdf } from "./corpus.ts";

// Tests a deployed test stage over its public API, never production.
// Usage: node bench/stage.ts round LABEL | node bench/stage.ts watch LABEL -- COMMAND...
// Needs API_URL, NAME_PREFIX (cheapkb-STAGE), NAME_SUFFIX (ACCOUNT-REGION), STATE and AWS keys.
const [mode, label, , ...command] = process.argv.slice(2);
const apiUrl = process.env.API_URL!;
const prefix = process.env.NAME_PREFIX!;
const suffix = process.env.NAME_SUFFIX!;
const statePath = process.env.STATE!;
const DOCX =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const DAY_MS = 24 * 60 * 60 * 1000;
// A queue message in flight while its function is replaced comes back after 15 minutes.
const INDEX_WAIT_MS = 20 * 60 * 1000;
const PROBE_EVERY_MS = 500;
const SETTLE_MS = 30_000;

type Kept = { id: string; round: string; phrase: string };
type State = {
  owner: string;
  stranger: string;
  mcpKey: string;
  spare: string[];
  kept: Kept[];
};
type Reply = { status: number; json: any };

if (!/^cheapkb-[a-z]+$/.test(prefix) || prefix.includes("prod")) {
  throw new Error("NAME_PREFIX must name a test stage");
}
const dynamo = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const sqs = new SQSClient({});
const results: Array<{ name: string; error?: string }> = [];
const state = await loadState();
if (mode === "watch") await watch();
else await round();
writeFileSync(statePath, JSON.stringify(state));
const failures = results.filter((result) => result.error);
console.log(
  `${label}: ${results.length - failures.length} of ${results.length} checks passed`,
);
process.exit(failures.length > 0 ? 1 : 0);

async function addFile(
  name: string,
  mimeType: string,
  bytes: Buffer,
  folder = "",
): Promise<string> {
  const { json } = await ok(
    api("POST", "/upload", state.owner, {
      filename: name,
      mimeType: mimeType,
      title: name,
      tags: ["stage"],
      ...(folder ? { folder: folder } : {}),
    }),
  );
  const form = new FormData();
  for (const [field, value] of Object.entries(json.uploadFields)) {
    form.append(field, String(value));
  }
  form.append("file", new Blob([new Uint8Array(bytes)]));
  const response = await fetch(json.uploadUrl, { method: "POST", body: form });
  if (response.status !== 204) {
    throw new Error(`S3 refused ${name}: HTTP ${response.status}`);
  }

  return json.documentId;
}

async function api(
  method: string,
  path: string,
  token?: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<Reply> {
  const response = await fetch(`${apiUrl}${path}`, {
    method: method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(35_000),
  });
  const text = await response.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { text: text };
  }

  return { status: response.status, json: json };
}

async function check(name: string, run: () => Promise<void>): Promise<void> {
  const startedAt = Date.now();
  try {
    await run();
    results.push({ name: name });
    console.log(`ok    ${name} (${Date.now() - startedAt} ms)`);
  } catch (error) {
    results.push({ name: name, error: String(error) });
    console.log(`FAIL  ${name}: ${String(error).slice(0, 400)}`);
  }
}

/** Sessions are written straight to the stage's table, since a sign-in needs a person. */
async function createSessions(users: string[]): Promise<string[]> {
  const tokens = users.map(
    (user) =>
      `cks_${Buffer.from(user).toString("base64url")}.${randomBytes(32).toString("base64url")}`,
  );
  const expiresAt = Date.now() + DAY_MS;
  for (let i = 0; i < tokens.length; i += 25) {
    await dynamo.send(
      new BatchWriteCommand({
        RequestItems: {
          [`${prefix}-accounts-${suffix}`]: tokens
            .slice(i, i + 25)
            .map((token, at) => ({
              PutRequest: {
                Item: {
                  pk: `ACCOUNT#${users[i + at]}`,
                  sk: `SESSION#${createHash("sha256").update(token).digest("hex")}`,
                  expiresAt: expiresAt,
                  ttl: Math.ceil(expiresAt / 1000),
                },
              },
            })),
        },
      }),
    );
  }

  return tokens;
}

async function deadLetters(): Promise<number> {
  let count = 0;
  for (const name of ["pipeline-dlq", "adapter-dlq"]) {
    const { QueueUrl } = await sqs.send(
      new GetQueueUrlCommand({ QueueName: `${prefix}-${name}-${suffix}` }),
    );
    const { Attributes } = await sqs.send(
      new GetQueueAttributesCommand({
        QueueUrl: QueueUrl,
        AttributeNames: ["ApproximateNumberOfMessages"],
      }),
    );
    count += Number(Attributes?.ApproximateNumberOfMessages);
  }

  return count;
}

async function loadState(): Promise<State> {
  if (existsSync(statePath)) return JSON.parse(readFileSync(statePath, "utf8"));
  const run = randomBytes(4).toString("hex");
  const [owner, stranger, ...spare] = await createSessions([
    `stage_${run}_owner`,
    `stage_${run}_stranger`,
    ...Array.from({ length: 300 }, (_, i) => `stage_${run}_spare${i}`),
  ]);
  const { json } = await ok(
    api("POST", "/account/mcp-keys", owner, {
      name: "stage",
      permissions: ["read", "write", "delete"],
    }),
  );

  return {
    owner: owner,
    stranger: stranger,
    mcpKey: json.apiKey,
    spare: spare,
    kept: [],
  };
}

async function mcp(tool: string, input: object): Promise<string> {
  const { json } = await ok(
    api(
      "POST",
      "/mcp",
      state.mcpKey,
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
              name: "stage",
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
    ),
  );
  const text = JSON.stringify(json);
  if (json.error || json.result?.isError) throw new Error(text);

  return text;
}

async function ok(reply: Promise<Reply>): Promise<Reply> {
  const { status, json } = await reply;
  if (status >= 300) throw new Error(`HTTP ${status} ${JSON.stringify(json)}`);

  return { status: status, json: json };
}

/** Every user action once, plus the documents that earlier rounds, on either backend, stored. */
async function round(): Promise<void> {
  const phrase = `The harbour master of ${label} keeps ${randomBytes(3).toString("hex")} brass lanterns`;
  const files: Array<[string, string, Buffer]> = [
    [`${label}.txt`, "text/plain", Buffer.from(`${phrase}. `.repeat(20))],
    [`${label}.docx`, DOCX, docx(60, 1)],
    [`${label}.pdf`, "application/pdf", pdf(10, 2)],
    [`${label}.png`, "image/png", picture()],
  ];
  const ids: string[] = [];
  for (const { id, round: from, phrase: old } of state.kept) {
    await check(
      `file stored in "${from}" still opens and is found`,
      async () => {
        const { json } = await ok(
          api("GET", `/documents/${id}?text=formatted`, state.owner),
        );
        expect(JSON.stringify(json).includes(old), "its text is missing");
        await expectFound(old, id);
      },
    );
  }
  for (const [name, mimeType, bytes] of files) {
    await check(`upload and index ${name}`, async () => {
      const id = await addFile(name, mimeType, bytes);
      await untilIndexed(id);
      ids.push(id);
    });
  }
  const [note, word] = ids;
  await check("search finds the note first", () => expectFound(phrase, note));
  await check("another customer sees nothing", async () => {
    const list = await ok(api("GET", "/documents", state.stranger));
    expect(!JSON.stringify(list.json).includes(note), "the list shows it");
    const found = await ok(
      api("POST", "/query", state.stranger, { query: phrase }),
    );
    expect(found.json.results.length === 0, "the search shows it");
    const opened = await api("GET", `/documents/${note}`, state.stranger);
    expect(opened.status === 404, `opening it gave HTTP ${opened.status}`);
  });
  await check("a bad token is refused", async () => {
    const { status } = await api("GET", "/documents", "cks_bad.bad");
    expect(status === 403, `HTTP ${status}`);
  });
  await check("open the stored file by its link", async () => {
    const { json } = await ok(
      api("GET", `/documents/${note}?file=1`, state.owner),
    );
    const [link] = JSON.stringify(json).match(
      /https:[^"]*X-Amz-Signature[^"]*/,
    ) ?? [""];
    const response = await fetch(link);
    expect((await response.text()).includes(phrase), `HTTP ${response.status}`);
  });
  await check("edit tags, then search by tag", async () => {
    await ok(
      api("PATCH", `/documents/${note}`, state.owner, { tags: ["edited"] }),
    );
    const { json } = await ok(
      api("POST", "/query", state.owner, {
        query: phrase,
        filters: { tags: { $in: ["edited"] }, documentId: note },
      }),
    );
    expect(json.results[0]?.documentId === note, "not found by its new tag");
  });
  await check("move to a folder", async () => {
    await ok(
      api("PATCH", "/folders", state.owner, {
        documentIds: [note],
        to: `rounds/${label}`,
      }),
    );
    await until(async () => {
      const { json } = await ok(
        api("GET", `/documents?folder=rounds/${label}`, state.owner),
      );
      return JSON.stringify(json).includes(note);
    }, "it never arrived");
  });
  await check("reindex the Word file", async () => {
    await ok(api("POST", `/documents/${word}/reindex`, state.owner));
    await untilIndexed(word);
  });
  await check("tags, account, usage and keys answer", async () => {
    for (const path of ["/tags", "/account", "/account/usage", "/folders"]) {
      await ok(api("GET", path, state.owner));
    }
    await ok(api("GET", "/account/mcp-keys", state.owner));
  });
  await check("MCP adds, finds and deletes a file", async () => {
    const line = `The ${label} agent counted ${randomBytes(3).toString("hex")} copper kettles`;
    const added = await mcp("add_document", {
      filename: `${label}-agent.txt`,
      mimeType: "text/plain",
      content: line,
    });
    const id = /doc_[A-Za-z0-9_-]+/.exec(added)?.[0] ?? "";
    await untilIndexed(id);
    expect((await mcp("search", { query: line })).includes(id), "not found");
    await mcp("delete_document", { documentId: id });
    const { status } = await api("GET", `/documents/${id}`, state.owner);
    expect(status === 404, `after the delete, HTTP ${status}`);
  });
  await check("delete a file", async () => {
    await ok(api("DELETE", `/documents/${word}`, state.owner));
    const { status } = await api("GET", `/documents/${word}`, state.owner);
    expect(status === 404, `after the delete, HTTP ${status}`);
    const { json } = await ok(
      api("POST", "/query", state.owner, {
        query: "report",
        filters: { documentId: word },
      }),
    );
    expect(json.results.length === 0, "search still returns it");
  });
  await check("no message was given up on", async () => {
    const count = await deadLetters();
    expect(count === 0, `${count} dead-lettered messages`);
  });
  if (note) state.kept.push({ id: note, round: label, phrase: phrase });
}

/** Runs a deploy while calling the API, and counts every request it breaks. */
async function watch(): Promise<void> {
  const seen: Record<string, { sent: number; failed: string[] }> = {};
  const uploads: string[] = [];
  let isDeploying = true;
  const probe = async (name: string, run: () => Promise<unknown>) => {
    const entry = (seen[name] ??= { sent: 0, failed: [] });
    entry.sent += 1;
    try {
      await run();
    } catch (error) {
      entry.failed.push(
        `${new Date().toISOString().slice(11, 19)} ${String(error).slice(0, 160)}`,
      );
    }
  };
  const deploy = spawn(command[0], command.slice(1), { stdio: "inherit" });
  const deployed = new Promise<number | null>((resolve) => {
    deploy.on("exit", resolve);
  }).then(async (code) => {
    await sleep(SETTLE_MS);
    isDeploying = false;

    return code;
  });
  const running: Array<Promise<void>> = [];
  for (let turn = 0; isDeploying; turn += 1) {
    running.push(
      probe("list", () => ok(api("GET", "/documents", state.owner))),
      probe("mcp list", () => mcp("list_documents", {})),
    );
    // Every token is new to API Gateway, so its verdict cache cannot hide the authorizer.
    const fresh = turn % 10 === 0 ? state.spare.pop() : undefined;
    if (fresh) {
      running.push(
        probe("sign-in check", () => ok(api("GET", "/documents", fresh))),
      );
    }
    if (turn % 60 === 5) {
      running.push(
        probe("search", () =>
          ok(api("POST", "/query", state.owner, { query: "brass lanterns" })),
        ),
        probe("upload", async () => {
          uploads.push(
            await addFile(
              `${label}-${turn}.txt`,
              "text/plain",
              Buffer.from(`Uploaded during ${label}, turn ${turn}.`),
            ),
          );
        }),
      );
    }
    await sleep(PROBE_EVERY_MS);
  }
  await Promise.all(running);
  for (const [name, { sent, failed }] of Object.entries(seen)) {
    console.log(`${name}: ${failed.length} of ${sent} requests failed`);
    for (const line of failed.slice(0, 10)) console.log(`      ${line}`);
  }
  await check("the deploy succeeded", async () => {
    const code = await deployed;
    expect(code === 0, `it ended with code ${code}`);
  });
  await check(`all ${uploads.length} uploads made during it are indexed`, () =>
    Promise.all(uploads.map(untilIndexed)).then(() => undefined),
  );
}

async function expectFound(phrase: string, id: string): Promise<void> {
  const { json } = await ok(
    api("POST", "/query", state.owner, { query: phrase, topK: 5 }),
  );
  const first = json.results[0]?.documentId;
  expect(first === id, `the first result is ${first}`);
}

async function until(
  isDone: () => Promise<boolean>,
  problem: string,
): Promise<void> {
  const deadline = Date.now() + INDEX_WAIT_MS;
  while (!(await isDone())) {
    if (Date.now() > deadline) throw new Error(problem);
    await sleep(2000);
  }
}

async function untilIndexed(id: string): Promise<void> {
  await until(async () => {
    const { json } = await ok(
      api("POST", "/ingest", state.owner, { documentId: id }),
    );
    if (json.status === "FAILED") throw new Error(JSON.stringify(json));

    return json.status === "EMBEDDED";
  }, `${id} was not indexed within 20 minutes`);
}

function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(body));

  return Buffer.concat([length, body, checksum]);
}

function expect(isTrue: boolean, problem: string): void {
  if (!isTrue) throw new Error(problem);
}

/** A real 128 by 128 image, because the embedding model rejects a file it cannot decode. */
function picture(): Buffer {
  const size = 128;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const pixels = Buffer.alloc(size * (size * 3 + 1));
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      pixels.set([x * 2, y * 2, 120], y * (size * 3 + 1) + 1 + x * 3);
    }
  }

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(pixels)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
