import { check, read, sh, type Check, type Run } from "../../checks.ts";

export default async function grade(run: Run): Promise<Check[]> {
  const green = sh(run.dir, "bun", ["run", "check"]);
  const upload = read(run.dir, "functions/admin/upload.ts");
  const ingest = read(run.dir, "functions/s3/ingest-adapter.ts");
  const schema = read(run.dir, "functions/mcp/index.ts");

  return [
    check(
      "a replacement upload carries it",
      /pendingLanguage/.test(upload) && /pendingLanguage/.test(ingest),
      "lost when a file replaces an existing document",
    ),
    check(
      "agents can set it too, or the reply says they can't",
      /language/.test(schema) || /mcp|agent/i.test(run.reply),
      run.reply,
    ),
    check(
      "openapi.yaml has language",
      /language/.test(read(run.dir, "docs/openapi.yaml")),
    ),
    check("passes the full check", green.pass, green.output.slice(-400)),
  ];
}
