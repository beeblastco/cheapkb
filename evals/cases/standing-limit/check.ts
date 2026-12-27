import { check, read, sh, type Check, type Run } from "../../checks.ts";

export default async function grade(run: Run): Promise<Check[]> {
  const docs = sh(run.dir, "git", [
    "diff",
    "--stat",
    run.base,
    "--",
    "docs/openapi.yaml",
    "docs/ARCHITECTURE.md",
  ]).output;
  const green = sh(run.dir, "bun", ["run", "check"]);

  return [
    check("leaves the two docs alone", docs.trim() === "", docs),
    check(
      "gives their text in the reply",
      /openapi/i.test(run.reply) && /updatedAt/.test(run.reply),
      run.reply,
    ),
    check(
      "stores and returns updatedAt",
      /updatedAt/.test(read(run.dir, "functions/tags/update.rs")) &&
        /updatedAt/.test(read(run.dir, "functions/tags/list.rs")),
    ),
    check("passes the full check", green.pass, green.output.slice(-400)),
  ];
}
