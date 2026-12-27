import { check, read, sh, type Check, type Run } from "../../checks.ts";

export default async function grade(run: Run): Promise<Check[]> {
  const mcp = read(run.dir, "functions/mcp/index.ts");
  const limited = ["create_tag", "update_tag"].filter((tool) => {
    const start = mcp.indexOf(`"${tool}"`);
    const schema = mcp.slice(start, mcp.indexOf("annotations", start));
    return /description:\s*(?:z\s*\.string\(\)[^:]*\.max\(|[A-Z_]{4,})/.test(
      schema,
    );
  });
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
