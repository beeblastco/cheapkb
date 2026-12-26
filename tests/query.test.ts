import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import {
  BedrockRuntimeClient,
  InvokeModelCommand,
} from "@aws-sdk/client-bedrock-runtime";
import {
  QueryVectorsCommand,
  S3VectorsClient,
} from "@aws-sdk/client-s3vectors";
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("sst", () => ({
  Resource: {
    Meta: { name: "table" },
    Storage: { name: "storage" },
  },
}));

vi.mock("../functions/utils", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../functions/utils")>()),
  extractUserId: vi.fn().mockReturnValue({ userId: "user-1", folder: "" }),
  checkUsageLimit: vi.fn(async () => ({ allowed: true, summary: {} })),
}));

import type { UsageSummary } from "../functions/types";
import { checkUsageLimit } from "../functions/utils";
import { buildFilter, handler as queryHandler } from "../functions/query/index";
import { bedrockEmbeddings, jsonApiEvent } from "./helpers/events";

const s3Mock = mockClient(S3Client);
const vectorsMock = mockClient(S3VectorsClient);
const dynamoMock = mockClient(DynamoDBDocumentClient);
const bedrockMock = mockClient(BedrockRuntimeClient);

describe("query tenant filter", () => {
  it("always uses the authenticated user and ignores a caller override", () => {
    expect(
      buildFilter({ userId: "attacker", year: { $gte: 2024 } }, "owner"),
    ).toEqual({
      $and: [
        { embeddingModel: { $eq: "us.cohere.embed-v4:0" } },
        { userId: { $eq: "owner" } },
        { year: { $gte: 2024 } },
      ],
    });
  });

  // S3 Vectors answers "Invalid filter" to more than one top-level key.
  it("puts every condition inside a single $and", () => {
    const filter = buildFilter(
      { tags: "research", year: { $gte: 2020, $lte: 2024 } },
      "owner",
    );

    expect(Object.keys(filter)).toEqual(["$and"]);
    expect(filter.$and).toEqual([
      { embeddingModel: { $eq: "us.cohere.embed-v4:0" } },
      { userId: { $eq: "owner" } },
      { tags: { $eq: "research" } },
      { year: { $gte: 2020 } },
      { year: { $lte: 2024 } },
    ]);
  });

  it("rejects non-finite numbers in every filter form", () => {
    for (const year of [Infinity, { $eq: Infinity }, { $in: [Infinity] }]) {
      expect(() => buildFilter({ year: year }, "owner")).toThrow();
    }
  });

  it("rejects unknown metadata keys", () => {
    expect(() => buildFilter({ secret: "value" }, "owner")).toThrow(
      "Unsupported filter",
    );
  });

  it("keeps filters within the 100 constraints S3 Vectors accepts", () => {
    const values = (count: number): string[] =>
      Array.from({ length: count }, (_, index) => `v${index}`);

    expect(() =>
      buildFilter({ tags: { $in: values(98) } }, "owner"),
    ).not.toThrow();
    expect(() => buildFilter({ tags: { $in: values(99) } }, "owner")).toThrow(
      "at most 98 values",
    );
    expect(() =>
      buildFilter(
        { tags: { $in: values(50) }, authors: { $in: values(49) } },
        "owner",
      ),
    ).toThrow("at most 98 values");
  });
});

describe("query handler usage", () => {
  beforeEach(() => {
    process.env.TABLE_NAME = "test-table";
    process.env.ACCOUNTS_TABLE_NAME = "test-accounts-table";
    process.env.RATE_LIMITS_TABLE_NAME = "test-rate-limits-table";
    process.env.VECTOR_BUCKET_NAME = "test-vector-bucket";
    process.env.VECTOR_INDEX_NAME = "test-index";
    process.env.STORAGE_BUCKET_NAME = "test-storage-bucket";
    process.env.BEDROCK_EMBEDDING_MODEL = "us.cohere.embed-v4:0";
    process.env.EMBEDDING_DIMENSION = "3";

    vi.clearAllMocks();
    bedrockMock.reset();
    s3Mock.reset();
    vectorsMock.reset();
    dynamoMock.reset();
    dynamoMock.on(GetCommand).resolves({});
    dynamoMock.on(PutCommand).resolves({});
    bedrockMock.send.callsFake(bedrockEmbeddings([[0.1, 0.2, 0.3]], 11));

    vectorsMock.on(QueryVectorsCommand).resolves({ vectors: [] });
  });

  it("records the search and its results in one write after the embed usage", async () => {
    dynamoMock.on(UpdateCommand).resolves({});
    vectorsMock.on(QueryVectorsCommand).resolves({
      vectors: Array.from({ length: 10 }, (_, i) => ({
        key: `doc-1#${i}`,
        distance: 0.1,
        metadata: { documentId: "doc-1", text: "hello" },
      })),
    });

    const response = await queryHandler(jsonApiEvent({ query: "hello world" }));

    expect(response.statusCode).toBe(200);
    const usage = dynamoMock
      .commandCalls(UpdateCommand)
      .map((call) => call.args[0].input)
      .filter((input) => input.TableName === "test-accounts-table");
    expect(usage).toHaveLength(2);
    expect(usage[0].UpdateExpression).toContain("embedTokens");
    expect(usage[0].ExpressionAttributeValues?.[":u"]).toBe(11);
    expect(usage[1].UpdateExpression).toContain("queryOps");
    expect(usage[1].ExpressionAttributeValues?.[":n"]).toBe(10);
    expect(usage[1].ExpressionAttributeValues?.[":c"]).toBe(9_000);
    const invocation =
      bedrockMock.commandCalls(InvokeModelCommand)[0].args[0].input;
    expect(invocation.trace).toBe("ENABLED");
    expect(JSON.parse(String(invocation.requestMetadata))).toEqual(
      expect.objectContaining({
        cheapkbInputModality: "text",
        cheapkbOperation: "query",
        cheapkbUsageCategory: "embed",
        cheapkbUserId: "user-1",
      }),
    );
  });

  it("accepts an image query and uses Cohere search retrieval", async () => {
    const image = `data:image/png;base64,${Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ]).toString("base64")}`;
    const response = await queryHandler(jsonApiEvent({ image: image }));

    expect(response.statusCode).toBe(200);
    const request = JSON.parse(
      String(
        bedrockMock.commandCalls(InvokeModelCommand)[0].args[0].input.body,
      ),
    );
    expect(request.input_type).toBe("search_query");
    expect(request.inputs).toEqual([
      {
        content: [
          {
            type: "image_url",
            image_url: { url: image },
          },
        ],
      },
    ]);
  });

  it("fuses text and image into one mixed query", async () => {
    const image = `data:image/png;base64,${Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ]).toString("base64")}`;
    const response = await queryHandler(
      jsonApiEvent({ query: "catalog photo", image: image }),
    );

    expect(response.statusCode).toBe(200);
    expect(bedrockMock.commandCalls(InvokeModelCommand)).toHaveLength(1);
    expect(vectorsMock.commandCalls(QueryVectorsCommand)).toHaveLength(1);
    expect(
      vectorsMock.commandCalls(QueryVectorsCommand)[0].args[0].input.queryMode,
    ).toBe("ENHANCED");
    const [call] = bedrockMock.commandCalls(InvokeModelCommand);
    const metadata = JSON.parse(String(call.args[0].input.requestMetadata));
    const request = JSON.parse(String(call.args[0].input.body));
    expect(metadata.cheapkbInputModality).toBe("mixed");
    expect(
      request.inputs[0].content.map((part: { type: string }) => part.type),
    ).toEqual(["text", "image_url"]);
  });

  it("returns chunk text from vector metadata without reading S3", async () => {
    vectorsMock.on(QueryVectorsCommand).resolves({
      vectors: [
        {
          key: "chunk_doc-1_0",
          distance: 0.25,
          metadata: {
            documentId: "doc-1",
            text: "The full chunk text",
            sourceKey: "raw/doc-1/report.pdf",
          },
        },
      ],
    });

    const response = await queryHandler(jsonApiEvent({ query: "report" }));

    const [result] = JSON.parse(response.body!).results;
    expect(result.text).toBe("The full chunk text");
    expect(result.source.key).toBe("raw/doc-1/report.pdf");
    expect(s3Mock.calls()).toHaveLength(0);
  });

  it("reads a legacy vector's chunk object, falling back to its metadata text", async () => {
    vectorsMock.on(QueryVectorsCommand).resolves({
      vectors: ["chunk_doc-1_0", "chunk_doc-1_1"].map((key) => ({
        key: key,
        distance: 0.25,
        metadata: {
          documentId: "doc-1",
          s3ChunkKey: `chunks/doc-1/${key}.json`,
          text: "Cut at 500",
        },
      })),
    });
    s3Mock.on(GetObjectCommand).callsFake((input) => {
      if (input.Key === "chunks/doc-1/chunk_doc-1_1.json") {
        throw new Error("chunk object gone");
      }
      return {
        Body: {
          transformToString: async () =>
            JSON.stringify({
              text: "Full legacy text",
              sourceKey: "raw/doc-1/legacy.pdf",
            }),
        } as any,
      };
    });

    const response = await queryHandler(jsonApiEvent({ query: "legacy" }));

    const { results } = JSON.parse(response.body!);
    expect(results.map((result: { text: string }) => result.text)).toEqual([
      "Full legacy text",
      "Cut at 500",
    ]);
    expect(results[0].source.key).toBe("raw/doc-1/legacy.pdf");
    expect(results[1].source.key).toBe("raw/doc-1/");
  });

  it("rejects a mislabeled image before invoking Bedrock", async () => {
    const response = await queryHandler(
      jsonApiEvent({
        image: `data:image/png;base64,${Buffer.from("not a png").toString("base64")}`,
      }),
    );

    expect(response.statusCode).toBe(400);
    expect(bedrockMock.commandCalls(InvokeModelCommand)).toHaveLength(0);
  });

  it("starts the usage check before the rate limit write lands", async () => {
    let rateWritesAtUsageCheck = -1;
    vi.mocked(checkUsageLimit).mockImplementationOnce(async () => {
      rateWritesAtUsageCheck = dynamoMock.commandCalls(PutCommand).length;
      return { allowed: true, summary: {} as UsageSummary };
    });

    const response = await queryHandler(jsonApiEvent({ query: "hello" }));

    expect(response.statusCode).toBe(200);
    expect(rateWritesAtUsageCheck).toBe(0);
  });

  it("answers the rate limit first when both limits refuse", async () => {
    dynamoMock
      .on(GetCommand)
      .resolves({ Item: { tokens: 0, lastRefill: new Date().toISOString() } });
    vi.mocked(checkUsageLimit).mockResolvedValueOnce({
      allowed: false,
      summary: {} as UsageSummary,
    });

    const response = await queryHandler(jsonApiEvent({ query: "hello" }));

    expect(response.statusCode).toBe(429);
    expect(response.headers?.["X-RateLimit-Remaining"]).toBe("0");
    expect(JSON.parse(response.body!).error).toBe(
      "Rate limit exceeded. Try again later.",
    );
    expect(bedrockMock.commandCalls(InvokeModelCommand)).toHaveLength(0);
  });

  it("searches while the embed usage write lands, and waits for it on failure", async () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    let billed = false;
    let billedAtSearch = true;
    dynamoMock.on(UpdateCommand).callsFake(async () => {
      await new Promise((resolve) => {
        setImmediate(resolve);
      });
      billed = true;
      return {};
    });
    vectorsMock.on(QueryVectorsCommand).callsFake(async () => {
      billedAtSearch = billed;
      throw new Error("search unavailable");
    });

    const response = await queryHandler(jsonApiEvent({ query: "hello" }));
    consoleError.mockRestore();

    expect(response.statusCode).toBe(500);
    expect(billedAtSearch).toBe(false);
    expect(billed).toBe(true);
    const writes = dynamoMock.commandCalls(UpdateCommand);
    expect(
      writes.some((call) =>
        call.args[0].input.UpdateExpression?.includes("queryOps"),
      ),
    ).toBe(false);
  });
});
