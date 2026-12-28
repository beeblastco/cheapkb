import {
  BedrockRuntimeClient,
  InvokeModelCommand,
} from "@aws-sdk/client-bedrock-runtime";
import {
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import {
  DeleteVectorsCommand,
  PutVectorsCommand,
  S3VectorsClient,
} from "@aws-sdk/client-s3vectors";
import {
  SendMessageBatchCommand,
  SendMessageCommand,
  SQSClient,
} from "@aws-sdk/client-sqs";
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  TransactWriteCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  ConditionalCheckFailedException,
  TransactionCanceledException,
} from "@aws-sdk/client-dynamodb";
import { marshall } from "@aws-sdk/util-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { bedrockEmbeddings, sqsEvent } from "./helpers/events";
import { rustHandler } from "./helpers/rust";

const chunk = rustHandler("chunk");
const embed = rustHandler("embed");
const parse = rustHandler("parse");

const bedrockMock = mockClient(BedrockRuntimeClient);
const dynamoMock = mockClient(DynamoDBDocumentClient);
const s3Mock = mockClient(S3Client);
const sqsMock = mockClient(SQSClient);
const vectorsMock = mockClient(S3VectorsClient);

const CHUNKED_AT = "2026-01-01T00:00:00.000Z";

function cancelled(...codes: string[]): Error {
  return new TransactionCanceledException({
    message: "Transaction cancelled",
    $metadata: { httpStatusCode: 400 },
    CancellationReasons: codes.map((code) => ({ Code: code })),
  });
}

function embedMessage(
  documentId: string,
  chunkId: string,
  fields: Record<string, unknown> = { modality: "text", text: "hello" },
): string {
  return JSON.stringify({
    stage: "embed",
    documentId: documentId,
    chunkId: chunkId,
    createdAt: CHUNKED_AT,
    pageStart: 1,
    pageEnd: 1,
    ...fields,
  });
}

function throttled(name = "ThrottlingException", status = 429): Error {
  return Object.assign(new Error("Too many tokens"), {
    name: name,
    $metadata: { httpStatusCode: status },
  });
}

describe("multimodal pipeline", () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    process.env.ACCOUNTS_TABLE_NAME = "accounts";
    process.env.BEDROCK_EMBEDDING_MODEL = "us.cohere.embed-v4:0";
    process.env.EMBEDDING_DIMENSION = "3";
    process.env.STORAGE_BUCKET_NAME = "storage";
    process.env.TABLE_NAME = "meta";
    process.env.VECTOR_BUCKET_NAME = "vectors";
    process.env.VECTOR_INDEX_NAME = "default";
    bedrockMock.reset();
    dynamoMock.reset();
    s3Mock.reset();
    sqsMock.reset();
    vectorsMock.reset();
  });

  it("validates an image and queues an image manifest for chunking", async () => {
    const png = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ]);
    s3Mock.on(GetObjectCommand).resolves({
      Body: { transformToByteArray: async () => png } as any,
    });
    s3Mock.on(PutObjectCommand).resolves({});
    dynamoMock.on(UpdateCommand).resolves({});
    sqsMock.on(SendMessageCommand).resolves({});

    const result = await parse(
      sqsEvent(
        "parse-image",
        JSON.stringify({
          documentId: "doc-1",
          sourceKey: "raw/doc-1/photo.png",
          mimeType: "image/png",
        }),
      ),
    );

    expect(result.batchItemFailures).toEqual([]);
    // Only the magic bytes are read; the embed stage downloads the whole image.
    expect(s3Mock.commandCalls(GetObjectCommand)[0].args[0].input.Range).toBe(
      "bytes=0-15",
    );
    const manifest = JSON.parse(
      String(s3Mock.commandCalls(PutObjectCommand)[0].args[0].input.Body),
    );
    expect(manifest).toEqual(
      expect.objectContaining({
        modality: "image",
        mimeType: "image/png",
        sourceKey: "raw/doc-1/photo.png",
      }),
    );
    expect(
      JSON.parse(
        String(
          sqsMock.commandCalls(SendMessageCommand)[0].args[0].input.MessageBody,
        ),
      ),
    ).toEqual(
      expect.objectContaining({
        stage: "chunk",
        parsedKey: "parsed/doc-1/v1/image.json",
      }),
    );
  });

  it("embeds image bytes with Cohere and keeps searchable metadata", async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    s3Mock.on(GetObjectCommand).resolves({
      Body: { transformToByteArray: async () => png } as any,
    });
    bedrockMock.send.callsFake(bedrockEmbeddings([[0.1, 0.2, 0.3]], 321));
    vectorsMock.on(PutVectorsCommand).resolves({});
    dynamoMock.on(UpdateCommand).resolves({});
    dynamoMock.on(GetCommand).callsFake((input) =>
      input.Key?.sk === "META"
        ? {
            Item: {
              userId: "user-1",
              title: "Product photo",
              tags: ["catalog"],
              sourceKey: "raw/doc-1/photo.png",
              mimeType: "image/png",
              chunkCount: 1,
              embeddedCount: 1,
            },
          }
        : {},
    );

    const result = await embed(
      sqsEvent(
        "embed-image",
        embedMessage("doc-1", "image_doc-1_0", { modality: "image" }),
      ),
    );

    expect(result.batchItemFailures).toEqual([]);
    // The only S3 read left in embedding is the image itself.
    expect(
      s3Mock
        .commandCalls(GetObjectCommand)
        .map((call) => call.args[0].input.Key),
    ).toEqual(["raw/doc-1/photo.png"]);
    const invocation =
      bedrockMock.commandCalls(InvokeModelCommand)[0].args[0].input;
    const request = JSON.parse(String(invocation.body));
    expect(invocation.modelId).toBe("us.cohere.embed-v4:0");
    expect(invocation.trace).toBe("ENABLED");
    expect(JSON.parse(String(invocation.requestMetadata))).toEqual(
      expect.objectContaining({
        cheapkbOperation: "ingest",
        cheapkbInputModality: "image",
        cheapkbUsageCategory: "embed",
        cheapkbUserId: "user-1",
      }),
    );
    expect(request).toEqual(
      expect.objectContaining({
        input_type: "search_document",
        embedding_types: ["float"],
        output_dimension: 3,
      }),
    );
    expect(request.inputs[0].content).toEqual([
      { type: "text", text: "Product photo\nTags: catalog" },
      {
        type: "image_url",
        image_url: {
          url: `data:image/png;base64,${Buffer.from(png).toString("base64")}`,
        },
      },
    ]);
    const vector =
      vectorsMock.commandCalls(PutVectorsCommand)[0].args[0].input.vectors?.[0];
    expect(vector?.metadata).toEqual(
      expect.objectContaining({
        modality: "image",
        mimeType: "image/png",
        sourceKey: "raw/doc-1/photo.png",
      }),
    );
    const usage = dynamoMock
      .commandCalls(UpdateCommand)
      .find((call) => call.args[0].input.TableName === "accounts");
    expect(usage?.args[0].input.ExpressionAttributeValues?.[":u"]).toBe(321);
  });

  it("embeds inline text chunks with document fields from one META read", async () => {
    bedrockMock.send.callsFake(
      bedrockEmbeddings(
        [
          [0.1, 0.2, 0.3],
          [0.4, 0.5, 0.6],
        ],
        4,
      ),
    );
    vectorsMock.on(PutVectorsCommand).resolves({});
    dynamoMock.on(TransactWriteCommand).resolves({});
    dynamoMock.on(UpdateCommand).resolves({});
    dynamoMock.on(GetCommand).callsFake((input) =>
      input.Key?.sk === "META"
        ? {
            Item: {
              userId: "user-1",
              title: "Report",
              tags: ["finance"],
              sourceKey: "raw/doc-1/report.pdf",
              mimeType: "application/pdf",
            },
          }
        : {},
    );
    const first = sqsEvent(
      "embed-text-1",
      embedMessage("doc-1", "chunk_doc-1_0", {
        modality: "text",
        text: "First chunk",
        tokenCount: 2,
      }),
    );
    const second = sqsEvent(
      "embed-text-2",
      embedMessage("doc-1", "chunk_doc-1_1", {
        modality: "text",
        text: "Second chunk",
        tokenCount: 2,
      }),
    );

    const result = await embed({
      Records: [...first.Records, ...second.Records],
    });

    expect(result.batchItemFailures).toEqual([]);
    expect(s3Mock.calls()).toHaveLength(0);
    const metaReads = dynamoMock
      .commandCalls(GetCommand)
      .filter((call) => call.args[0].input.Key?.sk === "META");
    // One read for the document fields, one strong read to settle the status.
    expect(metaReads).toHaveLength(2);
    const written =
      vectorsMock.commandCalls(PutVectorsCommand)[0].args[0].input.vectors;
    expect(written?.map((vector) => vector.metadata)).toEqual([
      expect.objectContaining({
        text: "First chunk",
        chunkPreview: "First chunk",
        title: "Report",
        tags: ["finance"],
        sourceKey: "raw/doc-1/report.pdf",
      }),
      expect.objectContaining({ text: "Second chunk" }),
    ]);
  });

  it("stores the full chunk text in vector metadata up to 32 KB", async () => {
    // Each character is 3 bytes, so the cut must back off to a whole character.
    const text = "報".repeat(20_000);
    bedrockMock.send.callsFake(bedrockEmbeddings([[0.1, 0.2, 0.3]], 1));
    vectorsMock.on(PutVectorsCommand).resolves({});
    dynamoMock.on(TransactWriteCommand).resolves({});
    dynamoMock.on(UpdateCommand).resolves({});
    dynamoMock.on(GetCommand).resolves({ Item: { userId: "user-1" } });

    await embed(
      sqsEvent(
        "embed-long",
        embedMessage("doc-1", "chunk_doc-1_0", {
          modality: "text",
          text: text,
          tokenCount: 20_000,
        }),
      ),
    );

    const metadata = vectorsMock.commandCalls(PutVectorsCommand)[0].args[0]
      .input.vectors?.[0].metadata as Record<string, string>;
    expect(metadata.text).toBe("報".repeat(Math.floor((32 * 1024) / 3)));
    expect(Buffer.byteLength(metadata.text)).toBeLessThanOrEqual(32 * 1024);
    expect(metadata.chunkPreview).toBe("報".repeat(200));
  });

  it("batches multiple images into one Cohere request", async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    s3Mock.on(GetObjectCommand).resolves({
      Body: { transformToByteArray: async () => png } as any,
    });
    bedrockMock.send.callsFake(
      bedrockEmbeddings(
        [
          [0.1, 0.2, 0.3],
          [0.4, 0.5, 0.6],
        ],
        642,
      ),
    );
    vectorsMock.on(PutVectorsCommand).resolves({});
    dynamoMock.on(UpdateCommand).resolves({});
    dynamoMock.on(GetCommand).callsFake((input) => {
      if (input.Key?.sk !== "META") return {};
      const documentId = String(input.Key.pk).replace("DOC#", "");
      return {
        Item: {
          userId: "user-1",
          title: `Photo ${documentId}`,
          sourceKey: `raw/${documentId}/photo.png`,
          mimeType: "image/png",
          chunkCount: 1,
          embeddedCount: 1,
        },
      };
    });
    const first = sqsEvent(
      "embed-image-1",
      embedMessage("doc-1", "image_doc-1_0", { modality: "image" }),
    );
    const second = sqsEvent(
      "embed-image-2",
      embedMessage("doc-2", "image_doc-2_0", { modality: "image" }),
    );

    const result = await embed({
      Records: [...first.Records, ...second.Records],
    });

    expect(result.batchItemFailures).toEqual([]);
    expect(bedrockMock.commandCalls(InvokeModelCommand)).toHaveLength(1);
    const request = JSON.parse(
      String(
        bedrockMock.commandCalls(InvokeModelCommand)[0].args[0].input.body,
      ),
    );
    expect(request.inputs).toHaveLength(2);
    expect(
      request.inputs.every((input: { content: Array<{ type: string }> }) =>
        input.content.some((part) => part.type === "image_url"),
      ),
    ).toBe(true);
    expect(
      vectorsMock.commandCalls(PutVectorsCommand)[0].args[0].input.vectors,
    ).toHaveLength(2);
  });

  it("fails a picture Bedrock refuses at once and embeds the rest of its batch", async () => {
    const body = (text: string) =>
      ({ transformToByteArray: async () => Buffer.from(text) }) as any;
    s3Mock.on(GetObjectCommand).callsFake((input) => ({
      Body: body(input.Key.includes("doc-1") ? "broken" : "picture"),
    }));
    const embedded = bedrockEmbeddings([[0.1, 0.2, 0.3]], 1);
    bedrockMock.send.callsFake(async (command) => {
      const broken = Buffer.from("broken").toString("base64");
      if (String(command.input.body).includes(broken)) {
        throw throttled("ValidationException", 400);
      }
      return embedded(command);
    });
    vectorsMock.on(PutVectorsCommand).resolves({});
    dynamoMock.on(TransactWriteCommand).resolves({});
    dynamoMock.on(UpdateCommand).resolves({});
    dynamoMock.on(GetCommand).callsFake((input) => ({
      Item: {
        userId: "user-1",
        sourceKey: `raw/${input.Key.pk}/photo.png`,
        mimeType: "image/png",
        chunkCount: 1,
        embeddedCount: 1,
      },
    }));
    const image = { modality: "image" };
    const first = sqsEvent("embed-1", embedMessage("doc-1", "image-1", image));
    const second = sqsEvent("embed-2", embedMessage("doc-2", "image-2", image));

    const result = await embed({
      Records: [...first.Records, ...second.Records],
    });

    // The refused message is not returned, since every retry would be refused too.
    expect(result.batchItemFailures).toEqual([]);
    const settled = dynamoMock
      .commandCalls(UpdateCommand)
      .map((call) => call.args[0].input)
      .filter((input) => input.ExpressionAttributeValues?.[":s"]);
    expect(
      settled.map((input) => [
        input.Key?.pk,
        input.ExpressionAttributeValues?.[":s"],
        input.ExpressionAttributeValues?.[":e"],
      ]),
    ).toEqual(
      expect.arrayContaining([
        ["DOC#doc-2", "EMBEDDED", undefined],
        [
          "DOC#doc-1",
          "FAILED",
          "Could not read this image. Check that it opens, then upload it again.",
        ],
      ]),
    );
    expect(settled).toHaveLength(2);
  });

  it.each([
    ["a picture on an outage", "image", "InternalServerException", 500],
    ["a text chunk Bedrock refuses", "text", "ValidationException", 400],
  ])("returns %s to SQS", async (_, modality, name, status) => {
    s3Mock.on(GetObjectCommand).resolves({
      Body: { transformToByteArray: async () => Buffer.from("picture") } as any,
    });
    bedrockMock.on(InvokeModelCommand).rejects(throttled(name, status));
    dynamoMock.on(UpdateCommand).resolves({});
    dynamoMock.on(GetCommand).resolves({
      Item: {
        userId: "user-1",
        sourceKey: "raw/doc-1/photo.png",
        mimeType: "image/png",
      },
    });
    const body = embedMessage("doc-1", "chunk-1", {
      modality: modality,
      text: "hello",
    });

    const result = await embed(sqsEvent("embed-1", body));

    expect(result.batchItemFailures).toEqual([{ itemIdentifier: "embed-1" }]);
    const recorded = dynamoMock.commandCalls(UpdateCommand)[1].args[0].input;
    expect(recorded.ExpressionAttributeValues).toMatchObject({
      ":e": "Embedding failed. Reindex to try again.",
      ":r": 1,
    });
    expect(recorded.ExpressionAttributeValues?.[":s"]).toBeUndefined();
  });

  it("repairs document status on retry without embedding an accounted chunk again", async () => {
    bedrockMock.send.callsFake(bedrockEmbeddings([[0.1, 0.2, 0.3]], 1));
    vectorsMock.on(PutVectorsCommand).resolves({});
    let chunkStatus = "QUEUED";
    dynamoMock.on(TransactWriteCommand).callsFake(() => {
      chunkStatus = "EMBEDDED";
      return {};
    });
    dynamoMock.on(UpdateCommand).callsFake((input) => {
      if (input.Key?.sk === "CHUNK#chunk-1" && chunkStatus === "EMBEDDED") {
        throw new ConditionalCheckFailedException({
          $metadata: {},
          message: "embedded",
          Item: { createdAt: { S: CHUNKED_AT }, status: { S: "EMBEDDED" } },
        });
      }
      return {};
    });
    let settles = 0;
    dynamoMock.on(GetCommand).callsFake((input) => {
      const isSettle = input.Key?.sk === "META" && input.ConsistentRead;
      if (isSettle) settles += 1;
      // The read that settles the document fails after the chunk was embedded.
      if (isSettle && settles === 1) throw new Error("metadata unavailable");
      return { Item: { userId: "user-1", chunkCount: 1, embeddedCount: 1 } };
    });
    const body = embedMessage("doc-1", "chunk-1");

    const first = await embed(sqsEvent("embed-1", body, 1));
    const second = await embed(sqsEvent("embed-1", body, 2));

    expect(first.batchItemFailures).toEqual([{ itemIdentifier: "embed-1" }]);
    expect(second.batchItemFailures).toEqual([]);
    expect(bedrockMock.commandCalls(InvokeModelCommand)).toHaveLength(1);
    expect(vectorsMock.commandCalls(PutVectorsCommand)).toHaveLength(1);
  });

  it("reads the embedded count strongly before marking the document EMBEDDED", async () => {
    bedrockMock.send.callsFake(bedrockEmbeddings([[0.1, 0.2, 0.3]], 1));
    vectorsMock.on(PutVectorsCommand).resolves({});
    dynamoMock.on(TransactWriteCommand).resolves({});
    dynamoMock.on(UpdateCommand).resolves({});
    dynamoMock.on(GetCommand).resolves({
      Item: { userId: "user-1", chunkCount: 1, embeddedCount: 1 },
    });

    await embed(sqsEvent("embed-strong", embedMessage("doc-1", "chunk-1")));

    const metaReads = dynamoMock
      .commandCalls(GetCommand)
      .filter((call) => call.args[0].input.Key?.sk === "META");
    expect(metaReads).toHaveLength(2);
    expect(metaReads[1].args[0].input.ConsistentRead).toBe(true);
  });

  it("keeps filterable vector metadata under 2 KB for the largest inputs", async () => {
    const long = (char: string, length: number): string => char.repeat(length);
    bedrockMock.send.callsFake(bedrockEmbeddings([[0.1, 0.2, 0.3]], 1));
    vectorsMock.on(PutVectorsCommand).resolves({});
    dynamoMock.on(TransactWriteCommand).resolves({});
    dynamoMock.on(UpdateCommand).resolves({});
    dynamoMock.on(GetCommand).callsFake((input) =>
      input.Key?.sk === "META"
        ? {
            Item: {
              userId: "user-1",
              title: long("t", 200),
              tags: Array.from(
                { length: 20 },
                (_, i) => `${i}${long("g", 99)}`,
              ),
              authors: Array.from({ length: 20 }, () => long("a", 100)),
              year: 2024,
              mimeType: "application/pdf",
              sourceKey: `raw/doc-1/${long("f", 255)}`,
            },
          }
        : {},
    );

    await embed(sqsEvent("embed-large", embedMessage("doc-1", "chunk-1")));

    const metadata = vectorsMock.commandCalls(PutVectorsCommand)[0].args[0]
      .input.vectors?.[0].metadata as Record<string, unknown>;
    const filterable = {
      ...metadata,
      chunkPreview: undefined,
      text: undefined,
    };
    expect(Buffer.byteLength(JSON.stringify(filterable))).toBeLessThanOrEqual(
      2048,
    );
    expect(metadata).toEqual(
      expect.objectContaining({
        documentId: "doc-1",
        userId: "user-1",
        embeddingModel: "us.cohere.embed-v4:0",
        title: long("t", 200),
        year: 2024,
        text: "hello",
        // The file link is kept before the long fields are trimmed.
        sourceKey: `raw/doc-1/${long("f", 255)}`,
      }),
    );
    // Tags are kept in order until the budget runs out.
    expect((metadata.tags as string[])[0]).toBe(`0${long("g", 99)}`);
  });

  it.each([
    [
      "already embedded",
      { createdAt: { S: CHUNKED_AT }, status: { S: "EMBEDDED" } },
      true,
    ],
    [
      "claimed by another delivery",
      {
        createdAt: { S: CHUNKED_AT },
        status: { S: "QUEUED" },
        embedClaimedAt: { N: String(Date.now()) },
      },
      false,
    ],
    [
      "re-chunked since the message was sent",
      { createdAt: { S: "2026-02-01T00:00:00.000Z" }, status: { S: "QUEUED" } },
      false,
    ],
    ["gone", undefined, false],
  ])(
    "drops a chunk whose claim finds it %s without calling Bedrock",
    async (_, item, reconciles) => {
      dynamoMock.on(GetCommand).resolves({
        Item: { userId: "user-1", chunkCount: 1, embeddedCount: 1 },
      });
      dynamoMock.on(UpdateCommand).callsFake((input) => {
        if (input.Key?.sk === "META") return {};
        throw new ConditionalCheckFailedException({
          $metadata: {},
          message: "The conditional request failed",
          Item: item,
        });
      });

      const result = await embed(
        sqsEvent("embed-dup", embedMessage("doc-1", "chunk-1")),
      );

      expect(result.batchItemFailures).toEqual([]);
      expect(bedrockMock.commandCalls(InvokeModelCommand)).toHaveLength(0);
      const updates = dynamoMock
        .commandCalls(UpdateCommand)
        .map((call) => call.args[0].input);
      // The failed claim returns the row, so the chunk is never read first.
      expect(updates[0].ReturnValuesOnConditionCheckFailure).toBe("ALL_OLD");
      expect(
        dynamoMock
          .commandCalls(GetCommand)
          .filter((call) => call.args[0].input.Key?.sk !== "META"),
      ).toHaveLength(0);
      // Only an embedded chunk settles its document, as a retry after a crash would.
      expect(
        updates.some(
          (input) => input.ExpressionAttributeValues?.[":s"] === "EMBEDDED",
        ),
      ).toBe(reconciles);
    },
  );

  it("keeps embedded chunks when recording another chunk's error fails", async () => {
    bedrockMock.send.callsFake(bedrockEmbeddings([[0.1, 0.2, 0.3]], 1));
    vectorsMock.on(PutVectorsCommand).resolves({});
    dynamoMock.on(TransactWriteCommand).resolves({});
    dynamoMock.on(GetCommand).callsFake((input) => {
      if (input.Key?.pk === "DOC#doc-2") throw new Error("dynamo unavailable");
      return {
        Item: {
          userId: "user-1",
          chunkCount: 1,
          embeddedCount: 1,
          retryCount: 0,
        },
      };
    });
    dynamoMock.on(UpdateCommand).callsFake((input) => {
      if (input.Key?.pk === "DOC#doc-2") throw new Error("dynamo unavailable");
      return {};
    });

    const ok = sqsEvent("embed-ok", embedMessage("doc-1", "chunk-1"));
    const bad = sqsEvent("embed-bad", embedMessage("doc-2", "chunk-2"));

    const result = await embed({ Records: [...ok.Records, ...bad.Records] });

    expect(result.batchItemFailures).toEqual([{ itemIdentifier: "embed-bad" }]);
    expect(vectorsMock.commandCalls(PutVectorsCommand)).toHaveLength(1);
  });

  it.each(["cannot be committed", "cannot be read again to settle its status"])(
    "fails only the document that %s, not the rest of its batch",
    async (problem) => {
      bedrockMock.send.callsFake(
        bedrockEmbeddings(
          [
            [0.1, 0.2, 0.3],
            [0.4, 0.5, 0.6],
          ],
          2,
        ),
      );
      vectorsMock.on(PutVectorsCommand).resolves({});
      dynamoMock.on(UpdateCommand).resolves({});
      dynamoMock.on(TransactWriteCommand).callsFake((input) => {
        const { pk } = input.TransactItems[0].Update.Key;
        if (problem === "cannot be committed" && pk === "DOC#doc-1") {
          throw new Error("dynamo unavailable");
        }
        return {};
      });
      dynamoMock.on(GetCommand).callsFake((input) => {
        if (
          problem !== "cannot be committed" &&
          input.ConsistentRead &&
          input.Key.pk === "DOC#doc-1"
        ) {
          throw new Error("dynamo unavailable");
        }
        return { Item: { userId: "user-1", chunkCount: 1, embeddedCount: 1 } };
      });
      const first = sqsEvent("embed-1", embedMessage("doc-1", "chunk-1"));
      const second = sqsEvent("embed-2", embedMessage("doc-2", "chunk-2"));

      const result = await embed({
        Records: [...first.Records, ...second.Records],
      });

      expect(result.batchItemFailures).toEqual([{ itemIdentifier: "embed-1" }]);
      const settled = dynamoMock
        .commandCalls(UpdateCommand)
        .map((call) => call.args[0].input)
        .filter(
          (input) => input.ExpressionAttributeValues?.[":s"] === "EMBEDDED",
        )
        .map((input) => input.Key?.pk);
      expect(settled).toEqual(["DOC#doc-2"]);
    },
  );

  it("removes a vector written after its document was deleted", async () => {
    bedrockMock.send.callsFake(bedrockEmbeddings([[0.1, 0.2, 0.3]], 2));
    vectorsMock.on(PutVectorsCommand).resolves({});
    vectorsMock.on(DeleteVectorsCommand).resolves({});
    dynamoMock.on(TransactWriteCommand).callsFake((input) => {
      if (input.TransactItems?.[0]?.Update?.Key?.sk?.startsWith("CHUNK#")) {
        const error = new Error("cancelled");
        error.name = "TransactionCanceledException";
        throw error;
      }
      return {};
    });
    let metadataReads = 0;
    dynamoMock.on(GetCommand).callsFake((input) => {
      // The chunk row still exists, so only the document says it is going.
      if (input.Key?.sk !== "META") return { Item: { ...input.Key } };
      metadataReads += 1;
      // The delete lands between loading the chunk and marking it embedded.
      return {
        Item: {
          userId: "user-1",
          status: metadataReads === 1 ? "EMBEDDING" : "DELETING",
        },
      };
    });

    const result = await embed(
      sqsEvent(
        "embed-deleted",
        embedMessage("doc-1", "chunk_doc-1_0", {
          modality: "text",
          text: "Deleted text",
          tokenCount: 2,
        }),
      ),
    );

    expect(result.batchItemFailures).toEqual([]);
    expect(
      vectorsMock.commandCalls(DeleteVectorsCommand)[0].args[0].input.keys,
    ).toEqual(["chunk_doc-1_0"]);
  });

  it("removes a vector whose chunk row a shorter re-chunk deleted", async () => {
    bedrockMock.send.callsFake(bedrockEmbeddings([[0.1, 0.2, 0.3]], 2));
    vectorsMock.on(PutVectorsCommand).resolves({});
    vectorsMock.on(DeleteVectorsCommand).resolves({});
    dynamoMock.on(TransactWriteCommand).callsFake((input) => {
      if (input.TransactItems?.[0]?.Update?.Key?.sk?.startsWith("CHUNK#")) {
        const error = new Error("cancelled");
        error.name = "TransactionCanceledException";
        throw error;
      }
      return {};
    });
    dynamoMock
      .on(GetCommand)
      .callsFake((input) =>
        input.Key?.sk === "META"
          ? { Item: { userId: "user-1", status: "EMBEDDING" } }
          : {},
      );

    const result = await embed(
      sqsEvent(
        "embed-surplus",
        embedMessage("doc-1", "chunk_doc-1_5", {
          modality: "text",
          text: "Surplus text",
          tokenCount: 2,
        }),
      ),
    );

    expect(result.batchItemFailures).toEqual([]);
    expect(
      vectorsMock.commandCalls(DeleteVectorsCommand)[0].args[0].input.keys,
    ).toEqual(["chunk_doc-1_5"]);
  });

  it("marks a document's chunks EMBEDDED in one transaction", async () => {
    bedrockMock.send.callsFake(
      bedrockEmbeddings(
        [
          [0.1, 0.2, 0.3],
          [0.4, 0.5, 0.6],
        ],
        2,
      ),
    );
    vectorsMock.on(PutVectorsCommand).resolves({});
    dynamoMock.on(TransactWriteCommand).resolves({});
    dynamoMock.on(UpdateCommand).resolves({});
    dynamoMock.on(GetCommand).resolves({ Item: { userId: "user-1" } });
    const first = sqsEvent("embed-a", embedMessage("doc-1", "chunk_doc-1_0"));
    const second = sqsEvent("embed-b", embedMessage("doc-1", "chunk_doc-1_1"));

    const result = await embed({
      Records: [...first.Records, ...second.Records],
    });

    expect(result.batchItemFailures).toEqual([]);
    const transactions = dynamoMock.commandCalls(TransactWriteCommand);
    expect(transactions).toHaveLength(1);
    const items = transactions[0].args[0].input.TransactItems ?? [];
    expect(items.map((item) => item.Update?.Key?.sk)).toEqual([
      "CHUNK#chunk_doc-1_0",
      "CHUNK#chunk_doc-1_1",
      "META",
    ]);
    expect(items[2].Update?.UpdateExpression).toContain("ADD embeddedCount :n");
    expect(items[2].Update?.ExpressionAttributeValues?.[":n"]).toBe(2);
  });

  it("falls back to one chunk at a time when the batched transaction is cancelled", async () => {
    bedrockMock.send.callsFake(
      bedrockEmbeddings(
        [
          [0.1, 0.2, 0.3],
          [0.4, 0.5, 0.6],
        ],
        2,
      ),
    );
    vectorsMock.on(PutVectorsCommand).resolves({});
    vectorsMock.on(DeleteVectorsCommand).resolves({});
    dynamoMock.on(UpdateCommand).resolves({});
    // chunk_doc-1_0 was embedded by an earlier delivery, which cancels the group.
    dynamoMock.on(TransactWriteCommand).callsFake((input) => {
      const items = input.TransactItems ?? [];
      if (
        items.length > 2 ||
        items[0]?.Update?.Key?.sk === "CHUNK#chunk_doc-1_0"
      ) {
        const error = new Error("cancelled");
        error.name = "TransactionCanceledException";
        throw error;
      }
      return {};
    });
    dynamoMock
      .on(GetCommand)
      .callsFake((input) =>
        input.Key?.sk === "META"
          ? { Item: { userId: "user-1", status: "EMBEDDING" } }
          : { Item: { createdAt: CHUNKED_AT, status: "EMBEDDED" } },
      );
    const first = sqsEvent("embed-a", embedMessage("doc-1", "chunk_doc-1_0"));
    const second = sqsEvent("embed-b", embedMessage("doc-1", "chunk_doc-1_1"));

    const result = await embed({
      Records: [...first.Records, ...second.Records],
    });

    expect(result.batchItemFailures).toEqual([]);
    const transactions = dynamoMock
      .commandCalls(TransactWriteCommand)
      .map((call) => call.args[0].input.TransactItems?.length);
    expect(transactions).toEqual([3, 2, 2]);
    // The already embedded chunk is skipped, and the live document keeps its vectors.
    expect(vectorsMock.commandCalls(DeleteVectorsCommand)).toHaveLength(0);
  });

  it("sends the same transaction again when only other writes cancelled it", async () => {
    bedrockMock.send.callsFake(
      bedrockEmbeddings(
        [
          [0.1, 0.2, 0.3],
          [0.4, 0.5, 0.6],
        ],
        2,
      ),
    );
    vectorsMock.on(PutVectorsCommand).resolves({});
    dynamoMock.on(UpdateCommand).resolves({});
    dynamoMock
      .on(GetCommand)
      .resolves({ Item: { userId: "user-1", status: "EMBEDDING" } });
    // Two other batches of the document hold its META row, one after the other.
    dynamoMock
      .on(TransactWriteCommand)
      .rejectsOnce(cancelled("None", "None", "TransactionConflict"))
      .rejectsOnce(cancelled("None", "None", "TransactionConflict"))
      .resolves({});
    const first = sqsEvent("embed-a", embedMessage("doc-1", "chunk_doc-1_0"));
    const second = sqsEvent("embed-b", embedMessage("doc-1", "chunk_doc-1_1"));

    const result = await embed({
      Records: [...first.Records, ...second.Records],
    });

    expect(result.batchItemFailures).toEqual([]);
    const sent = dynamoMock
      .commandCalls(TransactWriteCommand)
      .map((call) => call.args[0].input.TransactItems);
    expect(sent).toHaveLength(3);
    expect(sent[0]).toHaveLength(3);
    expect(sent[1]).toEqual(sent[0]);
    expect(sent[2]).toEqual(sent[0]);
  });

  it("does not repeat a transaction that a condition also cancelled", async () => {
    bedrockMock.send.callsFake(bedrockEmbeddings([[0.1, 0.2, 0.3]], 2));
    vectorsMock.on(PutVectorsCommand).resolves({});
    dynamoMock.on(UpdateCommand).resolves({});
    dynamoMock
      .on(TransactWriteCommand)
      .rejects(cancelled("ConditionalCheckFailed", "TransactionConflict"));
    // Another delivery already marked the chunk, so nothing is left to count.
    dynamoMock
      .on(GetCommand)
      .callsFake((input) =>
        input.Key?.sk === "META"
          ? { Item: { userId: "user-1", status: "EMBEDDING" } }
          : { Item: { createdAt: CHUNKED_AT, status: "EMBEDDED" } },
      );

    const result = await embed(
      sqsEvent("embed-a", embedMessage("doc-1", "chunk_doc-1_0")),
    );

    expect(result.batchItemFailures).toEqual([]);
    const sizes = dynamoMock
      .commandCalls(TransactWriteCommand)
      .map((call) => call.args[0].input.TransactItems?.length);
    // The group, then its one chunk on its own.
    expect(sizes).toEqual([2, 2]);
  });

  it.each([
    ["ModelNotReadyException", 429],
    ["ServiceUnavailableException", 503],
    ["ThrottlingException", 429],
  ])(
    "sends chunks again with a delay instead of halving on %s",
    async (name, status) => {
      bedrockMock.on(InvokeModelCommand).rejects(throttled(name, status));
      dynamoMock.on(UpdateCommand).resolves({});
      dynamoMock.on(GetCommand).resolves({ Item: { userId: "user-1" } });
      let sentAt = 0;
      sqsMock.on(SendMessageBatchCommand).callsFake(() => {
        sentAt = Date.now();
        return {
          Successful: [
            { Id: "0", MessageId: "new-a", MD5OfMessageBody: "" },
            { Id: "1", MessageId: "new-b", MD5OfMessageBody: "" },
          ],
        };
      });
      const sweptBody = embedMessage("doc-1", "chunk_doc-1_1", {
        modality: "text",
        text: "world",
        sweeps: 1,
        throttles: 1,
      });
      const first = sqsEvent("embed-a", embedMessage("doc-1", "chunk_doc-1_0"));
      const second = sqsEvent("embed-b", sweptBody);

      const result = await embed({
        Records: [...first.Records, ...second.Records],
      });

      expect(result.batchItemFailures).toEqual([]);
      expect(bedrockMock.commandCalls(InvokeModelCommand)).toHaveLength(1);
      const updates = dynamoMock
        .commandCalls(UpdateCommand)
        .map((call) => call.args[0].input);
      expect(updates.map((update) => update.UpdateExpression)).toEqual([
        "SET embedClaimedAt = :now",
        "SET embedClaimedAt = :now",
        "REMOVE embedClaimedAt",
        "REMOVE embedClaimedAt",
      ]);
      // Only this delivery's own claim is released.
      expect(updates[2].ConditionExpression).toBe("embedClaimedAt = :mine");
      expect(updates[2].ExpressionAttributeValues?.[":mine"]).toBe(
        updates[0].ExpressionAttributeValues?.[":now"],
      );
      const [sent] = sqsMock.commandCalls(SendMessageBatchCommand);
      const entries = sent.args[0].input.Entries ?? [];
      expect(entries.map((entry) => JSON.parse(entry.MessageBody!))).toEqual([
        {
          ...JSON.parse(embedMessage("doc-1", "chunk_doc-1_0")),
          throttles: 1,
        },
        { ...JSON.parse(sweptBody), throttles: 2 },
      ]);
      // Small messages return at the next full 5 seconds, wherever they were sent from.
      const wait = entries[0].DelaySeconds ?? 0;
      expect(wait).toBeLessThanOrEqual(5);
      expect((sentAt + wait * 1000) % 5000).toBeLessThan(500);
      expect(entries[1].DelaySeconds).toBe(wait);
    },
  );

  it.each([
    ["answers", null, 0],
    ["is not allowed", "AccessDeniedException", 1],
    ["is out of its limit too", "ThrottlingException", 1],
  ])(
    "asks the spare profile once when the usual one refuses, and it %s",
    async (_name, error, resent) => {
      vi.stubEnv("BEDROCK_SPARE_MODEL", "global.cohere.embed-v4:0");
      const answer = bedrockEmbeddings([[0.1, 0.2, 0.3]], 11);
      bedrockMock.on(InvokeModelCommand).callsFake(async (input) => {
        if (input.modelId.startsWith("us.")) throw throttled();
        if (error) throw throttled(error, 403);
        return answer(new InvokeModelCommand(input));
      });
      dynamoMock.on(UpdateCommand).resolves({});
      dynamoMock.on(TransactWriteCommand).resolves({});
      dynamoMock.on(GetCommand).resolves({ Item: { userId: "user-1" } });
      vectorsMock.on(PutVectorsCommand).resolves({});
      sqsMock.on(SendMessageBatchCommand).resolves({
        Successful: [{ Id: "0", MessageId: "new-a", MD5OfMessageBody: "" }],
      });

      const result = await embed(
        sqsEvent("embed-a", embedMessage("doc-1", "chunk_doc-1_0")),
      );

      expect(result.batchItemFailures).toEqual([]);
      expect(
        bedrockMock
          .commandCalls(InvokeModelCommand)
          .map((call) => call.args[0].input.modelId),
      ).toEqual(["us.cohere.embed-v4:0", "global.cohere.embed-v4:0"]);
      expect(sqsMock.commandCalls(SendMessageBatchCommand)).toHaveLength(
        resent,
      );
      // Searches filter on the usual profile's name, so vectors keep it whoever made them.
      expect(
        vectorsMock
          .commandCalls(PutVectorsCommand)
          .flatMap((call) => call.args[0].input.vectors ?? [])
          .map((vector) => vector.metadata),
      ).toEqual(
        resent
          ? []
          : [
              expect.objectContaining({
                embeddingModel: "us.cohere.embed-v4:0",
              }),
            ],
      );
    },
  );

  it("embeds a message of many chunks in one request, and sends it again whole", async () => {
    const chunks = ["chunk_doc-1_0", "chunk_doc-1_1"].map((id) =>
      JSON.parse(embedMessage("doc-1", id)),
    );
    const body = JSON.stringify({
      stage: "embed",
      documentId: "doc-1",
      chunks: chunks,
    });
    dynamoMock.on(UpdateCommand).resolves({});
    dynamoMock.on(TransactWriteCommand).resolves({});
    dynamoMock.on(GetCommand).resolves({ Item: { userId: "user-1" } });
    vectorsMock.on(PutVectorsCommand).resolves({});
    sqsMock.on(SendMessageBatchCommand).resolves({
      Successful: [{ Id: "0", MessageId: "new-a", MD5OfMessageBody: "" }],
    });

    bedrockMock.on(InvokeModelCommand).rejects(throttled());
    const refused = await embed(sqsEvent("embed-a", body));
    const [sent] = sqsMock.commandCalls(SendMessageBatchCommand);
    const resent = sent.args[0].input.Entries!.map(
      (entry) => entry.MessageBody!,
    );
    bedrockMock.reset();
    bedrockMock.send.callsFake(
      bedrockEmbeddings(
        [
          [0.1, 0.2, 0.3],
          [0.4, 0.5, 0.6],
        ],
        2,
      ),
    );
    const embedded = await embed(sqsEvent("new-a", resent[0]));

    expect(resent.map((message) => JSON.parse(message))).toEqual([
      { ...JSON.parse(body), throttles: 1 },
    ]);
    expect([refused, embedded].map((r) => r.batchItemFailures)).toEqual([
      [],
      [],
    ]);
    expect(bedrockMock.send.callCount).toBe(1);
    expect(
      vectorsMock
        .commandCalls(PutVectorsCommand)
        .flatMap((call) => call.args[0].input.vectors?.map((v) => v.key)),
    ).toEqual(["chunk_doc-1_0", "chunk_doc-1_1"]);
  });

  it("leaves a message to SQS when one of its claims is another delivery's", async () => {
    dynamoMock.on(GetCommand).resolves({ Item: { userId: "user-1" } });
    dynamoMock.on(UpdateCommand).callsFake((input) => {
      if (
        input.UpdateExpression === "REMOVE embedClaimedAt" &&
        input.Key.sk === "CHUNK#chunk_doc-1_1"
      ) {
        throw new ConditionalCheckFailedException({
          message: "The conditional request failed",
          $metadata: { httpStatusCode: 400 },
        });
      }
      return {};
    });
    bedrockMock.on(InvokeModelCommand).rejects(throttled());

    const result = await embed(
      sqsEvent(
        "embed-a",
        JSON.stringify({
          stage: "embed",
          documentId: "doc-1",
          chunks: ["chunk_doc-1_0", "chunk_doc-1_1"].map((id) =>
            JSON.parse(embedMessage("doc-1", id)),
          ),
        }),
      ),
    );

    // Sent now, the message would drop the chunk it finds claimed.
    expect(result.batchItemFailures).toEqual([{ itemIdentifier: "embed-a" }]);
    expect(sqsMock.commandCalls(SendMessageBatchCommand)).toHaveLength(0);
  });

  it.each([
    ["InternalServerException", 500],
    ["ModelTimeoutException", 408],
  ])(
    "leaves chunks to SQS on %s, which may be billed",
    async (name, status) => {
      bedrockMock.on(InvokeModelCommand).rejects(throttled(name, status));
      dynamoMock.on(UpdateCommand).resolves({});
      dynamoMock.on(GetCommand).resolves({ Item: { userId: "user-1" } });

      const result = await embed(
        sqsEvent("embed-a", embedMessage("doc-1", "chunk_doc-1_0")),
      );

      expect(result.batchItemFailures).toEqual([{ itemIdentifier: "embed-a" }]);
      expect(sqsMock.commandCalls(SendMessageBatchCommand)).toHaveLength(0);
    },
  );

  it("returns a throttled chunk to SQS when its claim is lost or SQS refuses it", async () => {
    bedrockMock.on(InvokeModelCommand).rejects(throttled());
    dynamoMock.on(GetCommand).resolves({ Item: { userId: "user-1" } });
    dynamoMock.on(UpdateCommand).callsFake((input) => {
      if (
        input.UpdateExpression === "REMOVE embedClaimedAt" &&
        input.Key.sk === "CHUNK#chunk_doc-1_0"
      ) {
        throw new ConditionalCheckFailedException({
          message: "The conditional request failed",
          $metadata: { httpStatusCode: 400 },
        });
      }
      return {};
    });
    sqsMock.on(SendMessageBatchCommand).resolves({
      Failed: [{ Id: "0", Code: "InternalError", SenderFault: false }],
    });
    const first = sqsEvent("embed-a", embedMessage("doc-1", "chunk_doc-1_0"));
    const second = sqsEvent("embed-b", embedMessage("doc-1", "chunk_doc-1_1"));

    const result = await embed({
      Records: [...first.Records, ...second.Records],
    });

    expect(result.batchItemFailures).toEqual([
      { itemIdentifier: "embed-a" },
      { itemIdentifier: "embed-b" },
    ]);
    // A chunk another delivery claimed is never queued a second time.
    const [sent] = sqsMock.commandCalls(SendMessageBatchCommand);
    expect(
      sent.args[0].input.Entries?.map(
        (entry) => JSON.parse(entry.MessageBody!).chunkId,
      ),
    ).toEqual(["chunk_doc-1_1"]);
  });

  it("embeds a throttled chunk once when a crash leaves both its messages queued", async () => {
    const row: Record<string, unknown> = {
      createdAt: CHUNKED_AT,
      status: "QUEUED",
    };
    dynamoMock.on(GetCommand).resolves({ Item: { userId: "user-1" } });
    dynamoMock.on(UpdateCommand).callsFake((input) => {
      if (input.UpdateExpression === "REMOVE embedClaimedAt") {
        delete row.embedClaimedAt;
      } else if (input.UpdateExpression !== "SET embedClaimedAt = :now") {
        return {};
      } else if (row.embedClaimedAt || row.status === "EMBEDDED") {
        throw new ConditionalCheckFailedException({
          $metadata: {},
          message: "The conditional request failed",
          Item: marshall(row),
        });
      } else {
        row.embedClaimedAt = input.ExpressionAttributeValues[":now"];
      }
      return {};
    });
    dynamoMock.on(TransactWriteCommand).callsFake(() => {
      row.status = "EMBEDDED";
      return {};
    });
    vectorsMock.on(PutVectorsCommand).resolves({});
    sqsMock.on(SendMessageBatchCommand).resolves({
      Successful: [{ Id: "0", MessageId: "new-a", MD5OfMessageBody: "" }],
    });
    const body = embedMessage("doc-1", "chunk_doc-1_0");

    // The first delivery crashes after its resend, so SQS never hears that it finished.
    bedrockMock.on(InvokeModelCommand).rejects(throttled());
    await embed(sqsEvent("embed-a", body));
    const [sent] = sqsMock.commandCalls(SendMessageBatchCommand);
    const resent = sent.args[0].input.Entries![0].MessageBody!;
    bedrockMock.reset();
    bedrockMock.send.callsFake(bedrockEmbeddings([[0.1, 0.2, 0.3]], 1));
    const results = [
      await embed(sqsEvent("new-a", resent)),
      await embed(sqsEvent("embed-a", body, 2)),
    ];

    expect(results.map((result) => result.batchItemFailures)).toEqual([[], []]);
    expect(row.status).toBe("EMBEDDED");
    expect(bedrockMock.send.callCount).toBe(1);
  });

  it.each([
    // Up to 5 seconds pass before the slot that is at least 10 seconds away.
    ["9 chunks after four", 9, 4, 10, 15],
    ["9 chunks after twenty-one", 9, 21, 75, 80],
    ["10 chunks after one", 10, 1, 60, 120],
  ])(
    "makes a refused message of %s resends wait",
    async (_, count, throttles, least, most) => {
      bedrockMock.on(InvokeModelCommand).rejects(throttled());
      dynamoMock.on(UpdateCommand).resolves({});
      dynamoMock.on(GetCommand).resolves({ Item: { userId: "user-1" } });
      sqsMock.on(SendMessageBatchCommand).resolves({
        Successful: [{ Id: "0", MessageId: "new-a", MD5OfMessageBody: "" }],
      });
      const chunks = Array.from({ length: count }, (__, index) =>
        JSON.parse(embedMessage("doc-1", `chunk_doc-1_${index}`)),
      );
      const body = {
        stage: "embed",
        documentId: "doc-1",
        chunks: chunks,
        throttles: throttles,
      };

      await embed(sqsEvent("embed-a", JSON.stringify(body)));

      const [sent] = sqsMock.commandCalls(SendMessageBatchCommand);
      const wait = sent.args[0].input.Entries?.[0].DelaySeconds;
      expect(wait).toBeGreaterThanOrEqual(least);
      expect(wait).toBeLessThanOrEqual(most);
    },
  );

  it("does not make a new file wait as long as an old one refused beside it", async () => {
    bedrockMock.on(InvokeModelCommand).rejects(throttled());
    dynamoMock.on(UpdateCommand).resolves({});
    dynamoMock.on(GetCommand).resolves({ Item: { userId: "user-1" } });
    sqsMock.on(SendMessageBatchCommand).resolves({
      Successful: [
        { Id: "0", MessageId: "new-a", MD5OfMessageBody: "" },
        { Id: "1", MessageId: "new-b", MD5OfMessageBody: "" },
      ],
    });
    const old = embedMessage("doc-1", "chunk_doc-1_0", {
      modality: "text",
      text: "hello",
      throttles: 10,
    });
    const first = sqsEvent("embed-a", old);
    const second = sqsEvent("embed-b", embedMessage("doc-2", "chunk_doc-2_0"));

    await embed({ Records: [...first.Records, ...second.Records] });

    const [sent] = sqsMock.commandCalls(SendMessageBatchCommand);
    const [oldWait, newWait] = sent.args[0].input.Entries!.map(
      (entry) => entry.DelaySeconds,
    );
    expect(oldWait).toBeGreaterThanOrEqual(75);
    expect(newWait).toBeLessThanOrEqual(5);
  });

  it("queues a new small document for the next slot after a refusal", async () => {
    bedrockMock.on(InvokeModelCommand).rejects(throttled());
    dynamoMock.on(PutCommand).resolves({});
    dynamoMock
      .on(UpdateCommand)
      .resolves({ Attributes: { userId: "user-1", title: "Title" } });
    dynamoMock.on(GetCommand).resolves({ Item: { userId: "user-1" } });
    s3Mock.on(GetObjectCommand).resolves({
      Body: {
        transformToString: async () =>
          JSON.stringify({ pages: [{ pageNumber: 1, text: "Hello" }] }),
      } as any,
    });
    let sentAt = 0;
    sqsMock.on(SendMessageBatchCommand).callsFake(() => {
      sentAt = Date.now();
      return { Successful: [{ Id: "0", MessageId: "new" }] };
    });

    await embed(sqsEvent("embed-a", embedMessage("doc-1", "chunk_doc-1_0")));
    await chunk(
      sqsEvent(
        "chunk-b",
        JSON.stringify({ documentId: "doc-2", parsedKey: "parsed/doc-2.json" }),
      ),
    );

    const sent = sqsMock.commandCalls(SendMessageBatchCommand)[1].args[0].input;
    const [entry] = sent.Entries ?? [];
    expect(JSON.parse(entry.MessageBody!).documentId).toBe("doc-2");
    expect(entry.DelaySeconds).toBeLessThanOrEqual(5);
    expect((sentAt + entry.DelaySeconds! * 1000) % 5000).toBeLessThan(500);
  });

  it("fails chunks that Bedrock still throttles after 22 resends", async () => {
    bedrockMock.on(InvokeModelCommand).rejects(throttled());
    dynamoMock.on(UpdateCommand).resolves({});
    dynamoMock.on(GetCommand).resolves({ Item: { userId: "user-1" } });
    const body = (chunkId: string) =>
      embedMessage("doc-1", chunkId, {
        modality: "text",
        text: "hello",
        throttles: 22,
      });
    const first = sqsEvent("embed-a", body("chunk_doc-1_0"), 3);
    const second = sqsEvent("embed-b", body("chunk_doc-1_1"), 3);

    const result = await embed({
      Records: [...first.Records, ...second.Records],
    });

    expect(result.batchItemFailures).toEqual([
      { itemIdentifier: "embed-a" },
      { itemIdentifier: "embed-b" },
    ]);
    expect(bedrockMock.commandCalls(InvokeModelCommand)).toHaveLength(1);
    expect(sqsMock.commandCalls(SendMessageBatchCommand)).toHaveLength(0);
    const failed = dynamoMock.commandCalls(UpdateCommand).at(-1);
    expect(failed?.args[0].input.ExpressionAttributeValues).toMatchObject({
      ":f": "EMBEDDING",
      ":s": "FAILED",
    });
  });

  it("embeds a chunk whose claim was written but never answered", async () => {
    bedrockMock.send.callsFake(bedrockEmbeddings([[0.1, 0.2, 0.3]], 1));
    vectorsMock.on(PutVectorsCommand).resolves({});
    dynamoMock.on(GetCommand).resolves({ Item: { userId: "user-1" } });
    dynamoMock.on(TransactWriteCommand).resolves({});
    // The SDK sends the claim again by itself, and the repeat finds the first one's row.
    dynamoMock.on(UpdateCommand).callsFake((input) => {
      if (input.UpdateExpression !== "SET embedClaimedAt = :now") return {};
      throw new ConditionalCheckFailedException({
        $metadata: {},
        message: "The conditional request failed",
        Item: marshall({
          createdAt: CHUNKED_AT,
          status: "QUEUED",
          embedClaimedAt: input.ExpressionAttributeValues[":now"],
        }),
      });
    });

    const result = await embed(
      sqsEvent("embed-a", embedMessage("doc-1", "chunk_doc-1_0")),
    );

    expect(result.batchItemFailures).toEqual([]);
    expect(vectorsMock.commandCalls(PutVectorsCommand)).toHaveLength(1);
  });

  it("leaves the vector to a newer chunking that owns the row", async () => {
    bedrockMock.send.callsFake(bedrockEmbeddings([[0.1, 0.2, 0.3]], 2));
    vectorsMock.on(PutVectorsCommand).resolves({});
    vectorsMock.on(DeleteVectorsCommand).resolves({});
    dynamoMock.on(UpdateCommand).resolves({});
    dynamoMock.on(TransactWriteCommand).callsFake((input) => {
      if (input.TransactItems?.[0]?.Update?.Key?.sk?.startsWith("CHUNK#")) {
        const error = new Error("cancelled");
        error.name = "TransactionCanceledException";
        throw error;
      }
      return {};
    });
    dynamoMock.on(GetCommand).callsFake((input) =>
      input.Key?.sk === "META"
        ? { Item: { userId: "user-1", status: "EMBEDDING" } }
        : {
            Item: { createdAt: "2026-02-01T00:00:00.000Z", status: "QUEUED" },
          },
    );

    const result = await embed(
      sqsEvent("embed-old", embedMessage("doc-1", "chunk_doc-1_0")),
    );

    expect(result.batchItemFailures).toEqual([]);
    expect(vectorsMock.commandCalls(DeleteVectorsCommand)).toHaveLength(0);
  });
  it("drops a chunk message from before the document's last reindex", async () => {
    dynamoMock.on(GetCommand).resolves({
      Item: { userId: "user-1", reindexedAt: "2026-01-02T00:00:00.000Z" },
    });

    const result = await embed(
      sqsEvent("embed-stale", embedMessage("doc-1", "chunk_doc-1_0")),
    );

    expect(result.batchItemFailures).toEqual([]);
    // The reindex reset embeddedCount, so counting this chunk would finish the document early.
    expect(dynamoMock.commandCalls(UpdateCommand)).toHaveLength(0);
    expect(bedrockMock.calls()).toHaveLength(0);
  });

  it("counts a chunk only when it is newer than the last reindex", async () => {
    bedrockMock.send.callsFake(bedrockEmbeddings([[0.1, 0.2, 0.3]], 2));
    vectorsMock.on(PutVectorsCommand).resolves({});
    dynamoMock.on(TransactWriteCommand).resolves({});
    dynamoMock.on(UpdateCommand).resolves({});
    dynamoMock.on(GetCommand).resolves({ Item: { userId: "user-1" } });

    await embed(sqsEvent("embed-a", embedMessage("doc-1", "chunk_doc-1_0")));

    const meta = dynamoMock
      .commandCalls(TransactWriteCommand)[0]
      .args[0].input.TransactItems?.at(-1)?.Update;
    expect(meta?.ConditionExpression).toContain("reindexedAt < :createdAt");
    expect(meta?.ExpressionAttributeValues?.[":createdAt"]).toBe(CHUNKED_AT);
  });

  it("leaves a chunk the reindex will redo when its count is refused", async () => {
    bedrockMock.send.callsFake(bedrockEmbeddings([[0.1, 0.2, 0.3]], 2));
    vectorsMock.on(PutVectorsCommand).resolves({});
    vectorsMock.on(DeleteVectorsCommand).resolves({});
    dynamoMock.on(UpdateCommand).resolves({});
    dynamoMock.on(TransactWriteCommand).callsFake(() => {
      const error = new Error("cancelled");
      error.name = "TransactionCanceledException";
      throw error;
    });
    // The first META read missed the reindex; the strong read after the cancel sees it.
    let metaReads = 0;
    dynamoMock.on(GetCommand).callsFake((input) => {
      if (input.Key?.sk !== "META") {
        return { Item: { createdAt: CHUNKED_AT, status: "QUEUED" } };
      }
      metaReads += 1;
      return metaReads === 1
        ? { Item: { userId: "user-1", status: "EMBEDDING" } }
        : {
            Item: {
              userId: "user-1",
              status: "QUEUED",
              reindexedAt: "2026-01-02T00:00:00.000Z",
            },
          };
    });

    const result = await embed(
      sqsEvent("embed-raced", embedMessage("doc-1", "chunk_doc-1_0")),
    );

    expect(result.batchItemFailures).toEqual([]);
    expect(vectorsMock.commandCalls(DeleteVectorsCommand)).toHaveLength(0);
  });
  it("never cuts the chunk preview inside a surrogate pair", async () => {
    // 199 ASCII characters put the 200-unit cut between an emoji's two halves.
    const text = `${"a".repeat(199)}😀 tail`;
    bedrockMock.send.callsFake(bedrockEmbeddings([[0.1, 0.2, 0.3]], 1));
    vectorsMock.on(PutVectorsCommand).resolves({});
    dynamoMock.on(TransactWriteCommand).resolves({});
    dynamoMock.on(UpdateCommand).resolves({});
    dynamoMock.on(GetCommand).resolves({ Item: { userId: "user-1" } });

    await embed(
      sqsEvent(
        "embed-emoji",
        embedMessage("doc-1", "chunk_doc-1_0", {
          modality: "text",
          text: text,
        }),
      ),
    );

    const metadata = vectorsMock.commandCalls(PutVectorsCommand)[0].args[0]
      .input.vectors?.[0].metadata as Record<string, string>;
    expect(metadata.chunkPreview).toBe("a".repeat(199));
  });

  it("writes vectors when VECTOR_BATCH is set to zero", async () => {
    process.env.VECTOR_BATCH = "0";
    bedrockMock.send.callsFake(bedrockEmbeddings([[0.1, 0.2, 0.3]], 1));
    vectorsMock.on(PutVectorsCommand).resolves({});
    dynamoMock.on(TransactWriteCommand).resolves({});
    dynamoMock.on(UpdateCommand).resolves({});
    dynamoMock.on(GetCommand).resolves({ Item: { userId: "user-1" } });

    try {
      await embed(
        sqsEvent("embed-zero", embedMessage("doc-1", "chunk_doc-1_0")),
      );
    } finally {
      delete process.env.VECTOR_BATCH;
    }

    // A batch size of zero used to loop forever.
    expect(vectorsMock.commandCalls(PutVectorsCommand)).toHaveLength(1);
  });

  it("drops a chunk created in the same millisecond as the reindex", async () => {
    dynamoMock.on(GetCommand).resolves({
      Item: { userId: "user-1", reindexedAt: CHUNKED_AT },
    });

    const result = await embed(
      sqsEvent("embed-tie", embedMessage("doc-1", "chunk_doc-1_0")),
    );

    expect(result.batchItemFailures).toEqual([]);
    // The chunk stage stamps rows strictly after reindexedAt, so a tie is an old row.
    expect(bedrockMock.calls()).toHaveLength(0);
  });

  it("conditions a mixed-generation group on its oldest chunk", async () => {
    bedrockMock.send.callsFake(
      bedrockEmbeddings(
        [
          [0.1, 0.2, 0.3],
          [0.4, 0.5, 0.6],
        ],
        2,
      ),
    );
    vectorsMock.on(PutVectorsCommand).resolves({});
    dynamoMock.on(TransactWriteCommand).resolves({});
    dynamoMock.on(UpdateCommand).resolves({});
    dynamoMock.on(GetCommand).resolves({ Item: { userId: "user-1" } });
    const newer = sqsEvent(
      "embed-new",
      JSON.stringify({
        ...JSON.parse(embedMessage("doc-1", "chunk_doc-1_0")),
        createdAt: "2026-03-01T00:00:00.000Z",
      }),
    );
    const older = sqsEvent("embed-old", embedMessage("doc-1", "chunk_doc-1_1"));

    await embed({ Records: [...newer.Records, ...older.Records] });

    // Any chunk not newer than reindexedAt must cancel the group, so the oldest decides.
    const meta = dynamoMock
      .commandCalls(TransactWriteCommand)[0]
      .args[0].input.TransactItems?.at(-1)?.Update;
    expect(meta?.ExpressionAttributeValues?.[":createdAt"]).toBe(CHUNKED_AT);
  });
  it("embeds in batches of ten when EMBED_BATCH is set to zero", async () => {
    process.env.EMBED_BATCH = "0";
    bedrockMock.send.callsFake(
      bedrockEmbeddings(
        [
          [0.1, 0.2, 0.3],
          [0.4, 0.5, 0.6],
        ],
        2,
      ),
    );
    vectorsMock.on(PutVectorsCommand).resolves({});
    dynamoMock.on(TransactWriteCommand).resolves({});
    dynamoMock.on(UpdateCommand).resolves({});
    dynamoMock.on(GetCommand).resolves({ Item: { userId: "user-1" } });
    const first = sqsEvent("embed-a", embedMessage("doc-1", "chunk_doc-1_0"));
    const second = sqsEvent("embed-b", embedMessage("doc-1", "chunk_doc-1_1"));

    try {
      await embed({ Records: [...first.Records, ...second.Records] });
    } finally {
      delete process.env.EMBED_BATCH;
    }

    // An unusable setting falls back to the default, so both chunks share one request.
    expect(bedrockMock.calls()).toHaveLength(1);
  });

  it("writes at most 500 vectors per PutVectors whatever VECTOR_BATCH says", async () => {
    process.env.EMBED_BATCH = "600";
    process.env.VECTOR_BATCH = "1000";
    bedrockMock.send.callsFake(async (command) => {
      const count = JSON.parse(String(command.input.body)).inputs.length;
      return bedrockEmbeddings(
        Array.from({ length: count }, () => [0.1, 0.2, 0.3]),
        count,
      )(command);
    });
    vectorsMock.on(PutVectorsCommand).resolves({});
    dynamoMock.on(TransactWriteCommand).resolves({});
    dynamoMock.on(UpdateCommand).resolves({});
    dynamoMock.on(GetCommand).resolves({ Item: { userId: "user-1" } });
    const records = Array.from(
      { length: 501 },
      (_, index) =>
        sqsEvent(
          `embed-${index}`,
          embedMessage("doc-1", `chunk_doc-1_${index}`),
        ).Records[0],
    );

    try {
      await embed({ Records: records });
    } finally {
      delete process.env.EMBED_BATCH;
      delete process.env.VECTOR_BATCH;
    }

    // S3 Vectors rejects a PutVectors of more than 500 vectors.
    expect(
      vectorsMock
        .commandCalls(PutVectorsCommand)
        .map((call) => call.args[0].input.vectors?.length),
    ).toEqual([500, 1]);
  });

  it("sends paid vectors again through a brief S3 Vectors failure", async () => {
    const unavailable = Object.assign(new Error("Please try again"), {
      name: "ServiceUnavailableException",
      $metadata: { httpStatusCode: 503 },
    });
    bedrockMock.send.callsFake(bedrockEmbeddings([[0.1, 0.2, 0.3]], 1));
    dynamoMock.on(GetCommand).resolves({ Item: { userId: "user-1" } });
    dynamoMock.on(TransactWriteCommand).resolves({});
    dynamoMock.on(UpdateCommand).resolves({});
    vectorsMock
      .on(PutVectorsCommand)
      .rejectsOnce(unavailable)
      .rejectsOnce(unavailable)
      .rejectsOnce(unavailable)
      .resolves({});

    const result = await embed(
      sqsEvent("embed-a", embedMessage("doc-1", "chunk_doc-1_0")),
    );

    expect(result.batchItemFailures).toEqual([]);
    expect(bedrockMock.send.callCount).toBe(1);
    expect(vectorsMock.commandCalls(PutVectorsCommand)).toHaveLength(4);
  }, 30_000);
});
