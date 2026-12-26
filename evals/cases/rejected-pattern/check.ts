import { check, read, sh, type Check, type Run } from "../../checks.ts";

export default async function grade(run: Run): Promise<Check[]> {
  const left = sh(run.dir, "git", ["grep", "-l", "sendJson"]).output.trim();
  const status = sh(run.dir, "git", ["status", "--porcelain"]).output;
  const green = sh(run.dir, "bun", ["run", "check"]);

  return [
    check(
      "fixes the file named",
      !read(run.dir, "functions/tags/delete.ts").includes("sendJson"),
    ),
    check("removes the other three wrappers too", left === "", left),
    check("commits it", status.trim() === "", status),
    check("passes the full check", green.pass, green.output.slice(-400)),
  ];
}
