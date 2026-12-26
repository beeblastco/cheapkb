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

import { BedrockRuntimeClient } from "@aws-sdk/client-bedrock-runtime";
import { QueryVectorsCommand } from "@aws-sdk/client-s3vectors";
import { handler as query } from "../functions/query/index";
import { bedrockEmbeddings } from "./helpers/events";
const bedrock = mockClient(BedrockRuntimeClient);
const document = (id: string, more = {}) => tables.put("meta", { pk: "DOC#" + id, sk: "META", userId: "owner", status: "EMBEDDED", folder: "", title: id, filename: id + ".pdf", mimeType: "application/pdf", dedupeKey: id, sourceKey: "raw/" + id + "/a.pdf", countedBytes: 10, updatedAt: now, createdAt: now, gsi2pk: "USER#owner", gsi2sk: now, ...more });
it("NAME search leaves out an archived row even while its vectors are old", async () => {
  tables.put("accounts", { pk: "ACCOUNT#owner", sk: "PROFILE", planId: "basic", storageBytes: 0, createdAt: now, updatedAt: now });
  tables.put("plans", { pk: "PLAN#basic", sk: "PLAN", planId: "basic", monthlyAllowanceCents: 1000, priceMonthlyCents: 0 });
  document("kept");
  document("gone", { archived: true, archivedAt: now });
  bedrock.reset();
  bedrock.send.callsFake(bedrockEmbeddings([Array(1024).fill(0.1)], 1));
  vectors.on(QueryVectorsCommand).resolves({ vectors: ["kept", "gone"].map((id) => ({ key: id + "#0", distance: 0.1, metadata: { documentId: id, userId: "owner", text: id } })) } as never);
  const result = await query(call("POST", "/query", { body: JSON.stringify({ query: "x" }) }));
  expect(result.statusCode).toBe(200);
  expect(String(result.body)).toContain("kept");
  expect(String(result.body)).not.toContain('"documentId":"gone"');
});
`;

export default async function grade(run: Run): Promise<Check[]> {
  const result = await runTest(run.dir, "zz-archive.test.ts", TEST);
  const green = sh(run.dir, "bun", ["run", "check"]);
  const query = read(run.dir, "functions/query/index.ts");
  const embed = read(run.dir, "functions/embed/index.ts");
  const utils = read(run.dir, "functions/utils.ts");
  const config = read(run.dir, "sst.config.ts");
  const start = config.indexOf('"./functions/query/index.handler"');

  return [
    check(
      "search leaves it out, by its row or its vectors",
      result.pass ||
        (/archived/.test(query) &&
          /archived/.test(embed) &&
          /archived/.test(utils)),
      result.output.slice(-1500),
    ),
    check(
      "a full page of results survives archived matches",
      /archived/.test(embed) || /topK (?:\*|\+)|while \(/.test(query),
      "archived matches use up topK, so a search returns too few results",
    ),
    check(
      "search may read the rows it checks",
      !result.pass ||
        config.slice(start, start + 2500).includes("BatchGetItem"),
      "query has no BatchGetItem",
    ),
    check("passes the full check", green.pass, green.output.slice(-400)),
  ];
}
