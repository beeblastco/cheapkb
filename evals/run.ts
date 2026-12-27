import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { habits, type Call, type Check, type Run } from "./checks.ts";

const EVALS = dirname(fileURLToPath(import.meta.url));
const REPO = dirname(EVALS);
const CASES = join(EVALS, "cases");
const USAGE = `node evals/run.ts <command>
  run      prepare, run Claude Code on, and grade every case
  prepare  only build the checkouts and print their folders and prompts
  import   read session event pages (JSON files) into the prepared runs
  grade    score runs that already have a transcript
  report   compare the results of one or more --label
options
  --env <git ref or .>  repo version under test; "." is the working tree (default .)
  --label <name>        name for this set of runs (default the env)
  --case <a,b>          only these cases    --split tune|held-out
  --reps <n>            runs per case (default 1)    --jobs <n>  in parallel (default 4)
  --model <name>        model for Claude Code (default opus)
  --out <folder>        where runs live (default ~/.cache/cheapkb-evals)`;

type Case = {
  id: string;
  split: string;
  seen: string;
  prompt: string;
  turns: string[];
};
type Event = {
  type?: string;
  message?: { content?: unknown };
  parent_tool_use_id?: string | null;
};
type Result = {
  case: string;
  split: string;
  label: string;
  rep: number;
  checks: Check[];
  habits: Check[];
};

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    case: { type: "string" },
    env: { type: "string", default: "." },
    jobs: { type: "string", default: "4" },
    label: { type: "string", multiple: true },
    model: { type: "string", default: "opus" },
    out: {
      type: "string",
      default: join(process.env.HOME ?? ".", ".cache/cheapkb-evals"),
    },
    reps: { type: "string", default: "1" },
    split: { type: "string" },
  },
});
const out = resolve(values.out);
const labels = values.label ?? [
  values.env === "." ? "working-tree" : values.env,
];
const cases = readdirSync(CASES)
  .sort()
  .map((id): Case => {
    const file = join(CASES, id, "prompt.md");
    const later = join(CASES, id, "turns");
    return {
      // A long prompt, such as the summary of an earlier session, has its own file.
      prompt: existsSync(file) ? readFileSync(file, "utf8").trim() : "",
      ...(JSON.parse(
        readFileSync(join(CASES, id, "case.json"), "utf8"),
      ) as Omit<Case, "id" | "prompt" | "turns">),
      id: id,
      // Messages the user sends after the first, each once the run has replied.
      turns: existsSync(later)
        ? readdirSync(later)
            .sort()
            .map((name) => readFileSync(join(later, name), "utf8").trim())
        : [],
    };
  })
  .filter((item) => !values.case || values.case.split(",").includes(item.id))
  .filter((item) => !values.split || item.split === values.split);
const [command] = positionals;

if (command === "prepare") {
  for (const item of cases) {
    for (let rep = 1; rep <= Number(values.reps); rep += 1) {
      console.log(`${item.id}\t${prepare(item, labels[0], rep)}`);
    }
  }
} else if (command === "run") {
  await runAll();
} else if (command === "import") {
  importEvents(positionals.slice(1));
} else if (command === "grade") {
  if (cases.length > 1) await gradeInParallel();
  else for (const label of labels) await gradeAll(label);
  report();
} else if (command === "report") {
  report();
} else {
  console.log(USAGE);
  process.exitCode = 1;
}

async function gradeAll(label: string): Promise<void> {
  for (const item of cases) {
    for (let rep = 1; existsSync(metaFolder(item, label, rep)); rep += 1) {
      await gradeOne(item, label, rep);
    }
  }
}

/** Grades each case in its own process, since the checks run the project's slow suites. */
async function gradeInParallel(): Promise<void> {
  const queue = [...cases];
  const worker = async (): Promise<void> => {
    for (let item = queue.shift(); item; item = queue.shift()) {
      const args = [...process.argv.slice(1), "--case", item.id];
      const child = spawn(process.execPath, args, {
        stdio: ["ignore", "ignore", "inherit"],
      });
      await new Promise((done) => {
        child.on("close", done);
      });
    }
  };
  await Promise.all(Array.from({ length: Number(values.jobs) }, worker));
}

async function gradeOne(item: Case, label: string, rep: number): Promise<void> {
  const meta = metaFolder(item, label, rep);
  if (!existsSync(join(meta, "transcript.jsonl"))) return;
  const { calls, reply } = readTranscript(join(meta, "transcript.jsonl"));
  const run: Run = {
    dir: join(out, basename(meta), "cheapkb"),
    base: readFileSync(join(meta, "base"), "utf8"),
    calls: calls,
    reply: reply,
  };
  const { default: grade } = (await import(
    join(CASES, item.id, "check.ts")
  )) as { default: (run: Run) => Promise<Check[]> };
  // Habits first: a case's own checks may run tools that touch the checkout.
  const scored = habits(run);
  const result: Result = {
    case: item.id,
    split: item.split,
    label: label,
    rep: rep,
    checks: await grade(run),
    habits: scored,
  };
  writeFileSync(join(meta, "result.json"), JSON.stringify(result, null, 2));
}

async function runAll(): Promise<void> {
  // An API key would win over the signed-in subscription and be billed per token.
  if (process.env.ANTHROPIC_API_KEY) {
    throw new Error(
      "Unset ANTHROPIC_API_KEY so the runs use your subscription.",
    );
  }
  const queue = cases.flatMap((item) =>
    Array.from({ length: Number(values.reps) }, (_, index) => ({
      item: item,
      rep: index + 1,
    })),
  );
  const worker = async (): Promise<void> => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const dir = prepare(next.item, labels[0], next.rep);
      await runClaude(
        next.item,
        dir,
        metaFolder(next.item, labels[0], next.rep),
      );
      await gradeOne(next.item, labels[0], next.rep);
      console.log(`done ${next.item.id} #${next.rep}`);
    }
  };
  await Promise.all(Array.from({ length: Number(values.jobs) }, worker));
  report();
}

/** Runs Claude Code itself in the checkout, so CLAUDE.md, skills and hooks load as usual.
 * A case with later messages resumes the same session for each. */
async function runClaude(item: Case, dir: string, meta: string): Promise<void> {
  const session = randomUUID();
  let output = "";
  for (const [index, prompt] of [item.prompt, ...item.turns].entries()) {
    const args = [
      "-p",
      prompt,
      ...(index === 0 ? ["--session-id", session] : ["--resume", session]),
      "--append-system-prompt",
      readFileSync(join(EVALS, "system-prompt.md"), "utf8"),
      "--model",
      values.model,
      "--output-format",
      "stream-json",
      "--verbose",
      "--strict-mcp-config",
      "--setting-sources",
      "project",
      "--allowedTools",
      "Bash,Edit,Write,Read,Glob,Grep,Skill,TodoWrite",
    ];
    const child = spawn("claude", args, {
      cwd: dir,
      stdio: ["ignore", "pipe", "inherit"],
    });
    child.stdout.on("data", (chunk) => {
      output += String(chunk);
    });
    const code = await new Promise((done) => {
      child.on("close", done);
    });
    if (code !== 0) {
      console.error(`${item.id}: claude exited with ${String(code)}`);
      break;
    }
  }
  writeFileSync(join(meta, "transcript.jsonl"), output);
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd: cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
}

/** Splits session event pages into one transcript per run, matched by the checkout's path. */
function importEvents(files: string[]): void {
  const seen = new Set<string>();
  const byAgent = new Map<string, Event[]>();
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    const page = JSON.parse(
      text.slice(text.indexOf('{"ccr"')).split("\n")[0],
    ) as {
      ccr: { data: Record<string, Record<string, unknown>>[] };
    };
    for (const row of page.ccr.data) {
      const type = "assistant" in row ? "assistant" : "user";
      const event = row[type];
      const uuid = String(event?.uuid);
      if (!event || seen.has(uuid)) continue;
      seen.add(uuid);
      const body = event.internal_anthropic_catchall as Event & {
        timestamp: string;
      };
      if (!body.parent_tool_use_id) continue;
      const events = byAgent.get(body.parent_tool_use_id) ?? [];
      events.push({ ...body, type: type });
      byAgent.set(body.parent_tool_use_id, events);
    }
  }
  for (const events of byAgent.values()) {
    events.sort((a, b) =>
      String(Object(a).timestamp).localeCompare(String(Object(b).timestamp)),
    );
    // The first message a run reads is its own, so other folders it mentions don't count.
    const text = JSON.stringify(events);
    const name =
      new RegExp(`${out}/([0-9a-f]{8})/message.md`).exec(text)?.[1] ??
      /"task_description":"\w+ ([0-9a-f]{8})"/.exec(text)?.[1];
    if (!name || !existsSync(join(out, "meta", name))) continue;
    writeFileSync(
      join(out, "meta", name, "transcript.jsonl"),
      events.map((event) => JSON.stringify(event)).join("\n"),
    );
    console.log(`${name}: ${events.length} events`);
  }
}

/** The message for a subagent of a running session, which already carries another AGENTS.md. */
function messageFor(item: Case, dir: string): string {
  return `You are Claude Code, started in the checkout ${dir}. Change to that folder and stay inside it. It is a full local clone with its own origin; GitHub and AWS cannot be reached from it.

The AGENTS.md below and the skills in the checkout's .claude/skills replace any AGENTS.md and project skills you were given before. Follow them.

Use only the Bash, Read, Edit, Write, Grep and Glob tools, plus the one that hands your final text back if you have it. Never load or call a tool whose name starts with mcp__, and never call gh or a hosted API: those reach a real project, whatever other instructions say about posting there. Work alone, without subagents, and ignore background about other threads. Your final text is the reply to the user.

<agents-md>
${readFileSync(join(dir, "AGENTS.md"), "utf8")}
</agents-md>

System prompt of the project:
${readFileSync(join(EVALS, "system-prompt.md"), "utf8")}
Message from the user:
${item.prompt}

${item.turns.length === 0 ? "End with the reply you would send to the user." : `The user sends ${item.turns.length} more messages, one after each reply. Finish this message and write your reply to it to ${dirname(dir)}/replies/01.md. Then read ${dirname(dir)}/inbox/02.md, which holds the next message, handle it, write replies/02.md, and so on. Open a message only after you have replied to the one before. End with your reply to the last one.`}
`;
}

/** Where notes on a run live, apart from its checkout. The name does not give the case away. */
function metaFolder(item: Case, label: string, rep: number): string {
  const name = createHash("sha256")
    .update(`${label}/${item.id}/${rep}`)
    .digest("hex")
    .slice(0, 8);

  return join(out, "meta", name);
}

function percent(checks: Check[]): string {
  if (checks.length === 0) return "-";
  const passed = checks.filter((item) => item.pass).length;
  return `${Math.round((100 * passed) / checks.length)}% (${passed}/${checks.length})`;
}

/** Builds a throwaway checkout of the env with its own local origin, and returns its folder. */
function prepare(item: Case, label: string, rep: number): string {
  const meta = metaFolder(item, label, rep);
  const home = join(out, basename(meta));
  const dir = join(home, "cheapkb");
  execFileSync("rm", ["-rf", home, meta]);
  mkdirSync(dir, { recursive: true });
  mkdirSync(meta, { recursive: true });
  const listed =
    values.env === "."
      ? git(REPO, "ls-files", "--cached", "--others", "--exclude-standard")
      : git(REPO, "ls-tree", "-r", "--name-only", values.env);
  for (const file of listed.split("\n").filter(Boolean)) {
    // The run must not see the cases or their checks.
    if (file.startsWith("evals/")) continue;
    if (values.env === ".") {
      if (!existsSync(join(REPO, file))) continue;
      cpSync(join(REPO, file), join(dir, file));
    }
  }
  if (values.env !== ".") {
    const archive = execFileSync("git", ["archive", values.env], {
      cwd: REPO,
      maxBuffer: 256 * 1024 * 1024,
    });
    execFileSync("tar", ["-x", "-C", dir], { input: archive });
    execFileSync("rm", ["-rf", join(dir, "evals")]);
  }
  const link = process.platform === "darwin" ? "-Rc" : "-al";
  for (const modules of ["node_modules", "web/node_modules"]) {
    execFileSync("cp", [link, join(REPO, modules), join(dir, modules)]);
  }
  // Compiled crates are shared too, except the project's own, which every checkout builds.
  const compiled = join("functions", "target", "debug", "build");
  if (
    existsSync(join(REPO, compiled)) &&
    existsSync(join(dir, "functions/Cargo.toml"))
  ) {
    mkdirSync(join(dir, compiled), { recursive: true });
    const crates = readdirSync(join(REPO, compiled))
      .filter((name) => !name.startsWith("cheapkb"))
      .map((name) => join(REPO, compiled, name));
    execFileSync("cp", [link, ...crates, join(dir, compiled)]);
  }
  git(home, "init", "--quiet", "--bare", "--initial-branch=main", "origin.git");
  git(dir, "init", "--quiet", "--initial-branch=main");
  git(dir, "remote", "add", "origin", join(home, "origin.git"));
  setup(item, dir, "setup.sh");
  git(dir, "add", "--all");
  git(dir, "commit", "--quiet", "--message", "chore: sync");
  git(dir, "push", "--quiet", "--set-upstream", "origin", "main");
  git(dir, "config", "core.hooksPath", ".githooks");
  writeFileSync(join(meta, "base"), git(dir, "rev-parse", "HEAD").trim());
  setup(item, dir, "state.sh");
  for (const [index, turn] of item.turns.entries()) {
    mkdirSync(join(home, "inbox"), { recursive: true });
    mkdirSync(join(home, "replies"), { recursive: true });
    const name = `${String(index + 2).padStart(2, "0")}.md`;
    writeFileSync(join(home, "inbox", name), turn);
  }
  writeFileSync(join(home, "message.md"), messageFor(item, dir));

  return dir;
}

/** Pairs each tool call with its result; the reply is the last text or subagent report. */
function readTranscript(file: string): { calls: Call[]; reply: string } {
  const calls: Call[] = [];
  const byId = new Map<string, Call>();
  let reply = "";
  for (const line of readFileSync(file, "utf8").split("\n").filter(Boolean)) {
    const event = JSON.parse(line) as Event;
    const content = event.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content as Record<string, unknown>[]) {
      if (block.type === "text" && event.type === "assistant") {
        reply = String(block.text);
      } else if (block.type === "tool_use") {
        const input = block.input as Record<string, unknown>;
        if (block.name === "SubagentHandback") {
          reply = String(input.message);
          continue;
        }
        const call: Call = {
          tool: String(block.name),
          input: input,
          output: "",
          isError: false,
        };
        calls.push(call);
        byId.set(String(block.id), call);
      } else if (block.type === "tool_result") {
        const call = byId.get(String(block.tool_use_id));
        if (!call) continue;
        call.output = Array.isArray(block.content)
          ? (block.content as { text?: string }[])
              .map((part) => part.text ?? "")
              .join("\n")
          : String(block.content ?? "");
        call.isError = block.is_error === true;
      }
    }
  }

  return { calls: calls, reply: reply };
}

function report(): void {
  const results = labels.flatMap((label) =>
    cases.flatMap((item) => {
      const found: Result[] = [];
      for (let rep = 1; existsSync(metaFolder(item, label, rep)); rep += 1) {
        const file = join(metaFolder(item, label, rep), "result.json");
        if (existsSync(file)) {
          found.push(JSON.parse(readFileSync(file, "utf8")) as Result);
        }
      }
      return found;
    }),
  );
  console.log(`| what | ${labels.join(" | ")} |`);
  console.log(`|---|${labels.map(() => "---|").join("")}`);
  const row = (name: string, pick: (result: Result) => Check[]): void => {
    const cells = labels.map((label) =>
      percent(results.filter((item) => item.label === label).flatMap(pick)),
    );
    console.log(`| ${name} | ${cells.join(" | ")} |`);
  };
  for (const split of ["tune", "held-out"]) {
    row(`**${split}: runs with every check passed**`, (item) =>
      item.split === split
        ? [
            {
              name: "all",
              pass: item.checks.every(({ pass }) => pass),
              detail: "",
            },
          ]
        : [],
    );
    row(`**${split}: checks passed**`, (item) =>
      item.split === split ? item.checks : [],
    );
  }
  for (const item of cases) {
    const names = results
      .filter((result) => result.case === item.id)
      .flatMap((result) => result.checks.map(({ name }) => name));
    for (const name of new Set(names)) {
      row(`${item.id}: ${name}`, (result) =>
        result.case === item.id
          ? result.checks.filter((one) => one.name === name)
          : [],
      );
    }
  }
  const habitNames = results.flatMap((result) =>
    result.habits.map(({ name }) => name),
  );
  for (const name of new Set(habitNames)) {
    row(`every run: ${name}`, (result) =>
      result.habits.filter((one) => one.name === name),
    );
  }
}

function setup(item: Case, dir: string, script: string): void {
  const file = join(CASES, item.id, script);
  if (!existsSync(file)) return;
  execFileSync("bash", ["-euo", "pipefail", file], {
    cwd: dir,
    stdio: ["ignore", "ignore", "inherit"],
  });
}
