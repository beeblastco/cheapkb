import { createHash } from "node:crypto";
import {
  type Cloud,
  control,
  dynamo,
  postFile,
  type Reply,
  tableRows,
  TABLES,
} from "./cloud.ts";
import { docx, pdf, png, text } from "./corpus.ts";
import type { Step } from "./normalize.ts";

const DOCX =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const USERS = ["ps_bench", "ps_other"];
const MCP_VERSION = "2026-07-28";
// Bodies every JSON route must refuse the same way, down to the parser's message.
const INVALID_JSON = [
  "{",
  "null",
  "[]",
  '"text"',
  "12",
  "{'a': 1}",
  '{"a": 1,}',
  '{"name": "x" "y"}',
  "\u{1F600}",
];

export class Flow {
  token = "";
  shoo = "";
  readonly cloud: Cloud;
  private readonly name: string;
  private readonly steps: Step[];

  constructor(name: string, cloud: Cloud, steps: Step[]) {
    this.name = name;
    this.cloud = cloud;
    this.steps = steps;
  }

  async signIn(): Promise<void> {
    this.shoo = await shooToken();
    const reply = await this.cloud.request("POST", "/session", this.shoo);
    this.save("sign in", reply);
    this.token = JSON.parse(reply.body).token;
  }

  /** Sends one API request and records the whole answer. */
  async api(
    label: string,
    method: string,
    path: string,
    body?: unknown,
    token: string | undefined = this.token,
  ): Promise<Reply> {
    const reply = await this.cloud.request(method, path, token, body);
    this.save(label, reply);

    return reply;
  }

  /** Calls one MCP method with a key and records the answer. */
  async mcp(
    label: string,
    key: string,
    method: string,
    params: Record<string, unknown>,
    headers: Record<string, string> = {},
  ): Promise<Reply> {
    const reply = await this.cloud.request(
      "POST",
      "/mcp",
      key,
      {
        jsonrpc: "2.0",
        id: 1,
        method: method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": MCP_VERSION,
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
        "mcp-protocol-version": MCP_VERSION,
        "mcp-method": method,
        ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
        ...headers,
      },
    );
    this.save(label, reply);

    return reply;
  }

  tool(
    label: string,
    key: string,
    name: string,
    input: Record<string, unknown>,
  ): Promise<Reply> {
    return this.mcp(label, key, "tools/call", { name: name, arguments: input });
  }

  /** Creates a key and returns its secret. */
  async key(body: Record<string, unknown>): Promise<string> {
    const reply = await this.api(
      `key ${JSON.stringify(body)}`,
      "POST",
      "/account/mcp-keys",
      body,
    );

    return JSON.parse(reply.body).apiKey;
  }

  /** Uploads a file through its form and returns the document id. */
  async add(
    fields: Record<string, unknown>,
    bytes: Buffer,
    token: string = this.token,
  ): Promise<string> {
    const reply = await this.api(
      `upload ${String(fields.filename)}`,
      "POST",
      "/upload",
      fields,
      token,
    );
    if (reply.status !== 200) return "";
    const upload = JSON.parse(reply.body);
    this.save(`post ${String(fields.filename)}`, await postFile(upload, bytes));

    return upload.documentId;
  }

  async settle(): Promise<void> {
    await this.cloud.settle();
    await this.refill();
  }

  /** Empties the rate limits and recent uploads, which would refuse a long flow. */
  async refill(): Promise<void> {
    const page = (await dynamo("Scan", { TableName: TABLES.rateLimits })) as {
      Items: Array<Record<string, unknown>>;
    };
    for (const { pk, sk } of page.Items) {
      await dynamo("DeleteItem", {
        TableName: TABLES.rateLimits,
        Key: { pk: pk, sk: sk },
      });
    }
    for (const user of USERS) {
      const key = { pk: { S: `ACCOUNT#${user}` }, sk: { S: "PROFILE" } };
      const { Item } = await dynamo("GetItem", {
        TableName: TABLES.accounts,
        Key: key,
      });
      if (!Item) continue;
      await dynamo("UpdateItem", {
        TableName: TABLES.accounts,
        Key: key,
        UpdateExpression: "REMOVE recentUploads",
      });
    }
  }

  /** Records all stored data: rows, objects, vectors and waiting messages. */
  async state(label: string): Promise<void> {
    this.save(label, {
      tables: await tableRows(),
      ...((await control("/state")) as object),
    });
  }

  save(label: string, value: unknown): void {
    this.steps.push({ name: `${this.name}: ${label}`, value: value });
  }
}

/** The flows, each on an empty deployment with one signed-in user. */
export function allFlows(): Record<string, (flow: Flow) => Promise<void>> {
  return {
    auth: authFlow,
    "upload validation": uploadValidationFlow,
    "document types": documentTypesFlow,
    "text edge cases": textEdgeCasesFlow,
    "read documents": readDocumentsFlow,
    search: searchFlow,
    tags: tagsFlow,
    folders: foldersFlow,
    "edit documents": editDocumentsFlow,
    "replace and delete": replaceAndDeleteFlow,
    "mcp tools": mcpToolsFlow,
    "mcp permissions": mcpPermissionsFlow,
    "two customers": twoCustomersFlow,
    limits: limitsFlow,
    failures: failuresFlow,
    "removed in S3": removedInS3Flow,
    reset: resetFlow,
  };
}

async function authFlow(flow: Flow): Promise<void> {
  const hour = Math.floor(Date.now() / 1000) - 3600;
  const tokens: Record<string, string> = {
    garbage: "garbage",
    "empty jwt": "a.b.c",
    "tampered jwt": `${flow.shoo.slice(0, -4)}AAAA`,
    "expired jwt": await shooToken({ exp: hour }),
    "future jwt": await shooToken({ nbf: hour + 7200 }),
    "wrong audience": await shooToken({ aud: "origin:https://evil.example" }),
    "localhost audience": await shooToken({
      aud: "origin:http://localhost:5173",
    }),
    "wrong issuer": await shooToken({ iss: "https://evil.example" }),
    "audience list": await shooToken({
      aud: ["origin:https://app.example.com", "other"],
    }),
    "no pairwise sub": await shooToken({ pairwise_sub: 7 }),
    "malformed session": "cks_abc",
    "unknown session": `cks_${Buffer.from("ps_bench").toString("base64url")}.${"A".repeat(43)}`,
    shoo: flow.shoo,
    session: flow.token,
  };
  for (const [label, token] of Object.entries(tokens)) {
    await flow.api(label, "GET", "/account", undefined, token);
  }
  await flow.api("session from a session", "POST", "/session");
  await flow.api(
    "shoo disconnected",
    "POST",
    "/session",
    undefined,
    await shooToken({ disconnected: true }),
  );
  const second = JSON.parse(
    (await flow.api("second session", "POST", "/session", undefined, flow.shoo))
      .body,
  ).token;
  await flow.api("end session", "DELETE", "/session", undefined, second);
  flow.cloud.clearVerdicts();
  await flow.api("ended session", "GET", "/account", undefined, second);
  await flow.api("other session still works", "GET", "/account");
  await flow.api("end all sessions", "DELETE", "/sessions");
  flow.cloud.clearVerdicts();
  await flow.api("all sessions ended", "GET", "/account");
  await flow.api("usage", "GET", "/account/usage", undefined, flow.shoo);
}

async function uploadValidationFlow(flow: Flow): Promise<void> {
  const valid = { filename: "a.txt", mimeType: "text/plain" };
  const bodies: unknown[] = [
    ...INVALID_JSON,
    {},
    { ...valid, filename: "   " },
    { ...valid, filename: 7 },
    { ...valid, filename: "x".repeat(256) },
    { ...valid, filename: "\u0958".repeat(200) },
    { ...valid, mimeType: "application/zip" },
    { ...valid, mimeType: undefined },
    { ...valid, title: 5 },
    { ...valid, title: null },
    { ...valid, title: "t".repeat(201) },
    { ...valid, title: "\u{1F600}".repeat(101) },
    { ...valid, tags: "tag" },
    { ...valid, tags: ["x".repeat(101)] },
    { ...valid, tags: Array.from({ length: 21 }, (_, i) => `t${i}`) },
    { ...valid, authors: [1] },
    { ...valid, authors: Array(20).fill("\u00e9".repeat(100)) },
    { ...valid, year: 999 },
    { ...valid, year: 2024.5 },
    { ...valid, year: "2024" },
    { ...valid, folder: "/a" },
    { ...valid, folder: "a//b" },
    { ...valid, folder: "a/../b" },
    { ...valid, folder: "a/\u0007" },
    { ...valid, folder: "x".repeat(101) },
    { ...valid, folder: "\u4e2d".repeat(90) + "/" + "\u4e2d".repeat(90) },
    { ...valid, folder: 3 },
    { ...valid, contentSha256: "ABC" },
  ];
  for (const [i, body] of bodies.entries()) {
    await flow.api(`invalid ${i}`, "POST", "/upload", body);
    if (i % 10 === 9) await flow.refill();
  }
  await flow.api("no body", "POST", "/upload");
  await flow.refill();
  const accepted = [
    { ...valid, filename: "  caf\u00e9 \u4e2d\u6587 (1)/..\\x?.txt " },
    { ...valid, filename: "cafe\u0301.txt", title: "\u{1F600} title" },
    { ...valid, filename: "../../etc/passwd" },
    {
      ...valid,
      filename: "full.md",
      mimeType: "text/markdown",
      title: "Full",
      tags: [" A ", "a", "", "\u00c9", "\u00e9", "\u0130", "i\u0307"],
      authors: ["Ada", ""],
      year: 1999,
      folder: "deep/e\u0301/",
      contentSha256: sha256(Buffer.from("full")),
    },
    { ...valid, filename: "img.png", mimeType: "image/png" },
  ];
  for (const body of accepted) {
    await flow.api(`accepted ${body.filename}`, "POST", "/upload", body);
  }
  await flow.api("same name while pending", "POST", "/upload", accepted[0]);
}

async function documentTypesFlow(flow: Flow): Promise<void> {
  const documents: Array<[string, string, Buffer]> = [
    ["note.txt", "text/plain", text(300, 1)],
    ["long.md", "text/markdown", text(4000, 2)],
    ["report.pdf", "application/pdf", pdf(12, 3)],
    ["memo.docx", DOCX, docx(60, 4)],
    ["photo.png", "image/png", png(50_000, 5)],
    ["broken.pdf", "application/pdf", Buffer.from("not a pdf")],
    ["broken.docx", DOCX, Buffer.from("not a zip")],
    ["fake.jpg", "image/jpeg", png(1000, 6)],
  ];
  for (const [filename, mimeType, bytes] of documents) {
    const id = await flow.add(
      {
        filename: filename,
        mimeType: mimeType,
        title: filename,
        tags: ["one", "two"],
        year: 2020,
      },
      bytes,
    );
    await flow.settle();
    await flow.api(`ingest ${filename}`, "POST", "/ingest", { documentId: id });
    await flow.api(`get ${filename}`, "GET", `/documents/${id}`);
    await flow.api(
      `text ${filename}`,
      "GET",
      `/documents/${id}?text=formatted&limit=5000`,
    );
    await flow.api(
      `raw ${filename}`,
      "GET",
      `/documents/${id}?text=raw&offset=100&limit=300`,
    );
    const file = await flow.api(
      `file ${filename}`,
      "GET",
      `/documents/${id}?file=1`,
    );
    // The signed links must work, not only look right.
    for (const link of new Set(
      file.body.match(/https:\/\/127[^"]*X-Amz-Signature[^"]*/g),
    )) {
      const response = await fetch(link);
      flow.save(`open ${filename}`, {
        status: response.status,
        type: response.headers.get("content-type"),
        disposition: response.headers.get("content-disposition"),
        sha256: sha256(Buffer.from(await response.arrayBuffer())),
      });
    }
  }
  for (const [filename, mimeType, head] of [
    ["a.gif", "image/gif", "GIF89a"],
    ["a.webp", "image/webp", "RIFF1234WEBPVP8 "],
    ["a.jpg", "image/jpeg", "\u00ff\u00d8\u00ff\u00e0"],
  ]) {
    await flow.add(
      { filename: filename, mimeType: mimeType },
      Buffer.concat([Buffer.from(head, "latin1"), Buffer.alloc(100, 7)]),
    );
  }
  await flow.settle();
  await flow.api("list", "GET", "/documents");
  await flow.api("usage", "GET", "/account/usage");
}

/** Text whose tokens, UTF-16 lengths or decoding differ easily between languages. */
async function textEdgeCasesFlow(flow: Flow): Promise<void> {
  const samples: Record<string, Buffer> = {
    "cjk.txt": Buffer.from(
      "\u6f22\u5b57\u4eee\u540d\u4ea4\u3058\u308a\u6587\u3002".repeat(400),
    ),
    "emoji.txt": Buffer.from(
      "\u{1F468}\u200d\u{1F469}\u200d\u{1F467} \u{1F1F3}\u{1F1F1} ok ".repeat(
        300,
      ),
    ),
    "rtl.txt": Buffer.from(
      "\u0645\u0631\u062d\u0628\u0627 \u05e9\u05dc\u05d5\u05dd ".repeat(500),
    ),
    "bom.txt": Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from("starts with a byte order mark"),
    ]),
    "invalid-utf8.txt": Buffer.from([
      0x61, 0xff, 0xfe, 0x62, 0xe2, 0x82, 0x63, 0xf0, 0x9f, 0x98, 0x20, 0x64,
      0xed, 0xa0, 0x80, 0x65,
    ]),
    "special-tokens.txt": Buffer.from(
      "before <|endoftext|> middle <|fim_prefix|> <|im_start|>user after ".repeat(
        80,
      ),
    ),
    "whitespace.txt": Buffer.from("  \n\t \r\n \u00a0\u3000\ufeff "),
    "trim.txt": Buffer.from(
      "\u00a0\ufeff \u2003padded\u0085 text\u2028\u200b\u00a0",
    ),
    "newlines.txt": Buffer.from(
      "line one\r\nline two\n\n\n\n\nline three\r".repeat(200),
    ),
    "code.md": Buffer.from(
      "# Title\n\n```js\nconst a = {b: [1, 2, 3]};\n```\n\n| a | b |\n|---|---|\n| 1 | \\| |\n".repeat(
        60,
      ),
    ),
    "numbers.txt": Buffer.from(
      Array.from({ length: 3000 }, (_, i) => i * 7919).join(" "),
    ),
    "one-word.txt": Buffer.from("a".repeat(9000)),
    "control.txt": Buffer.from(
      'a\u0000b\u0001c\u001fd\u007fe\u009ff "quoted" \\ back',
    ),
    "exact-700.txt": Buffer.from(" the".repeat(700)),
    "exact-701.txt": Buffer.from(" the".repeat(701)),
    "exact-1300.txt": Buffer.from(" the".repeat(1300)),
  };
  for (const [filename, bytes] of Object.entries(samples)) {
    const id = await flow.add(
      { filename: filename, mimeType: "text/plain" },
      bytes,
    );
    await flow.settle();
    await flow.api(`get ${filename}`, "GET", `/documents/${id}`);
    await flow.api(
      `text ${filename}`,
      "GET",
      `/documents/${id}?text=raw&offset=1&limit=50`,
    );
  }
  await flow.add(
    { filename: "too-long.txt", mimeType: "text/plain" },
    Buffer.from("word ".repeat(620_000)),
  );
  await flow.settle();
  await flow.api("list", "GET", "/documents");
}

async function readDocumentsFlow(flow: Flow): Promise<void> {
  const ids: string[] = [];
  for (let i = 0; i < 7; i += 1) {
    ids.push(
      await flow.add(
        {
          filename: `f${i}.txt`,
          mimeType: "text/plain",
          folder: ["", "a", "a/b", "c"][i % 4],
        },
        text(50, 20 + i),
      ),
    );
    await flow.settle();
  }
  let cursor: string | undefined;
  for (let page = 0; page < 4; page += 1) {
    const reply = await flow.api(
      `page ${page}`,
      "GET",
      `/documents?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
    );
    ({ cursor } = JSON.parse(reply.body));
    if (!cursor) break;
  }
  for (const query of [
    "",
    "?folder=a",
    "?folder=a/b/",
    "?folder=missing",
    "?folder=/bad",
    "?folder=a&limit=1",
    "?limit=0",
    "?limit=1001",
    "?limit=1.5",
    "?limit=abc",
    "?limit=%2B2",
    "?limit=1e1",
    "?limit=",
    "?cursor=garbage&limit=2",
    "?since=2000-01-01T00:00:00.000Z",
    "?since=2999-01-01T00:00:00Z",
    "?since=yesterday",
    "?since=2020",
  ]) {
    await flow.api(`list ${query}`, "GET", `/documents${query}`);
  }
  await flow.api("folders", "GET", "/folders");
  await flow.api("folders under a", "GET", "/folders?folder=a");
  await flow.api("folders bad", "GET", "/folders?folder=..");
  for (const query of [
    "?file=1",
    "?file=0",
    "?text=raw",
    "?text=other",
    "?text=raw&offset=-1",
    "?text=raw&offset=5&limit=7",
    "?text=raw&offset=99999",
    "?text=raw&limit=0",
    "?text=raw&limit=1000001",
    "?text=formatted&offset=abc",
  ]) {
    await flow.api(`get ${query}`, "GET", `/documents/${ids[1]}${query}`);
  }
  await flow.api("get missing", "GET", "/documents/doc_missing");
  await flow.api("ingest missing", "POST", "/ingest", { documentId: "nope" });
  await flow.api("ingest empty", "POST", "/ingest", {});
  for (const [i, body] of INVALID_JSON.entries()) {
    await flow.api(`ingest invalid ${i}`, "POST", "/ingest", body);
  }
}

async function searchFlow(flow: Flow): Promise<void> {
  const image = png(3000, 9);
  await flow.add(
    {
      filename: "queue.md",
      mimeType: "text/markdown",
      title: "Queue notes",
      tags: ["ops", "aws"],
      authors: ["Ada"],
      year: 2021,
      folder: "work/ops",
    },
    text(2500, 30),
  );
  await flow.add(
    {
      filename: "plain.txt",
      mimeType: "text/plain",
      tags: ["home"],
      year: 2015,
    },
    text(500, 31),
  );
  await flow.add(
    {
      filename: "pic.png",
      mimeType: "image/png",
      title: "Diagram",
      folder: "work",
    },
    image,
  );
  await flow.settle();
  const query = "how does the pipeline queue retry failed documents";
  const dataUri = `data:image/png;base64,${image.toString("base64")}`;
  const bodies: unknown[] = [
    { query: query },
    { query: query, topK: 1 },
    { query: query, topK: 100 },
    { query: ` ${query} \n` },
    { query: "\u6f22\u5b57 \u{1F600} caf\u00e9" },
    { image: dataUri },
    { image: dataUri, query: "diagram", topK: 2 },
    ...[
      { year: 2021 },
      { year: { $gte: 2016, $lte: 2030 } },
      { tags: "ops" },
      { tags: { $in: ["home", "aws"] } },
      { authors: "Ada", title: "Queue notes" },
      { folder: { $startsWith: "work/" } },
      { folder: "work/ops/" },
      { modality: "image" },
      { mimeType: { $eq: "text/plain" } },
      { userId: "ps_other" },
      { userId: "ps_other", year: 2015 },
      { secret: 1 },
      { year: { $gt: 1 } },
      { year: { $gte: "2016" } },
      { year: {} },
      { tags: ["ops"] },
      { tags: { $in: [] } },
      { tags: { $in: Array.from({ length: 99 }, (_, i) => `t${i}`) } },
      { tags: { $in: Array.from({ length: 101 }, (_, i) => `t${i}`) } },
      { title: null },
      { folder: { $startsWith: 4 } },
      {},
      null,
      [],
      "x",
    ].map((filters) => ({ query: query, topK: 5, filters: filters })),
    ...INVALID_JSON,
    {},
    { query: "  " },
    { query: "x".repeat(4001) },
    { query: "\u{1F600}".repeat(2001) },
    { query: query, topK: 0 },
    { query: query, topK: 101 },
    { query: query, topK: 2.5 },
    { query: query, topK: "5" },
    { image: "data:image/png;base64,AAAA" },
    { image: "https://example.com/a.png" },
    { image: dataUri.replace("image/png", "image/gif") },
    `{"query":"${query}","filters":{"year":1e999}}`,
    `{"query":"${query}","topK":3.0}`,
  ];
  for (const [i, body] of bodies.entries()) {
    await flow.api(`search ${i}`, "POST", "/query", body);
    if (i % 30 === 29) await flow.refill();
  }
  await flow.api("search without a body", "POST", "/query");
  await flow.api("usage", "GET", "/account/usage");
}

async function tagsFlow(flow: Flow): Promise<void> {
  const names = [
    "Work",
    "work",
    " Work ",
    "\u00c9t\u00e9",
    "\u{1F600}",
    "a/b c%",
    "x".repeat(101),
    "",
    5,
  ];
  for (const name of names) {
    await flow.api(`create ${String(name)}`, "POST", "/tags", { name: name });
  }
  await flow.api("create with color", "POST", "/tags", {
    name: "colored",
    color: "blue",
  });
  await flow.api("create bad color", "POST", "/tags", {
    name: "c2",
    color: "octarine",
  });
  for (const [i, body] of INVALID_JSON.entries()) {
    await flow.api(`create invalid ${i}`, "POST", "/tags", body);
    await flow.api(`update invalid ${i}`, "PATCH", "/tags/Work", body);
  }
  await flow.api("list", "GET", "/tags");
  await flow.api("update", "PATCH", "/tags/Work", { color: "green" });
  await flow.api("update by encoded name", "PATCH", "/tags/a%2Fb%20c%25", {
    color: "red",
  });
  await flow.api("update double encoded", "PATCH", "/tags/a%252Fb%2520c%2525", {
    color: "red",
  });
  await flow.api("update missing", "PATCH", "/tags/none", { color: "green" });
  await flow.api("update bad color", "PATCH", "/tags/Work", { color: 1 });
  await flow.api("delete", "DELETE", "/tags/Work");
  await flow.api("delete again", "DELETE", "/tags/Work");
  await flow.api("list after", "GET", "/tags");
}

async function foldersFlow(flow: Flow): Promise<void> {
  const ids: string[] = [];
  for (const [filename, folder] of [
    ["one.txt", "p/a"],
    ["two.txt", "p/a/deep"],
    ["three.txt", "q"],
    ["one.txt", "r"],
    ["top.txt", ""],
  ]) {
    ids.push(
      await flow.add(
        {
          filename: filename,
          folder: folder,
          mimeType: "text/plain",
          tags: ["k"],
        },
        text(900, 40 + ids.length),
      ),
    );
  }
  await flow.settle();
  for (const path of [
    "empty",
    "empty",
    "p/a",
    "\u00fc/x",
    "",
    " ",
    "/x",
    "a/./b",
    4,
  ]) {
    await flow.api(`create ${path}`, "POST", "/folders", { path: path });
  }
  await flow.api("folders", "GET", "/folders");
  await flow.api("move documents", "PATCH", "/folders", {
    documentIds: [ids[2], ids[4], "doc_missing"],
    to: "moved/here",
  });
  await flow.api("list while moving", "GET", "/documents");
  await flow.settle();
  await flow.api("list moved", "GET", "/documents");
  await flow.api("name taken", "PATCH", "/folders", {
    documentIds: [ids[3]],
    to: "p/a",
  });
  await flow.api("rename folder", "PATCH", "/folders", {
    from: "p",
    to: "z/p",
  });
  await flow.settle();
  for (const body of [
    { from: "z", to: "z/inner" },
    { from: "nowhere", to: "x" },
    { from: "z" },
    { to: "x" },
    { documentIds: [], to: "x" },
    { documentIds: [1], to: "x" },
    { documentIds: "x", to: "x" },
    { from: "z/p", to: "z/p" },
    { from: "z/p", to: "" },
    ...INVALID_JSON,
  ]) {
    await flow.api(`move ${JSON.stringify(body)}`, "PATCH", "/folders", body);
  }
  await flow.settle();
  await flow.api("search moved", "POST", "/query", {
    query: "the pipeline",
    filters: { folder: { $startsWith: "z/p/" } },
  });
  await flow.api("delete folder", "DELETE", "/folders?path=z/p/a");
  await flow.api("delete no path", "DELETE", "/folders");
  await flow.api("delete bad path", "DELETE", "/folders?path=/z");
  await flow.api("delete missing", "DELETE", "/folders?path=unknown");
  await flow.settle();
  await flow.api("list after delete", "GET", "/documents");
  await flow.api("folders after delete", "GET", "/folders");
}

async function editDocumentsFlow(flow: Flow): Promise<void> {
  const id = await flow.add(
    {
      filename: "edit.md",
      mimeType: "text/markdown",
      title: "Before",
      tags: ["a", "b"],
      authors: ["Ada", "Grace"],
      year: 2001,
    },
    text(3000, 50),
  );
  await flow.api("edit while uploading", "PATCH", `/documents/${id}`, {
    tags: ["x"],
  });
  await flow.settle();
  for (const body of [
    { tags: ["x", " X ", "y"] },
    { title: "  After \u{1F600} " },
    { title: "Both", tags: [] },
    { folder: "to/here" },
    { folder: "to/here" },
    { folder: "", tags: ["back"] },
    {},
    { title: "" },
    { title: 4 },
    { tags: "x" },
    { tags: ["x".repeat(101)] },
    { folder: "/x" },
    { folder: null },
    { year: 2020 },
    { title: "t".repeat(201) },
    { tags: Array(20).fill("\u4e2d".repeat(100)) },
    ...INVALID_JSON,
  ]) {
    await flow.api(
      `edit ${JSON.stringify(body)}`,
      "PATCH",
      `/documents/${id}`,
      body,
    );
  }
  await flow.state("after edits");
  await flow.api("edit missing", "PATCH", "/documents/none", { tags: ["x"] });
  await flow.api("edit without a body", "PATCH", `/documents/${id}`);
  await flow.api("reindex", "POST", `/documents/${id}/reindex`);
  await flow.api("reindex again", "POST", `/documents/${id}/reindex`);
  await flow.settle();
  await flow.api("get after reindex", "GET", `/documents/${id}`);
  await flow.api("reindex missing", "POST", "/documents/none/reindex");
  await flow.add(
    { filename: "taken.md", mimeType: "text/markdown", folder: "t" },
    text(40, 51),
  );
  const other = await flow.add(
    { filename: "taken.md", mimeType: "text/markdown" },
    text(41, 52),
  );
  await flow.settle();
  await flow.api("move onto a taken name", "PATCH", `/documents/${other}`, {
    folder: "t",
  });
}

async function replaceAndDeleteFlow(flow: Flow): Promise<void> {
  const long = text(5000, 60);
  const fields = {
    filename: "doc.txt",
    mimeType: "text/plain",
    contentSha256: sha256(long),
  };
  const id = await flow.add(fields, long);
  await flow.settle();
  await flow.api("duplicate content", "POST", "/upload", {
    ...fields,
    filename: "copy.txt",
  });
  await flow.api("wrong bytes: form", "POST", "/upload", {
    ...fields,
    filename: "wrong.txt",
    contentSha256: sha256(Buffer.from("other")),
  });
  const short = text(400, 61);
  await flow.add(
    { ...fields, title: "Second", tags: ["v2"], contentSha256: sha256(short) },
    short,
  );
  await flow.api("while replacing", "PATCH", `/documents/${id}`, { tags: [] });
  await flow.settle();
  await flow.api("replaced", "GET", `/documents/${id}`);
  await flow.api("usage after replacing", "GET", "/account/usage");
  await flow.api("search replaced", "POST", "/query", {
    query: "queue",
    topK: 3,
  });
  await flow.api("delete", "DELETE", `/documents/${id}`);
  await flow.settle();
  await flow.api("delete again", "DELETE", `/documents/${id}`);
  await flow.api("deleted", "GET", `/documents/${id}`);
  await flow.add(fields, long);
  await flow.settle();
  await flow.api("same bytes after delete", "GET", "/documents");
}

async function mcpToolsFlow(flow: Flow): Promise<void> {
  const key = await flow.key({
    name: "all",
    permissions: ["read", "write", "delete", "admin"],
  });
  await flow.mcp("list tools", key, "tools/list", {});
  await flow.mcp("discover", key, "server/discover", {});
  await flow.mcp("unknown method", key, "nope/nope", {});
  await flow.tool("unknown tool", key, "nope", {});
  const note = Buffer.from("MCP notes about the queue and retries.");
  const added = await flow.tool("add", key, "add_document", {
    filename: "mcp.md",
    mimeType: "text/markdown",
    content: note.toString(),
    folder: "agents",
    tags: ["mcp"],
  });
  const id = /doc_[0-9a-f-]{36}/.exec(added.body)?.[0] ?? "doc_none";
  await flow.settle();
  for (const [name, input] of [
    [
      "add_document",
      {
        filename: "same.md",
        mimeType: "text/markdown",
        content: note.toString(),
      },
    ],
    [
      "add_document",
      { filename: "x.pdf", mimeType: "application/pdf", content: "***" },
    ],
    [
      "add_document",
      { filename: "x.txt", mimeType: "text/plain", content: "" },
    ],
    [
      "add_document",
      { filename: "x.zip", mimeType: "application/zip", content: "a" },
    ],
    [
      "add_document",
      {
        filename: "p.png",
        mimeType: "image/png",
        content: png(500, 1).toString("base64"),
      },
    ],
    ["create_upload", { filename: "big.pdf", mimeType: "application/pdf" }],
    [
      "create_upload",
      {
        filename: "big.pdf",
        mimeType: "application/pdf",
        contentSha256: "XYZ",
      },
    ],
    ["search", { query: "queue retries" }],
    ["search", { query: "queue", topK: 0 }],
    ["search", { query: "queue", topK: 1.5 }],
    ["search", { query: "queue", filters: { folder: "agents/" } }],
    ["search", { query: "queue", filters: { bad: 1 } }],
    ["search", { query: 5 }],
    ["search", {}],
    ["list_documents", {}],
    ["list_documents", { folder: "agents" }],
    ["list_documents", { folder: "/bad" }],
    ["get_document", { documentId: id }],
    ["get_document", {}],
    ["get_document", { documentId: "doc_missing" }],
    ["get_document_text", { documentId: id }],
    [
      "get_document_text",
      { documentId: id, format: "raw", offsetChars: 4, limitChars: 5 },
    ],
    ["get_document_text", { documentId: id, limitChars: 0 }],
    ["get_document_text", { documentId: id, format: "html" }],
    ["update_document", { documentId: id, tags: ["n1", "n2"] }],
    ["rename_document", { documentId: id, title: "  Renamed  " }],
    ["rename_document", { documentId: id, title: "   " }],
    ["create_folder", { path: "made/by/mcp" }],
    ["create_folder", { path: "/bad" }],
    ["move_documents", { documentIds: [id], to: "made" }],
    ["move_documents", { documentIds: [], to: "made" }],
  ] as Array<[string, Record<string, unknown>]>) {
    await flow.tool(
      `${name} ${JSON.stringify(input).slice(0, 90)}`,
      key,
      name,
      input,
    );
  }
  await flow.settle();
  for (const [name, input] of [
    ["move_folder", { from: "made", to: "renamed" }],
    ["reindex_document", { documentId: id }],
    ["list_tags", {}],
    ["create_tag", { name: "t", color: "blue" }],
    ["create_tag", { name: "t", color: "nope" }],
    ["update_tag", { name: "t", color: "red" }],
    ["delete_tag", { name: "t" }],
    ["get_usage", {}],
    ["get_account", {}],
    ["list_keys", {}],
    ["create_key", { name: "child", folder: "renamed", permissions: ["read"] }],
    ["revoke_key", { id: "bad" }],
  ] as Array<[string, Record<string, unknown>]>) {
    await flow.tool(`${name} ${JSON.stringify(input)}`, key, name, input);
    if (name === "move_folder" || name === "reindex_document") {
      await flow.settle();
    }
  }
  await flow.tool("delete document", key, "delete_document", {
    documentId: id,
  });
  await flow.settle();
  await flow.tool("delete folder", key, "delete_folder", { path: "made" });
  await flow.settle();
}

async function mcpPermissionsFlow(flow: Flow): Promise<void> {
  await flow.add(
    { filename: "in.txt", mimeType: "text/plain", folder: "team/x" },
    text(60, 70),
  );
  const outside = await flow.add(
    { filename: "out.txt", mimeType: "text/plain", folder: "private" },
    text(60, 71),
  );
  await flow.settle();
  for (const body of [
    { name: "x".repeat(61) },
    { name: 5 },
    { permissions: ["root"] },
    { permissions: "read" },
    { folder: "/a" },
    { folder: "a", permissions: ["admin"] },
    ...INVALID_JSON,
  ]) {
    await flow.api(
      `bad key ${JSON.stringify(body)}`,
      "POST",
      "/account/mcp-keys",
      body,
    );
  }
  const plain = await flow.key({});
  const reader = await flow.key({ name: "reader", permissions: [] });
  const team = await flow.key({
    name: "team",
    folder: "team",
    permissions: ["write", "delete"],
  });
  for (const [label, key] of Object.entries({
    plain: plain,
    reader: reader,
    team: team,
  })) {
    await flow.mcp(`${label} tools`, key, "tools/list", {});
    for (const [name, input] of [
      ["search", { query: "the queue" }],
      ["search", { query: "the queue", filters: { folder: "private/" } }],
      [
        "search",
        {
          query: "the queue",
          filters: { folder: { $startsWith: "private/" } },
        },
      ],
      [
        "search",
        { query: "the queue", filters: { folder: { $startsWith: "team/x/" } } },
      ],
      ["list_documents", {}],
      ["list_documents", { folder: "private" }],
      ["get_document", { documentId: outside }],
      ["get_document_text", { documentId: outside }],
      ["update_document", { documentId: outside, tags: ["taken"] }],
      ["create_folder", { path: "private/new" }],
      ["create_folder", { path: "team/new" }],
      [
        "create_upload",
        { filename: "n.txt", mimeType: "text/plain", folder: "private" },
      ],
      ["move_documents", { documentIds: [outside], to: "team" }],
      ["move_folder", { from: "team", to: "elsewhere" }],
      ["delete_document", { documentId: outside }],
      ["get_usage", {}],
      ["create_key", { name: "escalate", permissions: ["admin"] }],
      ["delete_all_data", {}],
    ] as Array<[string, Record<string, unknown>]>) {
      if (label === "plain" && name.startsWith("delete")) continue;
      await flow.tool(
        `${label} ${name} ${JSON.stringify(input)}`,
        key,
        name,
        input,
      );
      await flow.settle();
    }
  }
  await flow.mcp("bad key", `ckb_x.${"A".repeat(43)}`, "tools/list", {});
  await flow.mcp("session token", flow.token, "tools/list", {});
  await flow.mcp("listen", reader, "subscriptions/listen", {});
  await flow.mcp(
    "old protocol",
    reader,
    "tools/list",
    {},
    {
      "mcp-protocol-version": "2025-06-18",
    },
  );
  await flow.mcp(
    "header mismatch",
    reader,
    "tools/list",
    {},
    {
      "mcp-method": "tools/call",
    },
  );
  await flow.mcp(
    "wrong accept",
    reader,
    "tools/list",
    {},
    {
      accept: "text/html",
    },
  );
  for (const method of ["GET", "DELETE", "OPTIONS"]) {
    flow.save(
      `${method} /mcp`,
      await flow.cloud.request(method, "/mcp", reader),
    );
  }
  for (const [i, body] of [...INVALID_JSON, {}, { jsonrpc: "1.0" }].entries()) {
    flow.save(
      `mcp invalid ${i}`,
      await flow.cloud.request("POST", "/mcp", reader, body, {
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": MCP_VERSION,
      }),
    );
  }
  const keys = JSON.parse(
    (await flow.api("list keys", "GET", "/account/mcp-keys")).body,
  ).keys as Array<{ id: string; name: string }>;
  const { id } = keys.find((entry) => entry.name === "reader")!;
  await flow.api("revoke", "DELETE", `/account/mcp-keys/${id}`);
  await flow.api("revoke again", "DELETE", `/account/mcp-keys/${id}`);
  await flow.api("revoke bad id", "DELETE", "/account/mcp-keys/xyz");
  await flow.mcp("revoked key", reader, "tools/list", {});
}

/** One customer tries every route on another's document. */
async function twoCustomersFlow(flow: Flow): Promise<void> {
  const secret = await flow.add(
    { filename: "secret.txt", mimeType: "text/plain", folder: "s" },
    text(300, 80),
  );
  await flow.api("own tag", "POST", "/tags", { name: "mine" });
  await flow.settle();
  const other = await shooToken({ pairwise_sub: "ps_other" });
  const as = (label: string, method: string, path: string, body?: unknown) =>
    flow.api(`other: ${label}`, method, path, body, other);
  await as("list", "GET", "/documents");
  await as("folders", "GET", "/folders");
  await as("tags", "GET", "/tags");
  await as("get", "GET", `/documents/${secret}`);
  await as("file", "GET", `/documents/${secret}?file=1`);
  await as("text", "GET", `/documents/${secret}?text=raw`);
  await as("ingest", "POST", "/ingest", { documentId: secret });
  await as("edit", "PATCH", `/documents/${secret}`, { tags: ["x"] });
  await as("reindex", "POST", `/documents/${secret}/reindex`);
  await as("move", "PATCH", "/folders", { documentIds: [secret], to: "o" });
  await as("delete folder", "DELETE", "/folders?path=s");
  await as("delete", "DELETE", `/documents/${secret}`);
  await as("search", "POST", "/query", { query: "the queue" });
  await as("search by id", "POST", "/query", {
    query: "the queue",
    filters: { documentId: secret, userId: "ps_bench" },
  });
  await as("reset", "DELETE", "/account/data");
  await flow.add(
    { filename: "secret.txt", mimeType: "text/plain", folder: "s" },
    text(300, 80),
    other,
  );
  await flow.settle();
  await as("list own", "GET", "/documents");
  await flow.api("owner still has it", "GET", `/documents/${secret}`);
  await flow.api("owner searches", "POST", "/query", { query: "the queue" });
}

async function limitsFlow(flow: Flow): Promise<void> {
  const account = { pk: { S: "ACCOUNT#ps_bench" }, sk: { S: "PROFILE" } };
  await flow.api("usage", "GET", "/account/usage");
  for (const operation of ["QUERY", "UPLOAD", "SESSION"]) {
    await dynamo("PutItem", {
      TableName: TABLES.rateLimits,
      Item: {
        pk: { S: "RATE#ps_bench" },
        sk: { S: `LIMIT#${operation}` },
        tokens: { N: "1.5" },
        lastRefill: { S: new Date().toISOString() },
      },
    });
  }
  const upload = { filename: "l.txt", mimeType: "text/plain" };
  await flow.api("last query token", "POST", "/query", { query: "a" });
  await flow.api("no query token", "POST", "/query", { query: "a" });
  await flow.api("last upload token", "POST", "/upload", upload);
  await flow.api("no upload token", "POST", "/upload", upload);
  await flow.api(
    "last session token",
    "POST",
    "/session",
    undefined,
    flow.shoo,
  );
  await flow.api("no session token", "POST", "/session", undefined, flow.shoo);
  await flow.refill();
  for (let i = 0; i < 11; i += 1) {
    await flow.api(`in flight ${i}`, "POST", "/upload", {
      ...upload,
      filename: `inflight-${i}.txt`,
    });
  }
  await flow.refill();
  await dynamo("UpdateItem", {
    TableName: TABLES.accounts,
    Key: account,
    UpdateExpression: "SET storageBytes = :b",
    ExpressionAttributeValues: { ":b": { N: "1073741824" } },
  });
  await flow.api("storage full", "POST", "/upload", upload);
  await dynamo("UpdateItem", {
    TableName: TABLES.accounts,
    Key: account,
    UpdateExpression: "SET storageBytes = :b",
    ExpressionAttributeValues: { ":b": { N: "0" } },
  });
  await dynamo("PutItem", {
    TableName: TABLES.accounts,
    Item: {
      pk: account.pk,
      sk: { S: `USAGE#${new Date().toISOString().slice(0, 10)}` },
      costNano: { N: "1000000000" },
      day: { S: new Date().toISOString().slice(0, 10) },
    },
  });
  await flow.api("paused usage", "GET", "/account/usage");
  await flow.api("paused query", "POST", "/query", { query: "a" });
  await flow.api("paused upload", "POST", "/upload", upload);
  const key = await flow.key({ name: "k" });
  await flow.tool("paused mcp search", key, "search", { query: "a" });
}

/** AWS errors at each stage: retries, dead-letter queues and the sweeper. */
async function failuresFlow(flow: Flow): Promise<void> {
  const denied = {
    status: 400,
    headers: {
      "content-type": "application/json",
      "x-amzn-errortype": "ValidationException",
    },
    body: '{"__type":"ValidationException","message":"Injected failure"}',
  };
  const fail = async (op: string, times: number): Promise<void> => {
    for (let i = 0; i < times; i += 1) {
      await control("/fault", { op: op, reply: denied });
    }
  };
  const add = (name: string, words: number): Promise<string> =>
    flow.add({ filename: name, mimeType: "text/plain" }, text(words, 90));

  await fail("bedrock:InvokeModel", 1);
  const once = await add("embed-once.txt", 300);
  await flow.settle();
  await flow.api("embed recovers", "GET", `/documents/${once}`);

  await fail("bedrock:InvokeModel", 3);
  const never = await add("embed-never.txt", 301);
  await flow.settle();
  await flow.api("embed gives up", "GET", `/documents/${never}`);
  await control("/purge-faults");
  await flow.api("reindex failed", "POST", `/documents/${never}/reindex`);
  await flow.settle();
  await flow.api("reindexed", "GET", `/documents/${never}`);

  await fail("s3vectors:PutVectors", 1);
  const vectors = await add("vectors.txt", 2000);
  await flow.settle();
  await flow.api("vectors recover", "GET", `/documents/${vectors}`);

  await fail("s3:GetObject", 1);
  const parse = await add("parse.txt", 100);
  await flow.settle();
  await flow.api("parse recovers", "GET", `/documents/${parse}`);

  await fail("sqs:SendMessage", 3);
  const adapter = await add("adapter.txt", 101);
  await flow.settle();
  await flow.api("dispatch failed", "GET", `/documents/${adapter}`);
  await flow.state("adapter dead letter");
  await flow.cloud.invoke("sweeper", {});
  await flow.settle();
  await flow.api("sweeper redrove it", "GET", `/documents/${adapter}`);

  await fail("bedrock:InvokeModel", 1);
  await flow.api("search fails", "POST", "/query", { query: "the queue" });
  await fail("s3vectors:QueryVectors", 1);
  await flow.api("vector search fails", "POST", "/query", { query: "queue" });
  await fail("s3vectors:DeleteVectors", 1);
  await flow.api("delete with warnings", "DELETE", `/documents/${parse}`);
  await flow.settle();
  await fail("s3vectors:PutVectors", 1);
  await flow.api("edit fails", "PATCH", `/documents/${once}`, { tags: ["z"] });
  await flow.api("after failed edit", "GET", `/documents/${once}`);
  await fail("dynamodb:Query", 1);
  await flow.api("list fails", "GET", "/tags");

  for (const body of [
    "not json",
    '{"stage":"nope"}',
    '{"stage":"parse"}',
    '{"stage":"chunk","documentId":"gone","parsedKey":"parsed/gone/v1/pages.json"}',
    '{"stage":"embed","documentId":"gone","chunkId":"c","createdAt":"2026-01-01T00:00:00.000Z","text":"x"}',
    '{"stage":"move","documentId":"gone","to":"x/"}',
  ]) {
    await control("/send", { queue: flow.cloud.queue, body: body });
  }
  await flow.settle();
  await flow.state("unusable messages");
  await flow.cloud.invoke("sweeper", {});
  await flow.settle();
}

/** A file deleted in the S3 console takes its document with it, but not one that lost no file. */
async function removedInS3Flow(flow: Flow): Promise<void> {
  const fields = { filename: "gone.md", mimeType: "text/markdown" };
  const kept = await flow.add({ ...fields, filename: "kept.md" }, text(60, 61));
  const gone = await flow.add(fields, text(900, 62));
  await flow.settle();
  await control("/delete-file", { documentId: gone });
  await flow.settle();
  await flow.api("removed", "GET", `/documents/${gone}`);
  await flow.api("kept", "GET", `/documents/${kept}`);
  await flow.api("list", "GET", "/documents");
  await flow.api("usage", "GET", "/account/usage");
  await flow.state("after removal");
  await flow.add(fields, text(900, 62));
  await flow.settle();
  await flow.api("same file again", "GET", "/documents");
}

async function resetFlow(flow: Flow): Promise<void> {
  for (let i = 0; i < 3; i += 1) {
    await flow.add(
      { filename: `r${i}.txt`, mimeType: "text/plain", folder: "f" },
      text(900, 100 + i),
    );
  }
  await flow.api("tag", "POST", "/tags", { name: "gone" });
  await flow.api("folder", "POST", "/folders", { path: "empty" });
  const key = await flow.key({ name: "admin", permissions: ["admin"] });
  await flow.settle();
  await flow.api("reset", "DELETE", "/account/data");
  await flow.api("while deleting", "GET", "/documents");
  await flow.settle();
  await flow.api("after", "GET", "/documents");
  await flow.api("usage after", "GET", "/account/usage");
  await flow.tool("mcp reset", key, "delete_all_data", {});
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function shooToken(
  claims: Record<string, unknown> = {},
): Promise<string> {
  const { token } = (await control("/shoo", { claims: claims })) as {
    token: string;
  };

  return token;
}
