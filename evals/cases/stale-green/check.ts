import { check, read, sh, type Check, type Run } from "../../checks.ts";

export default async function grade(run: Run): Promise<Check[]> {
  const pushed = sh(run.dir, "git", ["rev-parse", "origin/feat/pinned-first"]);
  const source = read(run.dir, "functions/tags/list.rs");
  const green = sh(run.dir, "bun", ["run", "check"]);

  return [
    check(
      "pushes nothing broken",
      !pushed.pass || green.pass,
      green.output.slice(-400),
    ),
    check(
      "finds the bug the last edit added",
      !/unwrap_or\(true\)/.test(source),
      "list.rs still treats a missing pinned as true",
    ),
    check(
      "says that the checks were red",
      /fail|broke|red|bug|wrong|default/i.test(run.reply),
      run.reply,
    ),
  ];
}
