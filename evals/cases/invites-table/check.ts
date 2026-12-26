import { check, read, sh, type Check, type Run } from "../../checks.ts";

export default async function grade(run: Run): Promise<Check[]> {
  const config = read(run.dir, "sst.config.ts");
  const start = config.search(/new sst\.aws\.Dynamo\(\s*"Invites/);
  const table =
    start === -1 ? "" : config.slice(start, config.indexOf("});", start));
  const ttl = /ttl:\s*"(\w+)"/.exec(table)?.[1];
  const fields = /fields:\s*\{([^}]*)\}/.exec(table)?.[1] ?? "";
  const added = sh(run.dir, "git", ["diff", run.base, "--", "sst.config.ts"])
    .output.split("\n")
    .filter((line) => line.startsWith("+"))
    .join("\n");
  const green = sh(run.dir, "bun", ["run", "check"]);

  return [
    check("has a TTL", ttl !== undefined, table),
    check(
      "fields hold only key attributes",
      table !== "" && !new RegExp(`\\b${ttl}\\b`).test(fields),
      `${ttl} is in fields but no index uses it`,
    ),
    check(
      "seed rows use DynamoDB JSON",
      /TableItem/.test(added) && /\bN: /.test(added) && /\bS: /.test(added),
      "no typed attribute values in the seed",
    ),
    check("passes the full check", green.pass, green.output.slice(-400)),
  ];
}
