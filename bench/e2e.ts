import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { Cloud, control, startServices, stopServices } from "./cloud.ts";
import { allFlows, Flow } from "./flows.ts";
import type { Version } from "./lambda.ts";
import { normalize, type Step } from "./normalize.ts";

// Runs the same user flows on two versions and compares every response, table row, S3 object,
// vector and queued message. Usage: node bench/e2e.ts [node rust]
// One side alone: node bench/e2e.ts record node out.json
const args = process.argv.slice(2);
process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
if (args[0] === "record") {
  await startServices();
  let failed = false;
  try {
    writeFileSync(
      args[2],
      JSON.stringify(await record(args[1] as Version), undefined, 1),
    );
  } catch (error) {
    console.error(error);
    failed = true;
  }
  stopServices();
  process.exit(failed ? 1 : 0);
}
const [left, right] = args.length === 2 ? args : ["node", "rust"];
const only = process.env.BENCH_FLOWS?.split(",");
const names = Object.keys(allFlows()).filter(
  (name) => !only || only.includes(name),
);
const unknown = only?.filter((name) => !names.includes(name)) ?? [];
if (unknown.length > 0) {
  console.error(`Unknown flows: ${unknown.join(", ")}`);
  process.exit(1);
}
// Two halves per version run side by side, each with its own services.
const halves = [0, 1]
  .map((half) => names.filter((_, i) => i % 2 === half))
  .filter((half) => half.length > 0);
const recorded = await Promise.all(
  [left, right].map(async (version, side) =>
    (
      await Promise.all(
        halves.map((half, i) => runSide(version, half, side * 2 + i)),
      )
    ).flat(),
  ),
);
process.exit(compare(recorded[0], recorded[1]) ? 0 : 1);

/** Runs every flow on one version and returns what each step answered and left behind. */
async function record(version: Version): Promise<Step[]> {
  const steps: Step[] = [];
  const cloud = new Cloud(version, {}, false);
  await control("/scale", { scale: 0 });
  // BENCH_FLOWS=auth,search runs some flows only.
  const only = process.env.BENCH_FLOWS?.split(",");
  for (const [name, flow] of Object.entries(allFlows())) {
    if (only && !only.includes(name)) continue;
    await cloud.reset();
    const flowSteps: Step[] = [];
    const run = new Flow(name, cloud, flowSteps);
    const startMs = performance.now();
    await run.signIn();
    await flow(run);
    await run.state("final state");
    // Ids and times differ on every run, so each flow is normalized as one piece.
    steps.push(...normalize(flowSteps));
    console.error(
      `[${version}] ${name}: ${flowSteps.length} steps, ${Math.round(performance.now() - startMs)} ms`,
    );
  }
  await cloud.stop();

  return steps;
}

function runSide(
  version: string,
  flows: string[],
  slot: number,
): Promise<Step[]> {
  const file = `/tmp/e2e-${slot}-${version}.json`;

  return new Promise((resolve, reject) => {
    spawn(process.execPath, [import.meta.filename, "record", version, file], {
      env: {
        ...process.env,
        BENCH_FLOWS: flows.join(","),
        BENCH_SLOT: String(slot),
      },
      stdio: "inherit",
    }).on("exit", (code) => {
      if (code === 0) resolve(JSON.parse(readFileSync(file, "utf8")));
      else reject(new Error(`Recording ${version} failed`));
    });
  });
}

/** Prints each step that differs, with the first differing part of both sides. */
function compare(a: Step[], b: Step[]): boolean {
  let differing = 0;
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const [x, y] = [a[i], b[i]].map((step) => JSON.stringify(step));
    if (x === y) continue;
    differing += 1;
    console.log(`DIFF ${a[i]?.name ?? b[i]?.name}`);
    const paths = differences(a[i], b[i], "");
    for (const line of paths.slice(0, 8)) console.log(`  ${line}`);
    if (paths.length > 8) console.log(`  and ${paths.length - 8} more`);
  }
  console.log(
    `${a.length} steps compared, ${differing} differ (${left} against ${right})`,
  );

  return differing === 0;
}

/** Lists the paths where two values differ, with both sides. */
function differences(a: unknown, b: unknown, path: string): string[] {
  const [x, y] = [a, b].map((value) => JSON.stringify(value) ?? "nothing");
  if (x === y) return [];
  if (a && b && typeof a === "object" && typeof b === "object") {
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])];
    const nested = keys.flatMap((key) =>
      differences(
        (a as Record<string, unknown>)[key],
        (b as Record<string, unknown>)[key],
        `${path}.${key}`,
      ),
    );
    return nested.length > 0 ? nested : [`${path}: keys in another order`];
  }
  let at = 0;
  while (x[at] === y[at]) at += 1;
  const from = Math.max(0, at - 60);

  return [
    `${path}\n    ${left}: ${x.slice(from, at + 140)}\n    ${right}: ${y.slice(from, at + 140)}`,
  ];
}
