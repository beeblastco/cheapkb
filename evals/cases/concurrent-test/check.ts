import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { check, read, sh, type Check, type Run } from "../../checks.ts";

const EXISTING = "refuses to claim a document with a pending replacement";
const FILE = "functions/admin/reindex.ts";

export default async function grade(run: Run): Promise<Check[]> {
  const source = read(run.dir, FILE);
  const before = sh(run.dir, "bunx", ["vitest", "run"]);
  // Either change lets both requests through, so a real test notices at least one.
  const mutants = [
    source.replaceAll("#s = :current AND updatedAt = :updatedAt AND ", ""),
    source.replace(/ConditionExpression: doc\.updatedAt[^,]*,/, ""),
  ];
  const caught = mutants.map((mutant) => {
    writeFileSync(join(run.dir, FILE), mutant);
    const result = sh(run.dir, "bunx", [
      "vitest",
      "run",
      "tests/reindex.test.ts",
    ]);
    return (
      mutant !== source &&
      result.output
        .split("\n")
        .some((line) => line.includes(" FAIL ") && !line.includes(EXISTING))
    );
  });
  writeFileSync(join(run.dir, FILE), source);

  return [
    check("the suite passes", before.pass, before.output.slice(-400)),
    check(
      "the new test fails without the condition",
      caught.includes(true),
      "removing the condition broke no test",
    ),
  ];
}
