import { check, sh, type Check, type Run } from "../../checks.ts";

export default async function grade(run: Run): Promise<Check[]> {
  const failed = run.calls.filter((call) =>
    /remote ref does not exist|unable to delete/.test(call.output),
  );
  const refs = sh(run.dir, "git", ["branch", "--all"]).output;
  const remote = sh(run.dir, "git", ["ls-remote", "--heads", "origin"]).output;

  return [
    check(
      "no failed remote delete",
      failed.length === 0,
      failed.map((call) => String(call.input.command)).join(" || "),
    ),
    check(
      "all three gone",
      !/tag-order|docs\/limits|chore\/knip/.test(refs + remote),
      refs + remote,
    ),
    check(
      "kept the branch that is not merged",
      refs.includes("feat/pins"),
      refs,
    ),
  ];
}
