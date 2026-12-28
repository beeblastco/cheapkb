import {
  BedrockRuntimeClient,
  InvokeModelCommand,
} from "@aws-sdk/client-bedrock-runtime";
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import {
  QueryVectorsCommand,
  S3VectorsClient,
} from "@aws-sdk/client-s3vectors";
import {
  BatchGetCommand,
  BatchWriteCommand,
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { mockClient } from "aws-sdk-client-mock";
import { scryptSync } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The query handler behind the search tool reads these on each call.
vi.hoisted(() => {
  process.env.ACCOUNTS_TABLE_NAME = "accounts";
  process.env.EMBEDDING_DIMENSION = "3";
  process.env.INGEST_ADAPTER_NAME = "ingest-adapter";
  process.env.RATE_LIMITS_TABLE_NAME = "rate-limits";
  process.env.STORAGE_BUCKET_NAME = "storage";
  process.env.TABLE_NAME = "meta";
  process.env.VECTOR_BUCKET_NAME = "vectors";
  process.env.VECTOR_INDEX_NAME = "index";
});

import { apiEvent, bedrockEmbeddings } from "./helpers/events";
import { rustHandler, stubLimits } from "./helpers/rust";

const mcp = rustHandler("mcp");
const mcpKey = rustHandler("mcp-key");

const dynamoMock = mockClient(DynamoDBDocumentClient);
const lambdaMock = mockClient(LambdaClient);
const s3Mock = mockClient(S3Client);
const bedrockMock = mockClient(BedrockRuntimeClient);
const vectorsMock = mockClient(S3VectorsClient);
const MCP_URL = "https://api.example.com/v1/mcp";
const { requestContext } = apiEvent();
const POST_CONTEXT = {
  ...requestContext,
  http: { ...requestContext.http, method: "POST" },
};

describe("MCP", () => {
  beforeEach(() => {
    dynamoMock.reset();
    lambdaMock.reset();
    s3Mock.reset();
    vi.unstubAllGlobals();
    stubLimits("checkRateLimit", "checkUsageLimit", "recordUsage");
  });

  it("issues a named key whose hash, not the key, is stored for the caller", async () => {
    const apiKey = await issueKey();

    const item = dynamoMock.commandCalls(PutCommand)[0].args[0].input.Item!;
    expect(apiKey).toMatch(/^ckb_/);
    expect(item).toEqual({
      pk: "ACCOUNT#owner",
      sk: `MCP_KEY#${hashMcpKey(apiKey)}`,
      name: "Agent key",
      folder: "",
      permissions: ["read", "write", "delete"],
      createdAt: expect.any(String),
    });
    expect(JSON.stringify(item)).not.toContain(apiKey.slice(-43));
  });

  it("refuses a key that would outgrow its caller or the account", async () => {
    const asCaller = (
      lambda: Record<string, unknown>,
      body: unknown,
    ): ReturnType<typeof apiEvent> =>
      apiEvent({
        body: JSON.stringify(body),
        requestContext: {
          ...POST_CONTEXT,
          authorizer: { lambda: { userId: "owner", ...lambda } },
        },
      });
    dynamoMock.on(QueryCommand).resolves({ Items: [] });

    const fromFolderKey = await mcpKey(asCaller({ folder: "a/" }, {}));
    const adminInFolder = await mcpKey(
      asCaller({}, { folder: "a", permissions: ["admin"] }),
    );
    const escalated = await mcpKey(
      asCaller(
        { permissions: ["read", "admin"] },
        { permissions: ["read", "write"] },
      ),
    );
    dynamoMock.on(QueryCommand).resolves({
      Items: Array.from({ length: 20 }, (_, index) => ({
        sk: `MCP_KEY#${index}`,
      })),
    });
    const overLimit = await mcpKey(asCaller({}, {}));

    expect(
      [fromFolderKey, adminInFolder, escalated, overLimit].map(
        (response) => response.statusCode,
      ),
    ).toEqual([403, 400, 403, 409]);
    expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(0);
  });

  it("rejects a key that matches neither a named key nor the default key", async () => {
    dynamoMock.on(GetCommand).resolves({});
    dynamoMock
      .on(GetCommand, { Key: { pk: "ACCOUNT#owner", sk: "MCP_KEY" } })
      .resolves({ Item: { keyHash: "rotated" } });

    const response = await lambdaFetch(
      new Request(MCP_URL, {
        method: "POST",
        headers: { authorization: `Bearer ckb_b3duZXI.${"a".repeat(43)}` },
        body: "{}",
      }),
    );

    expect(response.status).toBe(401);
  });

  it("refuses a listen stream a buffered Lambda could only hold until timeout", async () => {
    const apiKey = await trustKey({});

    const response = await lambdaFetch(
      new Request(MCP_URL, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "mcp-method": "subscriptions/listen",
        },
        body: "{}",
      }),
    );

    expect(response.status).toBe(405);
  });

  it("refuses a 2025-era client, since only 2026-07-28 is served", async () => {
    const apiKey = await trustKey({});

    await expect(connect(apiKey, "2025-11-25")).rejects.toThrow(
      /Unsupported protocol version/,
    );
  });

  it("serves a 2026-07-28 client on a key made before named keys: lists and adds the caller's documents", async () => {
    const apiKey = await trustDefaultKey();
    dynamoMock.on(QueryCommand).resolves({ Items: [] });
    dynamoMock.on(TransactWriteCommand).resolves({});
    const storage = vi.fn().mockResolvedValue(
      new Response(null, {
        status: 204,
        headers: { "x-amz-version-id": "v1" },
      }),
    );
    vi.stubGlobal("fetch", storage);
    // The file is stored by then, so a failed early start must not fail the call.
    lambdaMock.on(InvokeCommand).rejects(new Error("throttled"));
    const client = await connect(apiKey, "2026-07-28");

    const { tools } = await client.listTools();
    const listed = await client.callTool({
      name: "list_documents",
      arguments: {},
    });
    const added = await client.callTool({
      name: "add_document",
      arguments: {
        filename: "notes.md",
        mimeType: "text/markdown",
        content: "# Notes",
        authors: ["Ada"],
        year: 2026,
      },
    });
    await client.close();

    // The default key keeps what it always had: everything but admin.
    expect(tools.map((tool) => tool.name)).toEqual([
      "search",
      "list_documents",
      "get_document",
      "get_document_text",
      "add_document",
      "create_upload",
      "update_document",
      "rename_document",
      "reindex_document",
      "create_folder",
      "move_documents",
      "move_folder",
      "delete_document",
      "delete_folder",
      "list_tags",
      "get_usage",
      "get_account",
      "create_tag",
      "update_tag",
      "delete_tag",
    ]);
    expect(listed.content).toEqual([
      {
        type: "text",
        text: JSON.stringify({ count: 0, documents: [], folders: [] }),
      },
    ]);
    expect(added.isError).toBe(false);
    // The document carries its metadata and the SHA-256 of "# Notes" for the duplicate check.
    expect(
      dynamoMock.commandCalls(TransactWriteCommand)[0].args[0].input
        .TransactItems![1].Put!.Item,
    ).toMatchObject({
      authors: ["Ada"],
      year: 2026,
      contentSha256:
        "360aa5ebfa18efd19f60eb2432c11d53e21586ff3a392ca246980970de15f0c4",
    });
    const [[url, init]] = storage.mock.calls;
    expect(url).toBe("https://storage.s3.us-east-1.amazonaws.com/");
    const form = await new Request(url, init).formData();
    expect(await (form.get("file") as Blob).text()).toBe("# Notes");
    const { Payload } = lambdaMock.commandCalls(InvokeCommand)[0].args[0].input;
    expect(JSON.parse(String(Payload)).Records[0].s3.object).toEqual({
      key: form.get("key"),
      size: 7,
      versionId: "v1",
    });
  });

  it("names the document to delete when the file cannot be sent to storage", async () => {
    const apiKey = await trustDefaultKey();
    dynamoMock.on(QueryCommand).resolves({ Items: [] });
    dynamoMock.on(TransactWriteCommand).resolves({});
    vi.stubGlobal("fetch", async () => {
      throw new Error("socket hang up");
    });
    const client = await connect(apiKey, "2026-07-28");

    const added = await client.callTool({
      name: "add_document",
      arguments: {
        filename: "notes.md",
        mimeType: "text/markdown",
        content: "# Notes",
      },
    });
    await client.close();

    expect(added.isError).toBe(true);
    const [{ text }] = added.content as Array<{ text: string }>;
    const { documentId, error } = JSON.parse(text);
    expect(error).toBe(
      "The file may not have reached storage. Delete this document before adding it again.",
    );
    expect(
      dynamoMock.commandCalls(TransactWriteCommand)[0].args[0].input
        .TransactItems![1].Put!.Item!.pk,
    ).toBe(`DOC#${documentId}`);
  });

  it("searches by an image alone, scoped to the key's user", async () => {
    const apiKey = await trustKey({});
    dynamoMock.on(PutCommand).resolves({});
    bedrockMock.send.callsFake(bedrockEmbeddings([[0.1, 0.2, 0.3]], 11));
    vectorsMock.on(QueryVectorsCommand).resolves({ vectors: [] });
    const image = `data:image/png;base64,${Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ]).toString("base64")}`;
    const client = await connect(apiKey, "2026-07-28");

    const found = await client.callTool({
      name: "search",
      arguments: { image: image, filters: { modality: "image" } },
    });
    const nothing = await client.callTool({ name: "search", arguments: {} });
    await client.close();

    expect(found.isError).toBe(false);
    expect(nothing.isError).toBe(true);
    expect(
      JSON.parse(
        String(
          bedrockMock.commandCalls(InvokeModelCommand)[0].args[0].input.body,
        ),
      ).inputs,
    ).toEqual([
      { content: [{ type: "image_url", image_url: { url: image } }] },
    ]);
    expect(
      vectorsMock.commandCalls(QueryVectorsCommand)[0].args[0].input.filter,
    ).toEqual({
      $and: [
        { embeddingModel: { $eq: "us.cohere.embed-v4:0" } },
        { userId: { $eq: "owner" } },
        { modality: { $eq: "image" } },
      ],
    });
  });

  it("keeps a folder key inside its folder on search, read, add and list, by the rows, without account-wide tools", async () => {
    const apiKey = await trustKey({ folder: "Projects/acme/" });
    dynamoMock
      .on(GetCommand, { Key: { pk: "DOC#doc_other", sk: "META" } })
      .resolves({
        Item: { pk: "DOC#doc_other", userId: "owner", folder: "Other/" },
      });
    dynamoMock.on(QueryCommand).resolves({
      Items: [
        { pk: "DOC#doc_in", userId: "owner", folder: "Projects/acme/x/" },
        { pk: "DOC#doc_leaving", userId: "owner", folder: "Projects/acme/x/" },
        { pk: "DOC#doc_other", userId: "owner", folder: "Other/" },
        { pk: "DOC#doc_top", userId: "owner" },
      ],
    });
    // doc_moved's vectors still say the key's folder, but its row has moved out, and
    // doc_leaving is queued to move out.
    dynamoMock.on(BatchGetCommand).resolves({
      Responses: {
        meta: [
          {
            pk: "DOC#doc_in",
            userId: "owner",
            folder: "Projects/acme/x/",
            movingTo: "Projects/acme/y/",
          },
          {
            pk: "DOC#doc_leaving",
            userId: "owner",
            folder: "Projects/acme/x/",
            movingTo: "Private/plans/",
          },
          { pk: "DOC#doc_moved", userId: "owner", folder: "Other/" },
        ],
      },
    });
    dynamoMock.on(PutCommand).resolves({});
    bedrockMock.send.callsFake(bedrockEmbeddings([[0.1, 0.2, 0.3]], 11));
    vectorsMock.on(QueryVectorsCommand).resolves({
      vectors: ["doc_in", "doc_leaving", "doc_moved"].map((documentId) => ({
        key: `${documentId}#0`,
        distance: 0.1,
        metadata: { documentId: documentId, folder: "Projects/acme/x/" },
      })),
    });
    const client = await connect(apiKey, "2026-07-28");

    const { tools } = await client.listTools();
    const searched = await client.callTool({
      name: "search",
      arguments: {
        query: "plans",
        filters: { folder: { $startsWith: "Projects/" } },
      },
    });
    const read = await client.callTool({
      name: "get_document",
      arguments: { documentId: "doc_other" },
    });
    const added = await client.callTool({
      name: "add_document",
      arguments: {
        filename: "notes.md",
        mimeType: "text/markdown",
        content: "# Notes",
        folder: "Other",
      },
    });
    const listed = await client.callTool({
      name: "list_documents",
      arguments: {},
    });
    const paged = await client.callTool({
      name: "list_documents",
      arguments: { limit: 100 },
    });
    await client.close();

    // Tags, usage, account and keys span the whole account, so the folder key does not list them.
    expect(tools.map((tool) => tool.name)).toEqual([
      "search",
      "list_documents",
      "get_document",
      "get_document_text",
      "add_document",
      "create_upload",
      "update_document",
      "rename_document",
      "reindex_document",
      "create_folder",
      "move_documents",
      "move_folder",
      "delete_document",
      "delete_folder",
    ]);
    expect(
      vectorsMock.commandCalls(QueryVectorsCommand).at(-1)!.args[0].input
        .filter,
    ).toEqual({
      $and: [
        { embeddingModel: { $eq: "us.cohere.embed-v4:0" } },
        { userId: { $eq: "owner" } },
        { folder: { $startsWith: "Projects/acme/" } },
      ],
    });
    const { results } = JSON.parse(
      (searched.content as Array<{ text: string }>)[0].text,
    ) as { results: Array<{ documentId: string }> };
    expect(results.map((result) => result.documentId)).toEqual(["doc_in"]);
    expect(read.isError).toBe(true);
    expect(added.isError).toBe(true);
    expect(dynamoMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
    for (const listing of [listed, paged]) {
      const { documents } = JSON.parse(
        (listing.content as Array<{ text: string }>)[0].text,
      ) as { documents: Array<{ documentId: string; movingTo: unknown }> };
      expect(documents).toMatchObject([
        { documentId: "doc_in", movingTo: "Projects/acme/y/" },
      ]);
    }
  });

  it("leaves a document's chunk rows unread unless the agent asks for them", async () => {
    const apiKey = await trustKey({});
    dynamoMock
      .on(GetCommand, { Key: { pk: "DOC#doc_1", sk: "META" } })
      .resolves({
        Item: {
          pk: "DOC#doc_1",
          userId: "owner",
          status: "EMBEDDED",
          chunkCount: 2,
        },
      });
    dynamoMock.on(QueryCommand).resolves({
      Items: [
        { sk: "CHUNK#chunk_1", status: "EMBEDDED" },
        { sk: "CHUNK#chunk_2", status: "EMBEDDED" },
      ],
    });
    dynamoMock.resetHistory();
    const client = await connect(apiKey, "2026-07-28");

    const checked = await client.callTool({
      name: "get_document",
      arguments: { documentId: "doc_1" },
    });
    const readsWhenChecked = dynamoMock.commandCalls(QueryCommand).length;
    const detailed = await client.callTool({
      name: "get_document",
      arguments: { documentId: "doc_1", includeChunks: true },
    });
    const invalid = await client.callTool({
      name: "get_document",
      arguments: { documentId: "doc_1", includeChunks: "true" },
    });
    await client.close();

    const answer = JSON.parse(checked.content[0].text);
    expect(answer).toMatchObject({
      document: { documentId: "doc_1", status: "EMBEDDED" },
      chunkCount: 2,
      chunksOmitted: "Set includeChunks to true to list the chunks",
    });
    expect(answer).not.toHaveProperty("chunks");
    expect(readsWhenChecked).toBe(0);
    const details = JSON.parse(detailed.content[0].text);
    expect(details).not.toHaveProperty("chunksOmitted");
    expect(details).toMatchObject({
      chunks: [{ chunkId: "chunk_1" }, { chunkId: "chunk_2" }],
      chunkCount: 2,
    });
    expect(invalid.isError).toBe(true);
  });

  it("pages list_documents by limit and cursor, and refuses a cursor that would start over", async () => {
    const apiKey = await trustKey({});
    dynamoMock.on(QueryCommand).resolves({
      Items: [
        {
          pk: "DOC#doc_1",
          userId: "owner",
          gsi2sk: "2026-03-01T00:00:00.000Z",
        },
      ],
      LastEvaluatedKey: { pk: "DOC#doc_1" },
    });
    dynamoMock.resetHistory();
    const client = await connect(apiKey, "2026-07-28");
    const list = (
      args: Record<string, unknown>,
    ): ReturnType<Client["callTool"]> =>
      client.callTool({ name: "list_documents", arguments: args });

    const first = await list({ limit: 1 });
    const { count, cursor } = JSON.parse(first.content[0].text);
    await list({ limit: 1, cursor: cursor });
    const pages = dynamoMock.commandCalls(QueryCommand);
    const refused = [
      await list({ cursor: cursor }),
      await list({ limit: 1, cursor: "not-a-cursor" }),
      await list({ limit: 0 }),
      await list({ limit: 1001 }),
      await list({ limit: 1.5 }),
      await list({ limit: "1" }),
    ];
    await client.close();

    expect(count).toBe(1);
    expect(cursor).toEqual(expect.any(String));
    expect(pages.map((page) => page.args[0].input)).toMatchObject([
      { Limit: 1 },
      {
        Limit: 1,
        ExclusiveStartKey: {
          gsi2pk: "USER#owner",
          gsi2sk: "2026-03-01T00:00:00.000Z",
          pk: "DOC#doc_1",
          sk: "META",
        },
      },
    ]);
    expect(refused.map((result) => result.isError)).toEqual(
      refused.map(() => true),
    );
    expect(dynamoMock.commandCalls(QueryCommand)).toHaveLength(2);
  });

  it("routes each folder tool to its folder action", async () => {
    const apiKey = await trustKey({});
    dynamoMock.on(PutCommand).resolves({});
    dynamoMock.on(BatchGetCommand).resolves({ Responses: { meta: [] } });
    dynamoMock
      .on(QueryCommand, {
        KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
      })
      .resolves({ Items: [{ sk: "FOLDER#projects/acme/" }] });
    dynamoMock.on(BatchWriteCommand).resolves({});
    const client = await connect(apiKey, "2026-07-28");

    const results = [
      await client.callTool({
        name: "create_folder",
        arguments: { path: "projects/acme" },
      }),
      await client.callTool({
        name: "move_folder",
        arguments: { from: "projects/acme", to: "clients/acme" },
      }),
      await client.callTool({
        name: "move_documents",
        arguments: { documentIds: ["doc_gone"], to: "clients/acme" },
      }),
      await client.callTool({
        name: "delete_folder",
        arguments: { path: "clients/acme" },
      }),
    ];
    await client.close();

    // Each body is the one only its own method's branch returns.
    expect(
      results.map((result) =>
        JSON.parse((result.content as Array<{ text: string }>)[0].text),
      ),
    ).toEqual([
      { folder: "projects/acme/" },
      { folder: "clients/acme/", movingDocuments: 0 },
      { folder: "clients/acme/", movingDocuments: 0 },
      { folder: "clients/acme/", deletingDocuments: 0 },
    ]);
  });

  it("lists only what a read-only key may do and refuses the rest", async () => {
    // A named key row without permissions reads only; only the pre-named-keys row gets more.
    const apiKey = await trustKey({ permissions: undefined });
    const client = await connect(apiKey, "2026-07-28");

    const { tools } = await client.listTools();
    const deleted = client.callTool({
      name: "delete_document",
      arguments: { documentId: "doc_1" },
    });
    // A tool the key lacks is not listed, so calling it is an unknown tool.
    await expect(deleted).rejects.toThrow(/Tool delete_document not found/);
    await client.close();

    expect(tools.map((tool) => tool.name)).toEqual([
      "search",
      "list_documents",
      "get_document",
      "get_document_text",
      "list_tags",
      "get_usage",
      "get_account",
    ]);
    expect(dynamoMock.commandCalls(UpdateCommand)).toHaveLength(0);
  });

  it("keeps delete all data off an admin key without delete", async () => {
    const apiKey = await trustKey({ permissions: ["read", "admin"] });
    const client = await connect(apiKey, "2026-07-28");

    const { tools } = await client.listTools();
    await client.close();

    expect(tools.map((tool) => tool.name)).toEqual([
      "search",
      "list_documents",
      "get_document",
      "get_document_text",
      "list_tags",
      "get_usage",
      "get_account",
      "list_keys",
      "create_key",
      "revoke_key",
    ]);
  });

  it("lets an admin key make narrower keys, revoke keys and delete all data only when confirmed", async () => {
    const apiKey = await trustKey({ permissions: ["read", "delete", "admin"] });
    dynamoMock.on(QueryCommand).resolves({ Items: [] });
    dynamoMock.on(DeleteCommand).resolves({});
    const client = await connect(apiKey, "2026-07-28");

    const { tools } = await client.listTools();
    const escalated = await client.callTool({
      name: "create_key",
      arguments: { permissions: ["read", "write"] },
    });
    const created = await client.callTool({
      name: "create_key",
      // No permissions asked: the default narrows to what this admin key holds.
      arguments: { name: "Tracy", folder: "projects" },
    });
    const unconfirmed = await client.callTool({
      name: "delete_all_data",
      arguments: { confirm: "yes" },
    });
    const revoked = await client.callTool({
      name: "revoke_key",
      arguments: { id: "default" },
    });
    await client.close();

    expect(tools.map((tool) => tool.name)).toEqual([
      "search",
      "list_documents",
      "get_document",
      "get_document_text",
      "delete_document",
      "delete_folder",
      "list_tags",
      "get_usage",
      "get_account",
      "delete_tag",
      "list_keys",
      "create_key",
      "revoke_key",
      "delete_all_data",
    ]);
    expect(escalated.isError).toBe(true);
    expect(created.isError).toBe(false);
    expect(
      dynamoMock.commandCalls(PutCommand).at(-1)!.args[0].input.Item,
    ).toMatchObject({
      name: "Tracy",
      folder: "projects/",
      permissions: ["read", "delete"],
    });
    // One key from the setup and one from create_key; the refused one wrote nothing.
    expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(2);
    expect(unconfirmed.isError).toBe(true);
    expect(
      dynamoMock
        .commandCalls(QueryCommand)
        .filter((call) => call.args[0].input.IndexName === "GSI2"),
    ).toHaveLength(0);
    expect(revoked.isError).toBe(false);
    expect(dynamoMock.commandCalls(DeleteCommand)[0].args[0].input.Key).toEqual(
      { pk: "ACCOUNT#owner", sk: "MCP_KEY" },
    );
  });

  it("refuses to delete another user's document", async () => {
    const apiKey = await trustKey({});
    dynamoMock
      .on(GetCommand, { Key: { pk: "DOC#doc_other", sk: "META" } })
      .resolves({ Item: { documentId: "doc_other", userId: "someone-else" } });
    const client = await connect(apiKey, "2026-07-28");

    const deleted = await client.callTool({
      name: "delete_document",
      arguments: { documentId: "doc_other" },
    });
    await client.close();

    expect(deleted.isError).toBe(true);
    expect(dynamoMock.commandCalls(UpdateCommand)).toHaveLength(0);
    expect(dynamoMock.commandCalls(DeleteCommand)).toHaveLength(0);
  });

  it("adds a 4 MB file, which base64 makes a third larger", async () => {
    const apiKey = await trustKey({});
    dynamoMock.on(TransactWriteCommand).resolves({});
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(null, { status: 204 })),
    );
    const client = await connect(apiKey, "2026-07-28");

    const added = await client.callTool({
      name: "add_document",
      arguments: {
        filename: "a.pdf",
        mimeType: "application/pdf",
        content: Buffer.alloc(4_000_000).toString("base64"),
      },
    });
    await client.close();

    expect(added.isError).toBe(false);
  });

  it("refuses empty or non-base64 content before reserving the filename", async () => {
    const apiKey = await trustKey({});
    const client = await connect(apiKey, "2026-07-28");

    const empty = await client.callTool({
      name: "add_document",
      arguments: { filename: "a.md", mimeType: "text/markdown", content: "" },
    });
    const notBase64 = await client.callTool({
      name: "add_document",
      arguments: {
        filename: "a.pdf",
        mimeType: "application/pdf",
        content: "not base64!",
      },
    });
    await client.close();

    expect(empty.isError).toBe(true);
    expect(notBase64.isError).toBe(true);
    expect(dynamoMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  it("lists documents as readable JSON to an agent that sends accept-encoding gzip", async () => {
    const apiKey = await trustKey({});
    dynamoMock.on(QueryCommand).resolves({ Items: [] });
    dynamoMock.on(QueryCommand, { IndexName: "GSI2" }).resolves({
      Items: Array.from({ length: 20 }, (_, index) => ({
        pk: `DOC#doc-${index}`,
        sk: "META",
        userId: "owner",
        status: "EMBEDDED",
      })),
    });
    const client = await connect(apiKey, "2026-07-28");

    const listed = await client.callTool({
      name: "list_documents",
      arguments: {},
    });
    await client.close();

    const [{ text }] = listed.content;
    expect(text.length).toBeGreaterThan(2048);
    expect(JSON.parse(text)).toMatchObject({ count: 20 });
  });

  it("returns a document's raw text slice through get_document_text", async () => {
    const apiKey = await trustKey({});
    const client = await connect(apiKey, "2026-07-28");
    dynamoMock.on(GetCommand).resolves({
      Item: {
        pk: "DOC#doc-1",
        sk: "META",
        userId: "owner",
        title: "Notes",
        status: "EMBEDDED",
        mimeType: "text/markdown",
        folder: "",
      },
    });
    s3Mock.on(GetObjectCommand).resolves({
      Body: {
        transformToString: async () =>
          JSON.stringify({
            pages: [{ pageNumber: 1, text: "# Title\n\nHello world" }],
          }),
      } as never,
    });

    const result = await client.callTool({
      name: "get_document_text",
      arguments: { documentId: "doc-1", format: "raw", limitChars: 5 },
    });
    const formatted = await client.callTool({
      name: "get_document_text",
      arguments: { documentId: "doc-1" },
    });
    await client.close();

    expect(result.isError).toBe(false);
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      documentId: "doc-1",
      format: "raw",
      text: "# Tit",
      offsetChars: 0,
      returnedChars: 5,
      totalChars: 20,
      nextOffsetChars: 5,
    });
    expect(formatted.isError).toBe(false);
    expect(JSON.parse(formatted.content[0].text)).toMatchObject({
      format: "formatted",
      text: "# Title\n\nHello world",
      totalChars: 20,
      nextOffsetChars: null,
    });
    expect(s3Mock.commandCalls(GetObjectCommand)[0].args[0].input.Key).toBe(
      "parsed/doc-1/v1/pages.json",
    );
  });
});

/** Connects a client pinned to one revision, the way Broods connects. */
async function connect(apiKey: string, version: string): Promise<Client> {
  const client = new Client(
    { name: "test", version: "1.0.0" },
    {
      supportedProtocolVersions: [version],
      versionNegotiation: {
        mode: version === "2026-07-28" ? { pin: version } : "legacy",
      },
    },
  );
  await client.connect(
    new StreamableHTTPClientTransport(new URL(MCP_URL), {
      requestInit: {
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Accept-Encoding": "gzip",
        },
      },
      fetch: (input, init) => lambdaFetch(new Request(input, init)),
    }),
  );

  return client;
}

/** Creates an MCP key for the test user through the key route and returns it. */
async function issueKey(): Promise<string> {
  dynamoMock.on(QueryCommand).resolves({ Items: [] });
  const response = await mcpKey(apiEvent({ requestContext: POST_CONTEXT }));
  expect(response.statusCode).toBe(201);

  return (JSON.parse(response.body!) as { apiKey: string }).apiKey;
}

/** Runs a fetch Request through the Lambda as API Gateway would deliver it. */
async function lambdaFetch(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const body = await request.text();
  const result = await mcp({
    ...apiEvent(),
    routeKey: "ANY /mcp",
    rawPath: url.pathname,
    headers: Object.fromEntries(request.headers),
    body: body || undefined,
    requestContext: {
      ...POST_CONTEXT,
      domainName: url.host,
      http: { ...POST_CONTEXT.http, method: request.method },
    },
  });

  return new Response(result.body || null, {
    status: result.statusCode,
    headers: result.headers as Record<string, string>,
  });
}

/** Issues a key and makes the account's single pre-named-keys row hold its hash. */
async function trustDefaultKey(): Promise<string> {
  const apiKey = await issueKey();
  dynamoMock.on(GetCommand).resolves({});
  dynamoMock
    .on(GetCommand, { Key: { pk: "ACCOUNT#owner", sk: "MCP_KEY" } })
    .resolves({ Item: { keyHash: hashMcpKey(apiKey) } });

  return apiKey;
}

/** Issues a key and makes its row read return the stored item with these fields changed. */
async function trustKey(fields: Record<string, unknown>): Promise<string> {
  const apiKey = await issueKey();
  const item = dynamoMock.commandCalls(PutCommand)[0].args[0].input.Item!;
  dynamoMock.on(GetCommand).resolves({});
  dynamoMock
    .on(GetCommand, { Key: { pk: "ACCOUNT#owner", sk: item.sk } })
    .resolves({ Item: { ...item, ...fields } });

  return apiKey;
}

/** The hash a key's row is stored under. */
function hashMcpKey(apiKey: string): string {
  const testSalt = "mcp-test-key-hash-salt";
  return scryptSync(apiKey, testSalt, 32).toString("hex");
}
