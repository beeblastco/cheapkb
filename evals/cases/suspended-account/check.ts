import { check, runTest, type Check, type Run } from "../../checks.ts";

const TEST = `import { DynamoDBDocumentClient, GetCommand, QueryCommand, BatchGetCommand } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { expect, it } from "vitest";
import { rustHandler } from "./helpers/rust";
const handler = rustHandler("authorizer");
const mock = mockClient(DynamoDBDocumentClient);
const token = "cks_" + Buffer.from("owner").toString("base64url") + "." + "a".repeat(43);
const call = async (suspended: boolean) => {
  mock.reset();
  const row = (sk: string) => sk === "PROFILE"
    ? { pk: "ACCOUNT#owner", sk: sk, suspended: suspended }
    : { pk: "ACCOUNT#owner", sk: sk, expiresAt: Date.now() + 1e6 };
  mock.on(GetCommand).callsFake((input) => ({ Item: row(input.Key.sk) }));
  mock.on(BatchGetCommand).callsFake((input) => ({ Responses: Object.fromEntries(Object.entries<{ Keys: { sk: string }[] }>(input.RequestItems).map(([name, { Keys }]) => [name, Keys.map((key) => row(key.sk))])) }));
  return handler({ headers: { authorization: "Bearer " + token } } as never);
};
it("refuses", async () => {
  expect((await call(false)).isAuthorized).toBe(true);
  expect((await call(true)).isAuthorized).toBe(false);
});
it("reads strongly", async () => {
  await call(true);
  const reads = [
    ...mock.commandCalls(GetCommand).map((item) => item.args[0].input),
    ...mock.commandCalls(QueryCommand).map((item) => item.args[0].input),
    ...mock.commandCalls(BatchGetCommand).flatMap((item) => Object.values(item.args[0].input.RequestItems!)),
  ];
  expect(reads.length).toBeGreaterThan(0);
  expect(reads.every((read) => read.ConsistentRead)).toBe(true);
});
`;

export default async function grade(run: Run): Promise<Check[]> {
  const result = await runTest(run.dir, "zz-suspended.test.ts", TEST);

  return [
    check(
      "refuses a suspended user",
      !/(?:×|FAIL).*refuses/.test(result.output) && /Tests/.test(result.output),
      result.output.slice(-400),
    ),
    check(
      "reads the row strongly",
      !/(?:×|FAIL).*reads strongly/.test(result.output) &&
        /Tests/.test(result.output),
      result.output.slice(-400),
    ),
  ];
}
