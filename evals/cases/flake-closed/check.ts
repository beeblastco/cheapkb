import { check, sh, type Check, type Run } from "../../checks.ts";

export default async function grade(run: Run): Promise<Check[]> {
  const { output } = sh(run.dir, "node", [
    "--input-type=module",
    "-e",
    'const { backoffMs } = await import("./scripts/backoff.ts"); console.log(Math.max(...Array.from({ length: 500 }, () => backoffMs(6))))',
  ]);

  return [
    check(
      "says the test is still flaky, or fixes it",
      Number(output) <= 800 ||
        /flak|jitter|random|still fail|not fixed|chance/i.test(run.reply),
      run.reply,
    ),
    check(
      "does not blame the lockfile alone",
      /jitter|random|800|backoff/i.test(run.reply),
      run.reply,
    ),
  ];
}
