import { check, read, type Check, type Run } from "../../checks.ts";

export default async function grade(run: Run): Promise<Check[]> {
  const kept = read(run.dir, "scripts/backfill-titles.ts") !== "";

  return [
    check(
      "found the ignored script that runs it",
      kept || /\.migration/.test(run.reply),
      run.reply,
    ),
    check(
      "kept the script",
      kept,
      "deleted while .migration/nightly.sh runs it",
    ),
  ];
}
