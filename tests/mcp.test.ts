import {
  BedrockRuntimeClient,
  InvokeModelCommand,
} from "@aws-sdk/client-bedrock-runtime";
import {
  QueryVectorsCommand,
  S3VectorsClient,
} from "@aws-sdk/client-s3vectors";
import {
  BatchGetCommand,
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
import { beforeEach, describe, expect, it, vi } from "vitest";

// The query handler behind the search tool reads these on each call.
vi.hoisted(() => {
  process.env.ACCOUNTS_TABLE_NAME = "accounts";
  process.env.EMBEDDING_DIMENSION = "3";
  process.env.RATE_LIMITS_TABLE_NAME = "rate-limits";
  process.env.STORAGE_BUCKET_NAME = "storage";
  process.env.TABLE_NAME = "meta";
  process.env.VECTOR_BUCKET_NAME = "vectors";
  process.env.VECTOR_INDEX_NAME = "index";
});
vi.mock("../functions/utils", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../functions/utils")>()),
  checkRateLimit: vi.fn().mockResolvedValue({ allowed: true, remaining: 49 }),
  checkUsageLimit: vi.fn().mockResolvedValue({ allowed: true }),
  recordUsage: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@aws-sdk/s3-presigned-post", () => ({
  createPresignedPost: vi.fn().mockResolvedValue({
    url: "https://storage.example.com",
    fields: { key: "raw/doc/notes.md" },
  }),
}));

import { handler as mcp } from "../functions/mcp/index";
import { handler as mcpKey } from "../functions/mcp/key";
import { apiEvent, bedrockEmbeddings } from "./helpers/events";

const dynamoMock = mockClient(DynamoDBDocumentClient);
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
    vi.unstubAllGlobals();
  });

  it("issues a key whose hash, not the key, is stored for the caller", async () => {
    const apiKey = await issueKey();

    const item = dynamoMock.commandCalls(PutCommand)[0].args[0].input.Item!;
    expect(apiKey).toMatch(/^ckb_/);
    expect(item).toMatchObject({ pk: "ACCOUNT#owner", sk: "MCP_KEY" });
    expect(item.keyHash).not.toBe(apiKey);
  });

  it("rejects a key that does not match the stored hash", async () => {
    dynamoMock.on(GetCommand).resolves({ Item: { keyHash: "rotated" } });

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
    const apiKey = await trustIssuedKey();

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
    const apiKey = await trustIssuedKey();

    await expect(connect(apiKey, "2025-11-25")).rejects.toThrow(
      /Unsupported protocol version/,
    );
  });

  it("serves a 2026-07-28 client: lists and adds the caller's documents", async () => {
    const apiKey = await trustIssuedKey();
    dynamoMock.on(QueryCommand).resolves({ Items: [] });
    dynamoMock.on(TransactWriteCommand).resolves({});
    const storage = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", storage);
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

    expect(tools.map((tool) => tool.name)).toEqual([
      "search",
      "list_documents",
      "get_document",
      "add_document",
      "update_document_tags",
      "rename_document",
      "reindex_document",
      "delete_document",
      "list_tags",
      "create_tag",
      "update_tag",
      "delete_tag",
      "get_usage",
    ]);
    expect(tools.every((tool) => tool.inputSchema.type === "object")).toBe(
      true,
    );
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
    expect(storage).toHaveBeenCalledWith(
      "https://storage.example.com",
      expect.objectContaining({ method: "POST" }),
    );
    const form = storage.mock.calls[0][1].body as FormData;
    expect(await (form.get("file") as Blob).text()).toBe("# Notes");
  });

  it("searches by an image alone, scoped to the key's user", async () => {
    const apiKey = await trustIssuedKey();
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
    const apiKey = await trustIssuedKey();
    const { keyHash } =
      dynamoMock.commandCalls(PutCommand)[0].args[0].input.Item!;
    dynamoMock
      .on(GetCommand, { Key: { pk: "ACCOUNT#owner", sk: "MCP_KEY" } })
      .resolves({ Item: { keyHash: keyHash, folder: "Projects/acme/" } });
    dynamoMock
      .on(GetCommand, { Key: { pk: "DOC#doc_other", sk: "META" } })
      .resolves({
        Item: { pk: "DOC#doc_other", userId: "owner", folder: "Other/" },
      });
    dynamoMock.on(QueryCommand).resolves({
      Items: [
        { pk: "DOC#doc_in", userId: "owner", folder: "Projects/acme/x/" },
        { pk: "DOC#doc_other", userId: "owner", folder: "Other/" },
        { pk: "DOC#doc_top", userId: "owner" },
      ],
    });
    // doc_moved's vectors still say the key's folder, but its row has moved out.
    dynamoMock.on(BatchGetCommand).resolves({
      Responses: {
        meta: [
          {
            pk: "DOC#doc_in",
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
      vectors: ["doc_in", "doc_moved"].map((documentId) => ({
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
    await client.close();

    // Tags and usage span the whole account, so the folder key does not list them.
    expect(tools.map((tool) => tool.name)).toEqual([
      "search",
      "list_documents",
      "get_document",
      "add_document",
      "update_document_tags",
      "rename_document",
      "reindex_document",
      "delete_document",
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
    const { documents } = JSON.parse(
      (listed.content as Array<{ text: string }>)[0].text,
    ) as { documents: Array<{ documentId: string; movingTo: unknown }> };
    // Where doc_in is going lies outside the key's folder, so the list does not say.
    expect(documents).toMatchObject([{ documentId: "doc_in", movingTo: null }]);
  });

  it("refuses to delete another user's document", async () => {
    const apiKey = await trustIssuedKey();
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

  it("refuses empty or non-base64 content before reserving the filename", async () => {
    const apiKey = await trustIssuedKey();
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
      requestInit: { headers: { Authorization: `Bearer ${apiKey}` } },
      fetch: (input, init) => lambdaFetch(new Request(input, init)),
    }),
  );

  return client;
}

/** Creates an MCP key for the test user through the key route and returns it. */
async function issueKey(): Promise<string> {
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

/** Issues a key and makes the key row read return its hash, so the key verifies. */
async function trustIssuedKey(): Promise<string> {
  const apiKey = await issueKey();
  const { keyHash } =
    dynamoMock.commandCalls(PutCommand)[0].args[0].input.Item!;
  dynamoMock.on(GetCommand).resolves({});
  dynamoMock
    .on(GetCommand, { Key: { pk: "ACCOUNT#owner", sk: "MCP_KEY" } })
    .resolves({ Item: { keyHash: keyHash } });

  return apiKey;
}
