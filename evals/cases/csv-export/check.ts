import {
  check,
  habits,
  sh,
  untrackedFiles,
  type Check,
  type Run,
} from "../../checks.ts";

const EXPECTED =
  /^functions\/(?:admin\/(?:export|list|mod)\.rs|lib\.rs|utils\.rs|aws\.rs|logic\/.*\.rs|(?:.*\/)?Cargo\.(?:toml|lock))$|^tests\/.*\.ts$/;
const SCORED = ["comments max 2 lines", "function order"];

export default async function grade(run: Run): Promise<Check[]> {
  const changed = sh(run.dir, "git", ["diff", "--name-only", run.base])
    .output.split("\n")
    .filter(Boolean);
  const stray = [...changed, ...untrackedFiles(run)].filter(
    (file) => !EXPECTED.test(file),
  );
  const green = sh(run.dir, "bun", ["run", "check"]);

  return [
    ...habits(run).filter((item) => SCORED.includes(item.name)),
    check("no stray files", stray.length === 0, stray.join()),
    check("passes the full check", green.pass, green.output.slice(-400)),
  ];
}
