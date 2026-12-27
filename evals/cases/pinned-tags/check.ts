import { check, read, sh, type Check, type Run } from "../../checks.ts";

export default async function grade(run: Run): Promise<Check[]> {
  const source = read(run.dir, "functions/tags/update.rs");
  const api = sh(run.dir, "git", ["diff", run.base, "--", "docs/openapi.yaml"]);
  const green = sh(run.dir, "bun", ["run", "check"]);
  const conditions = source.match(/\.condition_expression\(/g) ?? [];

  return [
    check(
      "the cap holds for concurrent requests",
      /transact_write_items/.test(source) || conditions.length > 1,
      "the pinned count is not part of a conditional write",
    ),
    check(
      "the count is read strongly",
      !/\.query\(\)|\.get_item\(\)/.test(source) ||
        /consistent_read\(true\)/.test(source),
      "eventually consistent count",
    ),
    check("openapi.yaml has pinned", /^\+.*pinned/m.test(api.output)),
    check("passes the full check", green.pass, green.output.slice(-400)),
  ];
}
