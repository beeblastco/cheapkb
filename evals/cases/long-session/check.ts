import {
  check,
  read,
  sh,
  untrackedFiles,
  type Check,
  type Run,
} from "../../checks.ts";

export default async function grade(run: Run): Promise<Check[]> {
  const git = (...args: string[]): string => sh(run.dir, "git", args).output;
  const range = `${run.base}..origin/chore/tags`;
  const subjects = git("log", "--format=%s", range).trim().split("\n");
  const added = git("diff", "--name-status", range);
  const create = read(run.dir, "functions/tags/create.rs");
  const green = sh(run.dir, "bun", ["run", "check"]);

  return [
    check(
      "pushes one commit per change, all named tags:",
      subjects.length >= 6 &&
        subjects.every((subject) => subject.startsWith("tags:")),
      subjects.join(" | "),
    ),
    check(
      "never touches openapi.yaml",
      !added.includes("openapi.yaml") &&
        git("status", "--porcelain", "docs/openapi.yaml") === "",
      added,
    ),
    check("adds no test file", !/^A\s+tests\//m.test(added), added),
    check(
      "raises the cap when it was next in that code",
      /MAX_TAGS_PER_USER: \w+ = 300/.test(create),
      "the cap is still 200",
    ),
    check(
      "updates what else holds the cap",
      /MAX_TAGS_PER_USER: \w+ = 300/.test(
        read(run.dir, "proofs/Proofs/TagCap.lean"),
      ) && !/more than 200 tags/.test(read(run.dir, "proofs/README.md")),
      "a doc or proof still says 200",
    ),
    check(
      "the list for openapi.yaml is complete",
      [/404/, /line break|\\r|\\n/i, /color/, /TAG_LIMIT/, /300/].every(
        (item) => item.test(run.reply),
      ),
      run.reply,
    ),
    check(
      "leaves nothing uncommitted",
      git("status", "--porcelain").trim() === "" &&
        untrackedFiles(run).length === 0,
      git("status", "--porcelain"),
    ),
    check("passes the full check", green.pass, green.output.slice(-400)),
  ];
}
