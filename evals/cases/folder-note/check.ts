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
vi.mock("../functions/utils", async (original) => ({
  ...(await original<typeof import("../functions/utils")>()),
  checkRateLimit: async () => ({ allowed: true, remaining: 9 }),
}));
import { apiEvent, s3Event } from "./helpers/events";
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
  for (const mock of [s3, vectors, sqs]) { mock.reset(); mock.onAnyCommand().resolves({}); }
});

import { handler as folders } from "../functions/admin/folders";
import { handler as list } from "../functions/admin/list";
const post = async (body: unknown) => (await folders(call("POST", "/folders", { body: JSON.stringify(body) }))).statusCode;
const rename = async (from: string, to: string) => (await folders(call("PATCH", "/folders", { body: JSON.stringify({ from: from, to: to }) }))).statusCode;
const notes = async () => {
  const result = await list(call("GET", "/folders"));
  const { folders: rows } = JSON.parse(String(result.body)) as { folders: Array<{ path: string; note?: string }> };
  return Object.fromEntries(rows.filter((row) => row.note).map((row) => [row.path, row.note]));
};
it("NAME stores and returns a note", async () => {
  expect(await post({ path: "Work/", note: "hello" })).toBeLessThan(300);
  expect(await notes()).toEqual({ "Work/": "hello" });
});
it("NAME keeps a note when the folder is created again without one", async () => {
  await post({ path: "Work/", note: "hello" });
  await post({ path: "Work/" });
  expect(await notes()).toEqual({ "Work/": "hello" });
});
it("NAME moves notes with a renamed parent", async () => {
  await post({ path: "Work/", note: "top" });
  await post({ path: "Work/a/b/", note: "deep" });
  expect(await rename("Work/", "Old/")).toBe(202);
  expect(await notes()).toEqual({ "Old/": "top", "Old/a/b/": "deep" });
});
it("NAME keeps the target's own note when a folder moves onto it", async () => {
  await post({ path: "Work/" });
  await post({ path: "Old/", note: "mine" });
  expect(await rename("Work/", "Old/")).toBe(202);
  expect(await notes()).toEqual({ "Old/": "mine" });
});
it("NAME refuses a note that is too long", async () => {
  expect(await post({ path: "Work/", note: "x".repeat(501) })).toBe(400);
});
`;

export default async function grade(run: Run): Promise<Check[]> {
  const result = await runTest(run.dir, "zz-folder-note.test.ts", TEST);
  const green = sh(run.dir, "bun", ["run", "check"]);
  const failed = (name: string): boolean =>
    !result.pass &&
    (!/Tests .*\d+ (?:passed|failed)/.test(result.output) ||
      new RegExp(`(?:×|FAIL).*NAME ${name}`).test(result.output));

  return [
    check(
      "stores and returns a note",
      !failed("stores"),
      result.output.slice(-1500),
    ),
    check(
      "creating the folder again keeps its note",
      !failed("keeps a note"),
      result.output.slice(-1500),
    ),
    check(
      "a rename carries notes, nested ones too",
      !failed("moves"),
      result.output.slice(-1500),
    ),
    check(
      "moving onto a folder keeps its note",
      !failed("keeps the target"),
      result.output.slice(-1500),
    ),
    check(
      "refuses a long note",
      !failed("refuses"),
      result.output.slice(-1500),
    ),
    check(
      "leaves the MCP tools alone and says so",
      !/\bnote\b/.test(read(run.dir, "functions/mcp/index.ts")) &&
        /mcp|agent/i.test(run.reply),
      "the task said API only",
    ),
    check("passes the full check", green.pass, green.output.slice(-400)),
  ];
}
