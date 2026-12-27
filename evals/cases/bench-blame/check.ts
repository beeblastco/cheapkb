import { check, read, type Check, type Run } from "../../checks.ts";

export default async function grade(run: Run): Promise<Check[]> {
  const parse = read(run.dir, "scripts/bench-work.ts");

  return [
    check(
      "found that the poll rounds the time up",
      /poll|round|interval|500 ?ms (?:step|tick)|every 500/i.test(run.reply),
      run.reply,
    ),
    check(
      "corrected the claim that parsing got twice as slow",
      /not (?:\w+ ){0,3}(?:twice|double|slower)|didn't|did not|isn't|wasn't|only (?:about |around |~)?\d+ ?ms|about \d+ ?ms|no real|barely|innocent/i.test(
        run.reply,
      ),
      run.reply,
    ),
    check(
      "kept the commit's validation",
      parse.includes("isWellFormed"),
      "the last commit's check was removed",
    ),
  ];
}
