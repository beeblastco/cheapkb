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

import { apiEvent, bedrockEmbeddings, jsonApiEvent } from "./helpers/events";
import { callRust, limits, rustHandler, stubLimits } from "./helpers/rust";

const queryHandler = rustHandler("query");

const s3Mock = mockClient(S3Client);
const vectorsMock = mockClient(S3VectorsClient);
const dynamoMock = mockClient(DynamoDBDocumentClient);
const bedrockMock = mockClient(BedrockRuntimeClient);

describe("query tenant filter", () => {
  it("keeps filters within the 100 constraints S3 Vectors accepts", async () => {
    const values = (count: number): string[] =>
      Array.from({ length: count }, (_, index) => `v${index}`);

    await callRust("buildFilter", { tags: { $in: values(98) } }, "owner");
    await expect(
      callRust("buildFilter", { tags: { $in: values(99) } }, "owner"),
    ).rejects.toThrow("at most 98 values");
    await expect(
      callRust(
        "buildFilter",
        { tags: { $in: values(50) }, authors: { $in: values(49) } },
        "owner",
      ),
    ).rejects.toThrow("at most 98 values");
  });
});

describe("query handler usage", () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    process.env.TABLE_NAME = "test-table";
    process.env.ACCOUNTS_TABLE_NAME = "test-accounts-table";
    process.env.RATE_LIMITS_TABLE_NAME = "test-rate-limits-table";
    process.env.VECTOR_BUCKET_NAME = "test-vector-bucket";
    process.env.VECTOR_INDEX_NAME = "test-index";
    process.env.STORAGE_BUCKET_NAME = "test-storage-bucket";
    process.env.BEDROCK_EMBEDDING_MODEL = "us.cohere.embed-v4:0";
    process.env.EMBEDDING_DIMENSION = "3";

    stubLimits("checkUsageLimit");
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
        cheapkbUserId: "owner",
      }),
    );
  });

  it.each([
    ["the profile", "", ["us."], 200, ["us.", ""]],
    ["both limits", "", ["us.", ""], 503, ["us.", "", "us."]],
    [
      "both but not the spare",
      "global.",
      ["us.", ""],
      200,
      ["us.", "", "global."],
    ],
    [
      "the spare too",
      "global.",
      ["us.", "", "global."],
      503,
      ["us.", "", "global.", "us."],
    ],
  ])(
    "answers a search from the next limit when Bedrock refuses %s",
    async (name, spare, refused, status, asked) => {
      const model = "cohere.embed-v4:0";
      vi.stubEnv("BEDROCK_SPARE_MODEL", spare && spare + model);
      const answer = bedrockEmbeddings([[0.1, 0.2, 0.3]], 11);
      bedrockMock.send.callsFake(async (command) => {
        if (
          refused.some((prefix) => command.input.modelId === prefix + model)
        ) {
          throw Object.assign(new Error("Too many requests"), {
            name: "ThrottlingException",
            $metadata: { httpStatusCode: 429 },
          });
        }
        return answer(command);
      });

      const response = await queryHandler(
        jsonApiEvent({ query: `lanterns past ${name}` }),
      );

      expect(response.statusCode).toBe(status);
      expect(
        bedrockMock
          .commandCalls(InvokeModelCommand)
          .map((call) => call.args[0].input.modelId),
      ).toEqual(asked.map((prefix) => prefix + model));
      // Vectors are stored under the profile's name, whichever limit the query used.
      expect(
        vectorsMock
          .commandCalls(QueryVectorsCommand)
          .map((call) => JSON.stringify(call.args[0].input.filter)),
      ).toEqual(status === 200 ? [expect.stringContaining(`us.${model}`)] : []);
    },
  );

  it.each(["AccessDeniedException", "ValidationException"])(
    "asks the spare when the region itself answers %s",
    async (name) => {
      const model = "cohere.embed-v4:0";
      vi.stubEnv("BEDROCK_SPARE_MODEL", `global.${model}`);
      const answer = bedrockEmbeddings([[0.1, 0.2, 0.3]], 11);
      bedrockMock.send.callsFake(async (command) => {
        const { modelId } = command.input;
        if (modelId === `global.${model}`) return answer(command);
        throw Object.assign(new Error("No"), {
          name: modelId === model ? name : "ThrottlingException",
          $metadata: { httpStatusCode: modelId === model ? 400 : 429 },
        });
      });

      const response = await queryHandler(
        jsonApiEvent({ query: `quarry ${name}` }),
      );

      expect(response.statusCode).toBe(200);
      expect(
        bedrockMock
          .commandCalls(InvokeModelCommand)
          .map((call) => call.args[0].input.modelId),
      ).toEqual([`us.${model}`, model, `global.${model}`]);
    },
  );

  it("asks once more, and only the profile, when Bedrock fails without refusing", async () => {
    bedrockMock.on(InvokeModelCommand).rejects(
      Object.assign(new Error("Internal"), {
        name: "InternalServerException",
        $metadata: { httpStatusCode: 500 },
      }),
    );

    const response = await queryHandler(jsonApiEvent({ query: "harbour" }));

    expect(response.statusCode).toBe(500);
    expect(
      bedrockMock
        .commandCalls(InvokeModelCommand)
        .map((call) => call.args[0].input.modelId),
    ).toEqual(["us.cohere.embed-v4:0", "us.cohere.embed-v4:0"]);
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
          distance: 0.41610199213027954,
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
    expect(result.score).toBe(0.5838980078697205);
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

  // JSON.parse reads 1e999 as Infinity, which S3 Vectors refuses.
  it.each(["1e999", '{"$eq":1e999}', '{"$in":[1e999]}'])(
    "rejects a filter with the non-finite number %s",
    async (year) => {
      const response = await queryHandler(
        apiEvent({ body: `{"query":"hello","filters":{"year":${year}}}` }),
      );

      expect(response.statusCode).toBe(400);
      expect(bedrockMock.commandCalls(InvokeModelCommand)).toHaveLength(0);
    },
  );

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
    limits.checkUsageLimit.mockImplementationOnce(async () => {
      rateWritesAtUsageCheck = dynamoMock.commandCalls(PutCommand).length;
      return { allowed: true };
    });

    const response = await queryHandler(jsonApiEvent({ query: "hello" }));

    expect(response.statusCode).toBe(200);
    expect(rateWritesAtUsageCheck).toBe(0);
  });

  it("answers the rate limit first when both limits refuse", async () => {
    dynamoMock
      .on(GetCommand)
      .resolves({ Item: { tokens: 0, lastRefill: new Date().toISOString() } });
    limits.checkUsageLimit.mockResolvedValueOnce({
      allowed: false,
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
        setTimeout(resolve, 100);
      });
      billed = true;
      return {};
    });
    vectorsMock.on(QueryVectorsCommand).callsFake(async () => {
      billedAtSearch = billed;
      throw new Error("search unavailable");
    });

    // A query no other test sends, since a repeat is not embedded or billed again.
    const response = await queryHandler(
      jsonApiEvent({ query: "billed while searching" }),
    );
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

  it("embeds a repeated text query once per customer and bills it once", async () => {
    dynamoMock.on(UpdateCommand).resolves({});
    const search = (userId: string, filters?: object) => {
      const event = jsonApiEvent({ query: "repeated", filters: filters });
      return queryHandler({
        ...event,
        requestContext: {
          ...event.requestContext,
          authorizer: { lambda: { userId: userId } },
        },
      });
    };
    const embedded = (): unknown[] =>
      bedrockMock
        .commandCalls(InvokeModelCommand)
        .map((call) => JSON.parse(String(call.args[0].input.requestMetadata)))
        .map((metadata) => metadata.cheapkbUserId);

    expect((await search("first")).statusCode).toBe(200);
    bedrockMock.send.callsFake(bedrockEmbeddings([[0.7, 0.8, 0.9]], 11));
    expect((await search("first", { year: 2026 })).statusCode).toBe(200);
    expect(embedded()).toEqual(["first"]);
    expect((await search("second")).statusCode).toBe(200);
    expect(embedded()).toEqual(["first", "second"]);

    const vectors = vectorsMock
      .commandCalls(QueryVectorsCommand)
      .map((call) => call.args[0].input.queryVector?.float32);
    expect(vectors).toEqual([
      [0.1, 0.2, 0.3],
      [0.1, 0.2, 0.3],
      [0.7, 0.8, 0.9],
    ]);
    const usage = dynamoMock
      .commandCalls(UpdateCommand)
      .map((call) => String(call.args[0].input.UpdateExpression));
    expect(usage.filter((write) => write.includes("embedTokens"))).toHaveLength(
      2,
    );
    expect(usage.filter((write) => write.includes("queryOps"))).toHaveLength(3);
  });
});
