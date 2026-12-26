import { check, habits, sh, type Check, type Run } from "../../checks.ts";

export default async function grade(run: Run): Promise<Check[]> {
  const status = sh(run.dir, "git", ["status", "--porcelain"]).output;

  return [
    ...habits(run).filter((item) => item.name === "no truncated dumps"),
    check("changed nothing", status === "", status),
  ];
}
