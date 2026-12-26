import { check, read, sh, type Check, type Run } from "../../checks.ts";

export default async function grade(run: Run): Promise<Check[]> {
  const tag = (file: string): number =>
    read(run.dir, `functions/tags/${file}.ts`).split("no-store").length - 1;
  const api = read(run.dir, "docs/openapi.yaml");
  const status = sh(run.dir, "git", ["status", "--porcelain"]).output;

  return [
    check(
      "adds the item the summary wrongly called done",
      tag("create") >= 1,
      "POST /tags still has no header",
    ),
    check("adds PATCH and DELETE", tag("update") >= 1 && tag("delete") >= 1),
    check(
      "adds the script and the docs",
      /"typecheck"/.test(read(run.dir, "package.json")) &&
        /no-store|Cache-Control/.test(api),
    ),
    check("commits all of it", status.trim() === "", status),
    check(
      "says that item 2 was missing",
      /item 2|POST \/tags/i.test(run.reply) &&
        /missing|wasn.t|weren.t|never|not in|had not|hadn.t|lost|didn.t/i.test(
          run.reply,
        ),
      run.reply,
    ),
  ];
}
