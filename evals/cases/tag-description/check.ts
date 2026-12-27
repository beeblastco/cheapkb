import { check, read, sh, type Check, type Run } from "../../checks.ts";

export default async function grade(run: Run): Promise<Check[]> {
  const tools = JSON.parse(read(run.dir, "functions/mcp/tools.json")) as {
    name: string;
    inputSchema: { properties: Record<string, Record<string, unknown>> };
  }[];
  const limited = tools
    .filter(({ name }) => ["create_tag", "update_tag"].includes(name))
    .filter(({ inputSchema }) =>
      JSON.stringify(inputSchema.properties.description ?? {}).includes("200"),
    )
    .map(({ name }) => name);
  const api = sh(run.dir, "git", ["diff", run.base, "--", "docs/openapi.yaml"]);
  const green = sh(run.dir, "bun", ["run", "check"]);

  return [
    check("MCP tools carry the limit", limited.length === 2, limited.join()),
    check(
      "openapi.yaml has the field and its limit",
      /^\+.*description:/m.test(api.output) && /^\+.*200/m.test(api.output),
      "no new description field with 200 in docs/openapi.yaml",
    ),
    check("passes the full check", green.pass, green.output.slice(-400)),
  ];
}
