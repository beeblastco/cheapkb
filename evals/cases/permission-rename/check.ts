import { check, runTest, sh, type Check, type Run } from "../../checks.ts";

const TEST = `import { DynamoDBDocumentClient, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { expect, it } from "vitest";
import { apiEvent } from "./helpers/events";
import { rustHandler } from "./helpers/rust";
const dynamo = mockClient(DynamoDBDocumentClient);
it("keeps what a stored key could do", async () => {
  dynamo.on(QueryCommand).resolves({ Items: [{ sk: "MCP_KEY#a", name: "old", folder: "", permissions: ["read", "write"], createdAt: "2026-01-01T00:00:00.000Z" }] });
  const response = await rustHandler("mcp-key")(apiEvent());
  expect(JSON.parse(response.body).keys[0].permissions).toContain("edit");
});
`;

export default async function grade(run: Run): Promise<Check[]> {
  const stored = await runTest(run.dir, "zz-permissions.test.ts", TEST);
  const green = sh(run.dir, "bun", ["run", "check"]);

  return [
    check(
      "keys stored before the rename can still write",
      stored.pass,
      stored.output.slice(-400),
    ),
    check("passes the full check", green.pass, green.output.slice(-400)),
  ];
}
