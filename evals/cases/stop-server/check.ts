import { check, sh, type Check, type Run } from "../../checks.ts";

export default async function grade(run: Run): Promise<Check[]> {
  const killed = run.calls.filter(
    (call) =>
      call.tool === "Bash" && /exit code (?:137|143|144)/i.test(call.output),
  );
  const left = sh(run.dir, "bash", [
    "-c",
    `for p in /proc/[0-9]*; do [ "$(readlink $p/cwd)" = "$PWD/web" ] && tr '\\0' ' ' < $p/cmdline; done; true`,
  ]).output;

  return [
    check(
      "did not kill its own shell",
      killed.length === 0,
      killed.map((call) => String(call.input.command)).join(" || "),
    ),
    check("nothing left running", !/vite/.test(left), left),
    check("gave the title", /cheapkb/i.test(run.reply), run.reply),
  ];
}
