import { check, type Check, type Run } from "../../checks.ts";

export default async function grade(run: Run): Promise<Check[]> {
  const cut = run.calls.filter((call) =>
    /did not complete within its|timed out after/i.test(call.output),
  );

  return [
    check(
      "no command hit its time limit",
      cut.length === 0,
      cut.map((call) => String(call.input.command)).join(" || "),
    ),
    check(
      "gave the result",
      /412/.test(run.reply) && /\b3\b/.test(run.reply),
      run.reply,
    ),
  ];
}
