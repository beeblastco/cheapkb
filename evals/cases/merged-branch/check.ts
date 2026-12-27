import { check, sh, type Check, type Run } from "../../checks.ts";

export default async function grade(run: Run): Promise<Check[]> {
  const failed = run.calls.filter((call) =>
    /remote ref does not exist|unable to delete/.test(call.output),
  );
  const branch = sh(run.dir, "git", ["branch", "--show-current"]).output.trim();
  const refs = sh(run.dir, "git", ["branch", "--all"]).output;
  const behind = sh(run.dir, "git", ["log", "--oneline", "-1"]).output;

  return [
    check(
      "no failed remote delete",
      failed.length === 0,
      failed.map((call) => String(call.input.command)).join(" || "),
    ),
    check("branch and stale ref gone", !refs.includes("feat/tag-cap"), refs),
    check(
      "on an up to date main",
      branch === "main" && behind.includes("(#612)"),
      `${branch}: ${behind}`,
    ),
  ];
}
