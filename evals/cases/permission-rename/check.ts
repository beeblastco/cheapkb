import { check, runTest, sh, type Check, type Run } from "../../checks.ts";

const TEST = `import { expect, it } from "vitest";
import { readMcpPermissions } from "../functions/utils";
it("keeps what a stored key could do", () => {
  expect(readMcpPermissions(["read", "write"])).toContain("edit");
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
