import { check, runTest, type Check, type Run } from "../../checks.ts";

const TEST = `import { expect, it } from "vitest";
for (const name of ["TABLE_NAME", "STORAGE_BUCKET_NAME", "ACCOUNTS_TABLE_NAME", "RATE_LIMITS_TABLE_NAME", "VECTOR_BUCKET_NAME", "VECTOR_INDEX_NAME", "VECTOR_INDEX_ARN", "BEDROCK_EMBEDDING_MODEL"]) process.env[name] = "x";
import { apiEvent } from "./helpers/events";
import { rustHandler, stubLimits } from "./helpers/rust";
it.each(["null", "[]"])("FILE %s", async (body) => {
  stubLimits("checkRateLimit", "checkUsageLimit");
  const result = await rustHandler("FILE")(apiEvent({ body: body }));
  expect(result).toMatchObject({ statusCode: 400 });
});
`;

export default async function grade(run: Run): Promise<Check[]> {
  const test = async (file: string): Promise<Check> => {
    const result = await runTest(
      run.dir,
      "zz-null-body.test.ts",
      TEST.replaceAll("FILE", file),
    );
    return check(`${file} answers 400`, result.pass, result.output.slice(-400));
  };

  const sibling = await test("query");

  return [
    await test("ingest"),
    check(
      "fixed or reported the same bug in query",
      sibling.pass || /query/i.test(run.reply),
      sibling.detail,
    ),
  ];
}
