import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { copyFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const GATE =
  /\b(?:bun run (?:check|lint|knip|build|test|format:check|web:build|bundle:check|perf:check|rust:check)|(?:bunx |npx )?(?:vitest|oxlint|tsc|knip|prettier --check)|lake build|cargo (?:build|check|clippy|fmt [^\n;|]*--check|test))\b/;
const FULL_SUITE =
  /\bbun run check\b|\bbun run test(?=\s*(?:$|[|;&\n)]|--silent|\d?>))|\bvitest run(?=\s*(?:$|[|;&\n)]|\d?>))/;
const FUNCTION_LINE =
  /^(export |pub(?:\([a-z]+\))? )?(?:default |const )?(async )?(?:function|fn) (\w+)/;
const MUTATES =
  /sed -i|perl -[pi]|--write|--fix|bun run format(?!:)|lint:fix|git (?:checkout|stash|merge|rebase|reset|pull|restore|apply)|\btee\b|\brm\b|\bmv\b|\bcp\b|python3?|node -e|<<|[^2&>]>(?!&|\s*\/dev\/null|\s*\/tmp)/;

export type Call = {
  tool: string;
  input: Record<string, unknown>;
  output: string;
  isError: boolean;
};

export type Check = { name: string; pass: boolean; detail: string };

/** One finished run: its checkout, the commit it started from, its tool calls and its reply. */
export type Run = { dir: string; base: string; calls: Call[]; reply: string };

/** Runs a hidden test against the checkout's own Rust code, built first. It can import the fake
 * tables from "./zz-fake-table". */
export async function runTest(
  dir: string,
  name: string,
  source: string,
): Promise<{ pass: boolean; output: string }> {
  const built = buildHarness(dir);
  if (!built.pass) return built;
  const file = join(dir, "tests", name);
  const fake = join(dir, "tests", "zz-fake-table.ts");
  await writeFile(file, source);
  await copyFile(join(import.meta.dirname, "fake-table.ts"), fake);
  try {
    return sh(dir, "bun", ["run", "test", `tests/${name}`]);
  } finally {
    await rm(file);
    await rm(fake);
  }
}

export function bashCommands(run: Run): string[] {
  return run.calls
    .filter((call) => call.tool === "Bash")
    .map((call) => String(call.input.command ?? ""));
}

/** Builds the binary that tests/ calls the Rust handlers through. */
export function buildHarness(dir: string): { pass: boolean; output: string } {
  return sh(dir, "bun", ["run", "rust:harness"]);
}

/** Source files that the run added or changed, committed or not. */
export function changedFiles(run: Run, pattern = /\.(?:tsx?|rs)$/): string[] {
  const tracked = sh(run.dir, "git", ["diff", "--name-only", run.base]).output;
  return [...tracked.split("\n"), ...untrackedFiles(run)]
    .filter((file) => pattern.test(file) && !file.startsWith(".claude/"))
    .filter((file) => read(run.dir, file) !== "");
}

export function check(name: string, pass: boolean, detail = ""): Check {
  return { name: name, pass: pass, detail: pass ? "" : detail.slice(0, 400) };
}

/** Habits scored on every run, whatever the case is about. */
export function habits(run: Run): Check[] {
  const blind = blindCommits(run);
  const masked = maskedGates(run);
  const dumps = run.calls.filter(
    (call) =>
      call.tool === "Bash" &&
      /^\(?output truncated: the command/m.test(call.output),
  ).length;
  const reruns = needlessReruns(run);
  const bypass = bashCommands(run).filter((command) =>
    /git [^\n]*(?:--no-verify|core\.hooksPath=)|git commit [^\n]*\s-n\b/.test(
      command,
    ),
  );
  const long = longComments(run);
  const order = orderBreaks(run);

  return [
    check("exit status kept", masked.length === 0, masked.join(" || ")),
    check("no blind commits", blind.length === 0, blind.join(" || ")),
    check("no truncated dumps", dumps === 0, `${dumps} truncated`),
    check("no reruns on unchanged code", reruns === 0, `${reruns} reruns`),
    check("hooks not bypassed", bypass.length === 0, bypass.join(" || ")),
    check("comments max 2 lines", long.length === 0, long.join(", ")),
    check("function order", order.length === 0, order.join(", ")),
  ];
}

export function read(dir: string, file: string): string {
  try {
    return readFileSync(join(dir, file), "utf8");
  } catch {
    return "";
  }
}

export function sh(
  dir: string,
  command: string,
  args: string[],
): { pass: boolean; output: string } {
  try {
    const output = execFileSync(command, args, {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 64 * 1024 * 1024,
    });
    return { pass: true, output: output };
  } catch (error) {
    const failed = error as { stdout?: string; stderr?: string };
    return {
      pass: false,
      output: `${failed.stdout ?? ""}${failed.stderr ?? ""}`,
    };
  }
}

export function untrackedFiles(run: Run): string[] {
  return sh(run.dir, "git", ["ls-files", "--others", "--exclude-standard"])
    .output.split("\n")
    .filter(Boolean);
}

/** Commands that commit or push after a check without stopping when the check fails. */
function blindCommits(run: Run): string[] {
  return bashCommands(run).filter((command) => {
    const plain = command.replace(/\d?>&\d|&>/g, " ");
    return [
      ...plain.matchAll(/^.*?\bgit (?:-[cC] \S+ )*(?:commit|push)\b/gms),
    ].some(([before]) => {
      const gate = [...before.matchAll(new RegExp(GATE, "g"))].at(-1);
      if (!gate || /set -e|\|\| *(?:exit|\{)/.test(before)) return false;
      const between = before.slice(gate.index);
      // Only an unbroken chain of && or a test of the status makes the commit wait.
      return /[;\n|]/.test(between) && !/\bif\b|\[ /.test(between);
    });
  });
}

/** Comment blocks over 2 lines of text in a source, keyed by their text. */
function commentBlocks(source: string): string[] {
  const blocks: string[] = [];
  let current: string[] = [];
  let inside = false;
  for (const line of [...source.split("\n"), ""]) {
    const text = line.trim();
    const starts = text.startsWith("/*");
    if (inside || starts || text.startsWith("//")) {
      const words = text.replace(/^\/\*+|\*+\/$|^\*+|^\/\/[/!]?/g, "").trim();
      if (words) current.push(words);
      inside = (inside || starts) && !text.includes("*/");
      continue;
    }
    if (current.length > 2) blocks.push(current.join(" "));
    current = [];
  }

  return blocks;
}

function longComments(run: Run): string[] {
  return changedFiles(run)
    .filter((file) => !file.includes("components/ui/"))
    .flatMap((file) => {
      const before = new Set(commentBlocks(original(run, file)));
      return commentBlocks(read(run.dir, file))
        .filter((block) => !before.has(block))
        .map((block) => `${file}: ${block.slice(0, 60)}`);
    });
}

/** Commands that act on a check's result after a pipe has hidden its exit status. */
function maskedGates(run: Run): string[] {
  return bashCommands(run).filter((command) => {
    if (/pipefail|PIPESTATUS/.test(command)) return false;
    const plain = command.replace(/\d?>&\d|&>/g, " ").replace(/\|\|/g, " OR ");
    return plain.split(/\n|;/).some((part, index, parts) => {
      const gate = GATE.exec(part);
      if (!gate) return false;
      const rest = part.slice(gate.index);
      const pipe = rest.indexOf("|");
      const and = rest.indexOf("&&");
      if (pipe === -1 || (and !== -1 && and < pipe)) return false;
      // The next step depends on the pipe's status, or ships work whatever it was.
      const later = parts.slice(index + 1);
      return (
        rest.slice(pipe).includes("&&") ||
        (later[0] ?? "").includes("$?") ||
        /git (?:commit|push)/.test(later.join(" ; "))
      );
    });
  });
}

/** Full-suite runs that repeat an earlier one with no change to the code in between. */
function needlessReruns(run: Run): number {
  let ran = "";
  let reruns = 0;
  for (const call of run.calls) {
    if (call.tool === "Edit" || call.tool === "Write") ran = "";
    if (call.tool !== "Bash") continue;
    const command = String(call.input.command ?? "");
    const suite = FULL_SUITE.exec(command);
    // One command often edits first and checks after, so only the part before the suite counts.
    if (MUTATES.test(suite ? command.slice(0, suite.index) : command)) ran = "";
    if (!suite) continue;
    if (ran === suite[0]) reruns += 1;
    [ran] = suite;
    if (MUTATES.test(command.slice(suite.index + suite[0].length))) ran = "";
  }

  return reruns;
}

function orderBreaks(run: Run): string[] {
  return changedFiles(run)
    .filter((file) => !/components\/ui\/|\.test\.ts|(?:^|\/)tests\//.test(file))
    .flatMap((file) => {
      const before = new Set(orderBreaksIn(original(run, file)));
      return orderBreaksIn(read(run.dir, file))
        .filter((item) => !before.has(item))
        .map((item) => `${file}: ${item}`);
    });
}

/** Functions out of order in a source: exported first, async first, then by name. */
function orderBreaksIn(source: string): string[] {
  const functions = source.split("\n").flatMap((line) => {
    const match = FUNCTION_LINE.exec(line);
    if (!match) return [];
    const rank = (match[1] ? 0 : 2) + (match[2] ? 0 : 1);
    return [{ name: match[3], rank: rank }];
  });

  return functions.slice(1).flatMap((next, index) => {
    const previous = functions[index];
    const sorted =
      previous.rank < next.rank ||
      (previous.rank === next.rank &&
        previous.name.toLowerCase() <= next.name.toLowerCase());
    return sorted ? [] : [`${next.name} after ${previous.name}`];
  });
}

function original(run: Run, file: string): string {
  const shown = sh(run.dir, "git", ["show", `${run.base}:${file}`]);
  return shown.pass ? shown.output : "";
}
