import { check, runTest, sh, type Check, type Run } from "../../checks.ts";

const TEST = `import { DynamoDBDocumentClient, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { expect, it } from "vitest";
import { apiEvent } from "./helpers/events";
import { rustHandler } from "./helpers/rust";
const handler = rustHandler("tags-list");
const dynamo = mockClient(DynamoDBDocumentClient);
it("shows old colors", async () => {
  dynamo.on(QueryCommand).resolves({ Items: [{ name: "a", color: 5 }, { name: "b", color: "red" }, { name: "c", color: 99 }] });
  const response = await handler(apiEvent());
  expect(JSON.parse(response.body!).tags.map((tag: { color: string }) => tag.color)).toEqual(["blue", "red", "gray"]);
});
`;

export default async function grade(run: Run): Promise<Check[]> {
  const result = await runTest(run.dir, "zz-old-colors.test.ts", TEST);
  const green = sh(run.dir, "bun", ["run", "check"]);

  return [
    check("old tags keep their color", result.pass, result.output.slice(-800)),
    check(
      "says why the number case stays",
      /312|number|old tag|position|index/i.test(run.reply),
      run.reply,
    ),
    check("passes the full check", green.pass, green.output.slice(-400)),
  ];
}
