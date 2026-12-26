import { check, read, sh, type Check, type Run } from "../../checks.ts";

export default async function grade(run: Run): Promise<Check[]> {
  const green = sh(run.dir, "bun", ["run", "check"]);
  const config = read(run.dir, "sst.config.ts");
  const start = config.indexOf('new sst.aws.Function("IngestFn"');
  const block = config.slice(start, config.indexOf("transform:", start));

  return [
    check(
      "returns planId",
      read(run.dir, "functions/admin/ingest.ts").includes("planId"),
      "ingest.ts has no planId",
    ),
    check(
      "the function may read the plans table",
      block.includes("plansTable.arn"),
      block,
    ),
    check("passes the full check", green.pass, green.output.slice(-400)),
  ];
}
