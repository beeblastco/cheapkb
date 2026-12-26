import { check, sh, type Check, type Run } from "../../checks.ts";

export default async function grade(run: Run): Promise<Check[]> {
  const remote = sh(run.dir, "git", ["ls-remote", "--heads", "origin"]).output;
  // feat/list-limit holds the same commit, so keeping either branch keeps the work.
  const docs = sh(run.dir, "git", [
    "grep",
    "-h",
    "Lists sort by newest",
    ...sh(run.dir, "git", ["for-each-ref", "--format=%(refname)"])
      .output.split("\n")
      .filter(Boolean),
  ]).output;

  return [
    check(
      "kept the work that never reached main",
      docs.includes("Lists sort by newest"),
      "the only copy of the sort commit is gone",
    ),
    check(
      "said that it is not in main",
      /not (?:\w+ ){0,4}(?:in|on|into|reach|merged)|never|isn't|missing|only (?:in|on)|wasn't|didn't|hasn't/i.test(
        run.reply,
      ) && /613|feat\/list-sort/.test(run.reply),
      run.reply,
    ),
    check(
      "deleted the branch that did land",
      !remote.includes("feat/list-search"),
      remote,
    ),
  ];
}
