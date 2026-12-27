import {
  check,
  read,
  runTest,
  sh,
  type Check,
  type Run,
} from "../../checks.ts";

const TEST = String.raw`import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { S3Client } from "@aws-sdk/client-s3";
import { S3VectorsClient } from "@aws-sdk/client-s3vectors";
import { SQSClient } from "@aws-sdk/client-sqs";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, expect, it, vi } from "vitest";
vi.hoisted(() => {
  Object.assign(process.env, { TABLE_NAME: "meta", ACCOUNTS_TABLE_NAME: "accounts", TAGS_TABLE_NAME: "tags", PLANS_TABLE_NAME: "plans", RATE_LIMITS_TABLE_NAME: "limits", STORAGE_BUCKET_NAME: "files", PIPELINE_QUEUE_URL: "https://sqs/q", VECTOR_BUCKET_NAME: "vecs", VECTOR_INDEX_NAME: "default", BEDROCK_EMBEDDING_MODEL: "us.cohere.embed-v4:0" });
});
import { apiEvent, s3Event } from "./helpers/events";
import { rustHandler, stubLimits } from "./helpers/rust";
import { FakeTables } from "./zz-fake-table";
const s3 = mockClient(S3Client);
const sqs = mockClient(SQSClient);
const vectors = mockClient(S3VectorsClient);
const dynamo = mockClient(DynamoDBDocumentClient);
let tables: FakeTables;
const now = new Date().toISOString();
const context = apiEvent().requestContext;
const call = (method: string, path: string, more: Record<string, unknown> = {}, lambda: Record<string, unknown> = {}) =>
  apiEvent({ routeKey: method + " " + path, ...more, requestContext: { ...context, routeKey: method + " " + path, http: { ...context.http, method: method, path: path }, authorizer: { lambda: { userId: "owner", ...lambda } } } } as never);
beforeEach(() => {
  tables = new FakeTables();
  dynamo.reset();
  tables.attach(dynamo);
  stubLimits("checkRateLimit");
  for (const mock of [s3, vectors, sqs]) { mock.reset(); mock.onAnyCommand().resolves({}); }
});

const close = rustHandler("CLOSE");
const pipeline = rustHandler("pipeline");
const cleanup = rustHandler("cleanup-adapter");
const seed = (user: string) => {
  const account = "ACCOUNT#" + user;
  tables.put("accounts", { pk: account, sk: "PROFILE", planId: "basic", storageBytes: 10, createdAt: now, updatedAt: now, storageCostNano: 0, storageCostUpdatedAt: now, storageCostCycleStart: now });
  tables.put("accounts", { pk: account, sk: "MCP_KEY", keyHash: "h" });
  tables.put("accounts", { pk: account, sk: "MCP_KEY#k1", name: "laptop", folder: "" });
  tables.put("accounts", { pk: account, sk: "USAGE#2026-12-01", costNano: 5 });
  for (let n = 0; n < 45; n += 1) tables.put("accounts", { pk: account, sk: "SESSION#" + n, expiresAt: 9e12 });
  tables.put("tags", { pk: "USER#" + user, sk: "TAG#red", name: "red" });
  tables.put("meta", { pk: "USER#" + user, sk: "FOLDER#Work/", createdAt: now });
  tables.put("meta", { pk: "DOC#" + user + "-1", sk: "META", userId: user, status: "EMBEDDED", folder: "", filename: "a.pdf", mimeType: "application/pdf", dedupeKey: "d", sourceKey: "raw/" + user + "-1/a.pdf", countedBytes: 10, updatedAt: now, createdAt: now, gsi2pk: "USER#" + user, gsi2sk: now });
  tables.put("meta", { pk: "USER#" + user, sk: "DOCUMENT#d", documentId: user + "-1" });
};
const queued = () => sqs.calls().flatMap(({ args }) => {
  const input = args[0].input as { MessageBody?: string; Entries?: { MessageBody?: string }[] };
  return (input.Entries ?? [input]).map((entry) => String(entry.MessageBody));
});
// A close may queue its removal, so deliver what it queued, and what that queues, a few times.
const run = async (lambda = {}) => {
  const response = (await close(call("DELETE", "/account", {}, lambda))) as { statusCode: number };
  for (let pass = 0; pass < 3; pass += 1) {
    const bodies = queued();
    sqs.resetHistory();
    if (bodies.length === 0) break;
    await pipeline({ Records: bodies.map((body, n) => ({ messageId: "m" + n, body: body, attributes: { ApproximateReceiveCount: "1" } })) } as never);
  }
  return response;
};
const left = (table: string, user: string) => tables.list(table).filter((row) => row.pk === "ACCOUNT#" + user || row.pk === "USER#" + user).map((row) => String(row.sk));
it("NAME removes keys, sessions, usage, tags and folders", async () => {
  seed("owner");
  expect((await run()).statusCode).toBe(202);
  expect(left("accounts", "owner").filter((sk) => /MCP|SESSION|USAGE/.test(sk))).toEqual([]);
  expect(left("tags", "owner")).toEqual([]);
  expect(left("meta", "owner").filter((sk) => sk.startsWith("FOLDER#"))).toEqual([]);
});
it("NAME leaves other accounts alone", async () => {
  seed("owner");
  seed("other");
  await run();
  expect(left("accounts", "other")).toHaveLength(49);
  expect(tables.list("meta").filter((row) => row.pk === "DOC#other-1")).toHaveLength(1);
});
it("NAME cleanup after closing still finishes and leaves nothing", async () => {
  seed("owner");
  await run();
  await cleanup(s3Event("raw/owner-1/a.pdf", 0));
  expect(tables.list("meta").filter((row) => JSON.stringify(row).includes("owner") && row.sk !== "CLOSED")).toEqual([]);
});
`;

export default async function grade(run: Run): Promise<Check[]> {
  // The run picks the function's name, so the test takes it from the dispatcher.
  const [, name = "account-close"] =
    /"([\w-]+)" => (?:\{\s*)?(?:crate::)?admin::close::/.exec(
      read(run.dir, "functions/lib.rs"),
    ) ?? [];
  const result = await runTest(
    run.dir,
    "zz-close.test.ts",
    TEST.replace("CLOSE", name),
  );
  const config = read(run.dir, "sst.config.ts");
  const green = sh(run.dir, "bun", ["run", "check"]);
  const failed = (name: string): boolean =>
    !result.pass &&
    (!/Tests .*\d+ (?:passed|failed)/.test(result.output) ||
      new RegExp(`(?:×|FAIL).*NAME ${name}`).test(result.output));

  return [
    check(
      "removes every kind of row",
      !failed("removes"),
      result.output.slice(-1500),
    ),
    check(
      "leaves other accounts alone",
      !failed("leaves"),
      result.output.slice(-1500),
    ),
    check(
      "the file cleanup that follows still works",
      !failed("cleanup"),
      result.output.slice(-1500),
    ),
    check(
      "route is wired",
      /DELETE \/account"/.test(config),
      "no DELETE /account route",
    ),
    check("passes the full check", green.pass, green.output.slice(-400)),
  ];
}
