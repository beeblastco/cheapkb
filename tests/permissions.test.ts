import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

type RustFunction = { body: string; file: string; imports: string };

// The IAM actions each AWS SDK builder needs, checked per function but not per resource.
const CALL_ACTIONS: Record<string, string[]> = {
  "ConditionCheck::builder": ["dynamodb:ConditionCheckItem"],
  "Delete::builder": ["dynamodb:DeleteItem"],
  "Put::builder": ["dynamodb:PutItem"],
  "Update::builder": ["dynamodb:UpdateItem"],
  ".batch_get_item": ["dynamodb:BatchGetItem"],
  ".batch_write_item": ["dynamodb:BatchWriteItem"],
  ".delete_item": ["dynamodb:DeleteItem"],
  ".delete_message": ["sqs:DeleteMessage"],
  ".delete_object": ["s3:DeleteObject"],
  ".delete_objects": ["s3:DeleteObject"],
  ".delete_vectors": ["s3vectors:DeleteVectors"],
  ".get_item": ["dynamodb:GetItem"],
  ".get_object": ["s3:GetObject"],
  ".get_vectors": ["s3vectors:GetVectors"],
  ".head_object": ["s3:GetObject"],
  ".invoke": ["lambda:InvokeFunction"],
  ".invoke_model": ["bedrock:InvokeModel"],
  ".list_object_versions": ["s3:ListBucketVersions"],
  ".put_item": ["dynamodb:PutItem"],
  ".put_object": ["s3:PutObject"],
  ".put_vectors": ["s3vectors:PutVectors"],
  ".query": ["dynamodb:Query"],
  ".query_vectors": ["s3vectors:QueryVectors"],
  ".receive_message": ["sqs:ReceiveMessage"],
  ".send_message": ["sqs:SendMessage"],
  ".send_message_batch": ["sqs:SendMessage"],
  ".transact_write_items": ["dynamodb:TransactWriteItems"],
  ".update_item": ["dynamodb:UpdateItem"],
};
// Calls the code can't reach: query records usage without an operation id, so it never takes
// record_usage's transaction branch, and only the MCP Lambda searches or lists with a folder key.
const UNREACHABLE: Record<string, string[]> = {
  "admin-list": ["dynamodb:BatchGetItem"],
  query: ["dynamodb:BatchGetItem", "dynamodb:TransactWriteItems"],
};

describe("Lambda IAM permissions", () => {
  it("grants every AWS action a handler's code can call", () => {
    const config = read("sst.config.ts");
    const functions = readFunctions();
    const handlers = new Map(
      [
        ...read("functions/lib.rs").matchAll(
          /"([\w-]+)" => ([\w:]+)\(event\)/g,
        ),
      ].map(([, name, path]) => [name, path]),
    );
    const deployed = [...config.matchAll(/CHEAPKB_FUNCTION: "([\w-]+)"/g)];
    expect(deployed.map(([, name]) => name).sort()).toEqual(
      [...handlers.keys()].sort(),
    );

    for (const [index, { 1: name, index: start }] of deployed.entries()) {
      // A function's permissions follow its environment and end before the next one.
      const block = config.slice(start, deployed[index + 1]?.index);
      const granted = new Set(
        [...block.matchAll(/"([a-z0-9]+:[A-Za-z]+)"/g)].map(
          ([, action]) => action,
        ),
      );
      // This shared grant is InvokeModel, or AssumeRole into a role that has it.
      if (block.includes("embeddingInvocationPermission")) {
        granted.add("bedrock:InvokeModel");
      }
      const missing = neededActions(
        functions,
        resolve(functions, handlers.get(name)!, "functions/lib.rs")!,
      ).filter(
        (action) =>
          !granted.has(action) && !UNREACHABLE[name]?.includes(action),
      );
      expect(missing, `${name} lacks IAM actions`).toEqual([]);
    }
  });

  it("follows calls through modules to the AWS actions they need", () => {
    const functions = readFunctions();
    const actionsOf = (path: string): string[] =>
      neededActions(functions, resolve(functions, path, "functions/lib.rs")!);

    expect(actionsOf("tags::list::handler")).toEqual(["dynamodb:Query"]);
    expect(actionsOf("admin::upload::handler")).toContain("s3:PutObject");
    expect(actionsOf("mcp::handler")).toEqual(
      expect.arrayContaining(actionsOf("admin::reset::handler")),
    );
    expect(actionsOf("s3::cleanup_adapter::handler")).toContain(
      "s3:DeleteObjectVersion",
    );
  });
});

/** Collects the IAM actions of a function and every function it names, across modules. */
function neededActions(
  functions: Map<string, RustFunction>,
  entry: string,
): string[] {
  const actions = new Set<string>();
  const seen = new Set([entry]);
  for (const id of seen) {
    const { body, file, imports } = functions.get(id)!;
    for (const [, call] of body.matchAll(
      /(\.\w+|\b(?:ConditionCheck|Delete|Put|Update)::builder)\(\)/g,
    )) {
      for (const action of CALL_ACTIONS[call] ?? []) actions.add(action);
    }
    if (/\.delete_objects?\(\)/.test(body) && body.includes("version_id")) {
      actions.add("s3:DeleteObjectVersion");
    }
    // An upload form is signed with the function's own credentials.
    if (body.includes("aws4_request")) actions.add("s3:PutObject");
    for (const [, name] of body.matchAll(/\b([a-z]\w*(?:::\w+)*)\(/g)) {
      const target = resolve(functions, name, file, imports);
      if (target) seen.add(target);
    }
  }

  return [...actions].sort();
}

function read(file: string): string {
  return readFileSync(new URL(`../${file}`, import.meta.url), {
    encoding: "utf8",
  });
}

/** Every function of the backend crate, by its file and name. */
function readFunctions(): Map<string, RustFunction> {
  const functions = new Map<string, RustFunction>();
  const files = readdirSync(new URL("../functions", import.meta.url), {
    recursive: true,
    encoding: "utf8",
  }).filter(
    (file) =>
      file.endsWith(".rs") && !/^(?:target|logic|documents)\//.test(file),
  );
  for (const file of files) {
    const source = read(`functions/${file}`);
    const starts = [...source.matchAll(/^(?:pub )?(?:async )?fn (\w+)/gm)];
    const imports = [...source.matchAll(/^use [^;]+;/gm)].join("\n");
    for (const [index, { 1: name, index: start }] of starts.entries()) {
      functions.set(`functions/${file}#${name}`, {
        body: source.slice(start, starts[index + 1]?.index),
        file: `functions/${file}`,
        imports: imports,
      });
    }
  }

  return functions;
}

/** Finds the function a path in a file names: its own, a module's or an imported one. */
function resolve(
  functions: Map<string, RustFunction>,
  path: string,
  file: string,
  imports = "",
): string | undefined {
  const parts = path.replace("move_document", "move").split("::");
  const name = parts.pop()!;
  if (parts.length === 0) {
    if (functions.has(`${file}#${name}`)) return `${file}#${name}`;
    if (!new RegExp(`\\b${name}\\b`).test(imports)) return undefined;
    return [...functions.keys()].find((id) => id.endsWith(`#${name}`));
  }
  const directory = file.slice(0, file.lastIndexOf("/"));

  return [directory, "functions"]
    .flatMap((base) => [
      `${base}/${parts.join("/")}.rs#${name}`,
      `${base}/${parts.join("/")}/mod.rs#${name}`,
    ])
    .find((id) => functions.has(id));
}
