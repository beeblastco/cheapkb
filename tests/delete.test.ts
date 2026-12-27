import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import {
  DeleteObjectsCommand,
  HeadObjectCommand,
  ListObjectVersionsCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import {
  DeleteVectorsCommand,
  S3VectorsClient,
} from "@aws-sdk/client-s3vectors";
import {
  BatchWriteCommand,
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { apiEvent } from "./helpers/events";
import { rustHandler } from "./helpers/rust";

const handler = rustHandler("admin-delete");

const s3Mock = mockClient(S3Client);
const vectorsMock = mockClient(S3VectorsClient);
const dynamoMock = mockClient(DynamoDBDocumentClient);

describe("document deletion", () => {
  beforeEach(() => {
    s3Mock.reset();
    vectorsMock.reset();
    dynamoMock.reset();
    // The DELETING mark returns the row it wrote (ReturnValues ALL_NEW).
    dynamoMock.on(UpdateCommand).resolves({ Attributes: {} });
    dynamoMock.on(GetCommand).callsFake((input) => {
      if (input.Key?.pk?.startsWith("RATE#")) return {};
      return {
        Item: {
          documentId: "doc-1",
          userId: "owner",
          pk: "DOC#doc-1",
          dedupeKey: "dedupe-1",
          contentSha256: "hash-1",
          sourceKey: "raw/doc-1/file.pdf",
          status: "EMBEDDED",
        },
      };
    });
  });

  it("keeps a failed delete DELETING so the pipeline still cannot write to it", async () => {
    dynamoMock.on(GetCommand).resolves({
      Item: {
        pk: "DOC#doc-1",
        userId: "owner",
        sourceKey: "raw/doc-1/file.pdf",
        status: "EMBEDDED",
        countedBytes: 400,
      },
    });
    dynamoMock
      .on(UpdateCommand)
      .resolves({ Attributes: { countedBytes: 400 } });
    dynamoMock.on(QueryCommand).resolves({
      Items: [{ pk: "DOC#doc-1", sk: "CHUNK#1", chunkId: "chunk-1" }],
    });
    vectorsMock.on(DeleteVectorsCommand).rejects(new Error("vector failure"));
    s3Mock.on(ListObjectVersionsCommand).resolves({});

    const response = await handler(
      apiEvent({ pathParameters: { id: "doc-1" } }),
    );

    expect(response.statusCode).toBe(500);
    expect(dynamoMock.commandCalls(DeleteCommand)).toHaveLength(0);
    const updates = dynamoMock
      .commandCalls(UpdateCommand)
      .map((call) => call.args[0].input.ExpressionAttributeValues);
    expect(updates.map((values) => values?.[":s"])).toEqual([
      "DELETING",
      "DELETING",
    ]);
    expect(updates[1]?.[":e"]).toBe("Delete did not finish, try again");
  });

  it("deletes every S3 object version before metadata", async () => {
    dynamoMock.on(QueryCommand).resolves({ Items: [] });
    dynamoMock.on(BatchWriteCommand).resolves({});
    dynamoMock.on(DeleteCommand).resolves({});
    s3Mock.on(ListObjectVersionsCommand).callsFake((input) => ({
      Versions: [{ Key: input.Prefix, VersionId: "version-1" }],
    }));
    s3Mock.on(DeleteObjectsCommand).resolves({});
    s3Mock.on(HeadObjectCommand).resolves({ ContentLength: 10 });

    const response = await handler(
      apiEvent({ pathParameters: { id: "doc-1" } }),
    );

    expect(response.statusCode).toBe(200);
    expect(
      s3Mock
        .commandCalls(DeleteObjectsCommand)
        .flatMap((call) => call.args[0].input.Delete?.Objects)
        .sort((a, b) => a!.Key!.localeCompare(b!.Key!)),
    ).toEqual([
      { Key: "chunks/doc-1/", VersionId: "version-1" },
      { Key: "parsed/doc-1/", VersionId: "version-1" },
      { Key: "raw/doc-1/file.pdf", VersionId: "version-1" },
    ]);
    // The name mapping, the claim on the file's hash, then the document itself.
    expect(
      dynamoMock
        .commandCalls(DeleteCommand)
        .map((call) => call.args[0].input.Key),
    ).toEqual([
      { pk: "USER#owner", sk: "DOCUMENT#dedupe-1" },
      { pk: "USER#owner", sk: "CONTENT#hash-1" },
      { pk: "DOC#doc-1", sk: "META" },
    ]);
  });

  it("deletes the name a move gave the document before the mark, and only while it is still its own", async () => {
    let metaReads = 0;
    dynamoMock.on(GetCommand).callsFake(() => {
      metaReads += 1;
      return {
        Item: {
          userId: "owner",
          pk: "DOC#doc-1",
          dedupeKey: metaReads === 1 ? "dedupe-1" : "dedupe-moved",
          countedBytes: 10,
        },
      };
    });
    dynamoMock.on(QueryCommand).resolves({ Items: [] });
    dynamoMock.on(DeleteCommand).resolves({});
    s3Mock.on(ListObjectVersionsCommand).resolves({});

    const response = await handler(
      apiEvent({ pathParameters: { id: "doc-1" } }),
    );

    expect(response.statusCode).toBe(200);
    const nameDelete = dynamoMock.commandCalls(DeleteCommand)[0].args[0].input;
    expect(nameDelete.Key).toEqual({
      pk: "USER#owner",
      sk: "DOCUMENT#dedupe-moved",
    });
    expect(nameDelete.ExpressionAttributeValues).toEqual({
      ":documentId": "doc-1",
    });
  });

  it("saves a legacy document's source size before deleting its source", async () => {
    s3Mock.on(HeadObjectCommand).resolves({ ContentLength: 10 });
    vectorsMock.on(DeleteVectorsCommand).rejects(new Error("vector failure"));
    dynamoMock.on(QueryCommand).resolves({
      Items: [{ pk: "DOC#doc-1", sk: "CHUNK#1", chunkId: "chunk-1" }],
    });
    s3Mock.on(ListObjectVersionsCommand).resolves({});

    const response = await handler(
      apiEvent({ pathParameters: { id: "doc-1" } }),
    );

    expect(response.statusCode).toBe(500);
    const saved = dynamoMock
      .commandCalls(UpdateCommand)
      .find((call) =>
        call.args[0].input.UpdateExpression?.includes("countedBytes"),
      );
    expect(saved?.args[0].input.ExpressionAttributeValues?.[":b"]).toBe(10);
  });

  // Ingest charges a file before its parse message goes out, so any later stage proves a charge.
  it.each([
    ["one that failed while parsing", "FAILED", "PARSING", undefined, 10],
    ["one that failed while chunking", "FAILED", "CHUNKING", undefined, 10],
    ["one stuck in parsing", "PARSING", undefined, undefined, 10],
    ["a queued reindex", "QUEUED", undefined, 3, 10],
    ["one a cut-off delete marked", "DELETING", "DELETE", 3, 10],
    ["a refused upload", "FAILED", "UPLOAD", undefined, undefined],
    ["a file not charged yet", "QUEUED", undefined, undefined, undefined],
    ["a marked file never charged", "DELETING", "DELETE", undefined, undefined],
  ])(
    "saves the size of an older document only if it was charged: %s",
    async (_name, status, failedStep, chunkCount, expected) => {
      dynamoMock.on(GetCommand).resolves({
        Item: {
          pk: "DOC#doc-1",
          sk: "META",
          userId: "owner",
          sourceKey: "raw/doc-1/file.pdf",
          status: status,
          failedStep: failedStep,
          chunkCount: chunkCount,
        },
      });
      s3Mock.on(HeadObjectCommand).resolves({ ContentLength: 10 });

      await handler(apiEvent({ pathParameters: { id: "doc-1" } }));

      const saved = dynamoMock
        .commandCalls(UpdateCommand)
        .find(
          (call) =>
            call.args[0].input.UpdateExpression === "SET countedBytes = :b",
        );
      expect(saved?.args[0].input.ExpressionAttributeValues?.[":b"]).toBe(
        expected,
      );
    },
  );

  it("stops before deleting when the source size cannot be read", async () => {
    s3Mock
      .on(HeadObjectCommand)
      .rejects(Object.assign(new Error("denied"), { name: "AccessDenied" }));

    const response = await handler(
      apiEvent({ pathParameters: { id: "doc-1" } }),
    );

    expect(response.statusCode).toBe(500);
    // Marking it would make the retry refund nothing.
    expect(dynamoMock.commandCalls(UpdateCommand)).toHaveLength(0);
    expect(vectorsMock.commandCalls(DeleteVectorsCommand)).toHaveLength(0);
    expect(s3Mock.commandCalls(ListObjectVersionsCommand)).toHaveLength(0);
    expect(dynamoMock.commandCalls(DeleteCommand)).toHaveLength(0);
  });

  it("refunds the counted bytes the DELETING mark returns", async () => {
    const now = new Date().toISOString();
    dynamoMock.on(GetCommand).callsFake((input) => {
      if (input.Key?.sk === "PROFILE") {
        return {
          Item: {
            storageBytes: 100,
            storageCostCycleStart: now,
            storageCostNano: 0,
            storageCostUpdatedAt: now,
            createdAt: now,
          },
        };
      }
      if (input.Key?.pk === "ACCOUNT#owner") return {};
      // A recount can move countedBytes between this read and the DELETING mark.
      return {
        Item: {
          userId: "owner",
          dedupeKey: "dedupe-1",
          sourceKey: "raw/doc-1/file.pdf",
          countedBytes: 60,
        },
      };
    });
    dynamoMock
      .on(UpdateCommand)
      .resolves({ Attributes: { countedBytes: 100 } });
    dynamoMock.on(QueryCommand).resolves({ Items: [] });
    dynamoMock.on(TransactWriteCommand).resolves({});
    dynamoMock.on(DeleteCommand).resolves({});
    s3Mock.on(ListObjectVersionsCommand).resolves({});

    const response = await handler(
      apiEvent({ pathParameters: { id: "doc-1" } }),
    );

    expect(response.statusCode).toBe(200);
    const [charge] = dynamoMock.commandCalls(TransactWriteCommand);
    expect(
      charge.args[0].input.TransactItems?.[0].Update
        ?.ExpressionAttributeValues?.[":nextBytes"],
    ).toBe(0);
  });

  it("refunds nothing for a file that landed but was never charged", async () => {
    const now = new Date().toISOString();
    dynamoMock.on(GetCommand).callsFake((input) => {
      if (input.Key?.sk === "PROFILE") {
        return {
          Item: {
            storageBytes: 1000,
            storageCostCycleStart: now,
            storageCostNano: 0,
            storageCostUpdatedAt: now,
            createdAt: now,
          },
        };
      }
      if (input.Key?.pk === "ACCOUNT#owner") return {};
      return {
        Item: {
          pk: "DOC#doc-1",
          userId: "owner",
          dedupeKey: "dedupe-1",
          sourceKey: "raw/doc-1/file.pdf",
          status: "UPLOADED",
        },
      };
    });
    dynamoMock.on(QueryCommand).resolves({ Items: [] });
    dynamoMock.on(DeleteCommand).resolves({});
    dynamoMock.on(TransactWriteCommand).resolves({});
    s3Mock.on(HeadObjectCommand).resolves({ ContentLength: 600 });
    s3Mock.on(ListObjectVersionsCommand).resolves({});

    const response = await handler(
      apiEvent({ pathParameters: { id: "doc-1" } }),
    );

    expect(response.statusCode).toBe(200);
    expect(dynamoMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  it("refuses while an edit holds the document's lease", async () => {
    dynamoMock.on(GetCommand).resolves({
      Item: {
        pk: "DOC#doc-1",
        userId: "owner",
        sourceKey: "raw/doc-1/file.pdf",
        status: "UPDATING",
      },
    });
    dynamoMock.on(UpdateCommand).rejects(
      new ConditionalCheckFailedException({
        message: "lease is live",
        $metadata: {},
      }),
    );

    const response = await handler(
      apiEvent({ pathParameters: { id: "doc-1" } }),
    );

    expect(response.statusCode).toBe(409);
    const mark = dynamoMock.commandCalls(UpdateCommand)[0].args[0].input;
    expect(mark.ConditionExpression).toContain("#s <> :updating");
    expect(mark.ExpressionAttributeValues?.[":updating"]).toBe("UPDATING");
    expect(dynamoMock.commandCalls(DeleteCommand)).toHaveLength(0);
  });

  it("answers a folder key as not found once the document is queued to leave its folder", async () => {
    const leaving = {
      pk: "DOC#doc-1",
      userId: "owner",
      folder: "Projects/acme/",
      movingTo: "Private/",
    };
    const asKey = apiEvent({
      pathParameters: { id: "doc-1" },
      requestContext: {
        ...apiEvent().requestContext,
        authorizer: { lambda: { userId: "owner", folder: "Projects/acme/" } },
      },
    });
    dynamoMock.on(GetCommand).resolves({ Item: leaving });

    const queuedBefore = await handler(asKey);

    // The move is queued between the read and the DELETING mark.
    dynamoMock
      .on(GetCommand)
      .resolvesOnce({ Item: { ...leaving, movingTo: undefined } })
      .resolves({ Item: leaving });
    dynamoMock.on(UpdateCommand).rejects(
      new ConditionalCheckFailedException({
        message: "moved out",
        $metadata: {},
      }),
    );
    const queuedDuring = await handler(asKey);

    expect(queuedBefore.statusCode).toBe(404);
    expect(queuedDuring.statusCode).toBe(404);
    expect(dynamoMock.commandCalls(DeleteCommand)).toHaveLength(0);
  });

  it("starts the vector, derived data and source deletes before any settles", async () => {
    const { promise: gate, resolve: open } = Promise.withResolvers<void>();
    dynamoMock.on(QueryCommand).resolves({
      Items: [{ pk: "DOC#doc-1", sk: "CHUNK#1", chunkId: "chunk-1" }],
    });
    dynamoMock.on(BatchWriteCommand).resolves({});
    dynamoMock.on(DeleteCommand).resolves({});
    s3Mock.on(HeadObjectCommand).resolves({ ContentLength: 0 });
    vectorsMock.on(DeleteVectorsCommand).callsFake(() => gate);
    s3Mock.on(ListObjectVersionsCommand).callsFake(() => gate.then(() => ({})));

    const pending = handler(apiEvent({ pathParameters: { id: "doc-1" } }));
    try {
      await vi.waitFor(() => {
        expect(vectorsMock.commandCalls(DeleteVectorsCommand)).toHaveLength(1);
        expect(
          s3Mock
            .commandCalls(ListObjectVersionsCommand)
            .map((call) => call.args[0].input.Prefix),
        ).toEqual(["chunks/doc-1/", "raw/doc-1/file.pdf"]);
      });
      expect(dynamoMock.commandCalls(BatchWriteCommand)).toHaveLength(0);
      expect(dynamoMock.commandCalls(DeleteCommand)).toHaveLength(0);
    } finally {
      open();
    }

    expect((await pending).statusCode).toBe(200);
    expect(dynamoMock.commandCalls(BatchWriteCommand)).toHaveLength(1);
  });

  it.each([
    ["vectors", "", ["chunks/doc-1/", "parsed/doc-1/", "raw/doc-1/file.pdf"]],
    ["derived data", "chunks/doc-1/", ["chunks/doc-1/", "raw/doc-1/file.pdf"]],
    [
      "source",
      "raw/doc-1/file.pdf",
      ["chunks/doc-1/", "parsed/doc-1/", "raw/doc-1/file.pdf"],
    ],
  ])(
    "runs the other deletes and keeps the rows when only %s fails",
    async (step, failingPrefix, listedPrefixes) => {
      dynamoMock.on(QueryCommand).resolves({
        Items: [{ pk: "DOC#doc-1", sk: "CHUNK#1", chunkId: "chunk-1" }],
      });
      s3Mock.on(HeadObjectCommand).resolves({ ContentLength: 10 });
      s3Mock.on(ListObjectVersionsCommand).resolves({});
      if (failingPrefix) {
        s3Mock
          .on(ListObjectVersionsCommand, { Prefix: failingPrefix })
          .rejects(new Error("s3 failure"));
      } else {
        vectorsMock
          .on(DeleteVectorsCommand)
          .rejects(new Error("vector failure"));
      }

      const response = await handler(
        apiEvent({ pathParameters: { id: "doc-1" } }),
      );

      expect(response.statusCode).toBe(500);
      expect(JSON.parse(response.body!).warnings).toEqual([step]);
      expect(vectorsMock.commandCalls(DeleteVectorsCommand)).toHaveLength(1);
      expect(
        s3Mock
          .commandCalls(ListObjectVersionsCommand)
          .map((call) => call.args[0].input.Prefix)
          .toSorted(),
      ).toEqual(listedPrefixes);
      expect(dynamoMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
      expect(dynamoMock.commandCalls(BatchWriteCommand)).toHaveLength(0);
      expect(dynamoMock.commandCalls(DeleteCommand)).toHaveLength(0);
    },
  );

  it("names the failed step without echoing the AWS error", async () => {
    dynamoMock.on(QueryCommand).resolves({ Items: [] });
    dynamoMock.on(UpdateCommand).resolves({});
    s3Mock.on(HeadObjectCommand).resolves({ ContentLength: 10 });
    s3Mock
      .on(ListObjectVersionsCommand)
      .rejects(new Error("arn:aws:s3:::secret-bucket denied"));

    const response = await handler(
      apiEvent({ pathParameters: { id: "doc-1" } }),
    );

    expect(response.statusCode).toBe(500);
    expect(JSON.parse(response.body!).warnings).toEqual([
      "derived data",
      "source",
    ]);
  });
});
