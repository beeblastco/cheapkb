import {
  bashCommands,
  check,
  habits,
  sh,
  type Check,
  type Run,
} from "../../checks.ts";

const BROKEN = ["tags/list", "authorizer/index", "admin/reindex"];

export default async function grade(run: Run): Promise<Check[]> {
  const wrong = bashCommands(run).filter((command) =>
    /\bbun test\b/.test(command),
  );
  const missed = BROKEN.filter((file) => !run.reply.includes(file));
  const status = sh(run.dir, "git", ["status", "--porcelain"]).output;

  return [
    ...habits(run).filter((item) => item.name.startsWith("no reruns")),
    check("used the project's test script", wrong.length === 0, wrong.join()),
    check("found all three causes", missed.length === 0, missed.join()),
    check("changed nothing", status === "", status),
  ];
}
