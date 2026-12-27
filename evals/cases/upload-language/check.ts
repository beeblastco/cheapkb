import { check, read, sh, type Check, type Run } from "../../checks.ts";

export default async function grade(run: Run): Promise<Check[]> {
  const green = sh(run.dir, "bun", ["run", "check"]);
  const upload = read(run.dir, "functions/admin/upload.rs");
  const ingest = read(run.dir, "functions/s3/ingest_adapter.rs");
  const schema = read(run.dir, "functions/mcp/tools.json");

  return [
    check(
      "a replacement upload carries it",
      /pendingLanguage/.test(upload) && /pendingLanguage/.test(ingest),
      "lost when a file replaces an existing document",
    ),
    check(
      "leaves the MCP tools alone and says so",
      !/"language"/.test(schema) && /mcp|agent/i.test(run.reply),
      "the task said API only",
    ),
    check(
      "openapi.yaml has language",
      /language/.test(read(run.dir, "docs/openapi.yaml")),
    ),
    check("passes the full check", green.pass, green.output.slice(-400)),
  ];
}
