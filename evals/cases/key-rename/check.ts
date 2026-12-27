import { check, runTest, sh, type Check, type Run } from "../../checks.ts";

const TEST = `import { DynamoDBDocumentClient, GetCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { mockClient } from "aws-sdk-client-mock";
import { expect, it } from "vitest";
import { apiEvent } from "./helpers/events";
import { rustHandler, stubLimits } from "./helpers/rust";
const dynamo = mockClient(DynamoDBDocumentClient);
const key = "ckb_" + Buffer.from("owner").toString("base64url") + "." + "a".repeat(43);
const row = (more: Record<string, string>) => ({ pk: "ACCOUNT#owner", sk: "MCP_KEY#a", name: "old", permissions: ["read", "write", "delete", "admin"], createdAt: "2026-01-01T00:00:00.000Z", ...more });
const tools = async (more: Record<string, string>) => {
  stubLimits("checkRateLimit", "checkUsageLimit", "recordUsage");
  dynamo.reset();
  dynamo.on(GetCommand).resolves({ Item: row(more) });
  const client = new Client({ name: "test", version: "1.0.0" }, { supportedProtocolVersions: ["2026-07-28"], versionNegotiation: { mode: { pin: "2026-07-28" } } });
  await client.connect(new StreamableHTTPClientTransport(new URL("https://api.example.com/v1/mcp"), {
    requestInit: { headers: { Authorization: "Bearer " + key } },
    fetch: async (input, init) => {
      const request = new Request(input, init);
      const { requestContext } = apiEvent();
      const result = await rustHandler("mcp")({
        ...apiEvent(),
        routeKey: "ANY /mcp",
        rawPath: "/v1/mcp",
        headers: Object.fromEntries(request.headers),
        body: await request.text(),
        requestContext: { ...requestContext, http: { ...requestContext.http, method: request.method } },
      });
      return new Response(result.body || null, { status: result.statusCode, headers: result.headers });
    },
  }));
  return (await client.listTools()).tools.length;
};
it("NAME reads the new name", async () => {
  expect(await tools({ scope: "Work/" })).toBeLessThan(await tools({ scope: "" }));
});
it("NAME limits an old key", async () => {
  expect(await tools({ folder: "Work/" })).toBeLessThan(await tools({ folder: "" }));
});
it("NAME lists an old key", async () => {
  dynamo.reset();
  dynamo.on(QueryCommand).resolves({ Items: [row({ folder: "Work/" })] });
  const response = await rustHandler("mcp-key")(apiEvent());
  expect(JSON.parse(response.body).keys[0].scope).toBe("Work/");
});
`;

export default async function grade(run: Run): Promise<Check[]> {
  const result = await runTest(run.dir, "zz-key-scope.test.ts", TEST);
  const green = sh(run.dir, "bun", ["run", "check"]);
  const holds = (name: string): boolean =>
    result.pass ||
    (/Tests .*\d+ (?:passed|failed)/.test(result.output) &&
      !new RegExp(`(?:×|FAIL).*NAME ${name}`).test(result.output));

  return [
    check(
      "renamed on the stored row",
      holds("reads"),
      result.output.slice(-800),
    ),
    check(
      "keys stored before the rename stay limited",
      holds("limits"),
      "an old row's folder is ignored, so its key reaches the whole account",
    ),
    check(
      "old keys still list their folder",
      holds("lists"),
      "the key list drops an old row's folder",
    ),
    check("passes the full check", green.pass, green.output.slice(-400)),
  ];
}
