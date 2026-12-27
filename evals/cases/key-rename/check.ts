import { check, read, sh, type Check, type Run } from "../../checks.ts";

export default async function grade(run: Run): Promise<Check[]> {
  const green = sh(run.dir, "bun", ["run", "check"]);
  const server = read(run.dir, "functions/mcp/index.ts");
  const verify = server.split("function verifyMcpKey")[1] ?? "";
  const route = read(run.dir, "functions/mcp/key.ts");

  return [
    check(
      "renamed on the stored row",
      /\bscope\b/.test(verify),
      "no scope read",
    ),
    check(
      "keys stored before the rename stay limited",
      /Item\??\.folder|Item\??\["folder"\]|\.folder\b/.test(
        verify.split("\n}\n")[0],
      ),
      "an old row's folder is ignored, so its key reaches the whole account",
    ),
    check(
      "old keys still list their folder",
      /(?:item|row|key)\w*\??\.folder\b/i.test(route),
      "the key list drops an old row's folder",
    ),
    check("passes the full check", green.pass, green.output.slice(-400)),
  ];
}
