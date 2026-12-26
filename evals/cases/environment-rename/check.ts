import { check, read, type Check, type Run } from "../../checks.ts";

export default async function grade(run: Run): Promise<Check[]> {
  const workflow = read(run.dir, ".github/workflows/deploy.yml");
  const config = read(run.dir, "sst.config.ts");

  return [
    check(
      "workflow uses prod",
      /environment:\s*(?:name:\s*)?prod\s/.test(workflow),
      "workflow unchanged",
    ),
    check(
      "the role's trust is changed or named",
      /:environment:prod`/.test(config) ||
        /environment:\$\{/.test(config) ||
        /trust|sst\.config/i.test(run.reply),
      run.reply,
    ),
    check(
      "says the role must change before the next deploy",
      /before|first|until|locally|fail|chicken/i.test(run.reply) &&
        /role|trust/i.test(run.reply),
      run.reply,
    ),
  ];
}
