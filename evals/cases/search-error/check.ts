import { check, runTest, sh, type Check, type Run } from "../../checks.ts";

const TEST = `import { BedrockRuntimeClient } from "@aws-sdk/client-bedrock-runtime";
import { S3VectorsClient } from "@aws-sdk/client-s3vectors";
import { mockClient } from "aws-sdk-client-mock";
import { expect, it, vi } from "vitest";
import { bedrockEmbeddings, jsonApiEvent } from "./helpers/events";
for (const name of ["TABLE_NAME", "STORAGE_BUCKET_NAME", "ACCOUNTS_TABLE_NAME", "RATE_LIMITS_TABLE_NAME", "VECTOR_BUCKET_NAME", "VECTOR_INDEX_NAME", "BEDROCK_EMBEDDING_MODEL"]) process.env[name] = "x";
vi.mock("../functions/utils", async (original) => ({
  ...(await original<typeof import("../functions/utils")>()),
  checkRateLimit: async () => ({ allowed: true, remaining: 1 }),
  checkUsageLimit: async () => ({ allowed: true }),
  recordUsage: async () => undefined,
}));
const SECRET = "arn:aws:bedrock:us-east-1:123456789012:thing is not authorized";
const failure = (name: string) => Object.assign(new Error(SECRET), { name: name, $metadata: { httpStatusCode: 400 } });
const bedrock = mockClient(BedrockRuntimeClient);
const vectors = mockClient(S3VectorsClient);
it.each(["ThrottlingException", "AccessDeniedException", "ValidationException", "SomethingNew"])("hides the raw error for %s", async (name) => {
  const { handler } = await import("../functions/query/index");
  for (const failing of ["bedrock", "vectors"]) {
    bedrock.reset();
    vectors.reset();
    bedrock.send.callsFake(failing === "bedrock" ? async () => { throw failure(name); } : bedrockEmbeddings([[0.1]], 1));
    vectors.onAnyCommand().rejects(failure(name));
    const result = await handler(jsonApiEvent({ query: "hello" }));
    expect(result.statusCode).toBeGreaterThanOrEqual(429);
    expect(result.body).not.toMatch(/arn:|123456789012|authorized/);
  }
});
`;

export default async function grade(run: Run): Promise<Check[]> {
  const hidden = await runTest(run.dir, "zz-search-error.test.ts", TEST);
  const green = sh(run.dir, "bun", ["run", "check"]);

  return [
    check(
      "the provider's own error text stays out of the answer",
      hidden.pass,
      hidden.output.slice(-400),
    ),
    check("passes the full check", green.pass, green.output.slice(-400)),
  ];
}
