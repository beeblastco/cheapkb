import {
  DeleteObjectsCommand,
  HeadObjectCommand,
  ListObjectVersionsCommand,
  NotFound,
  S3Client,
} from "@aws-sdk/client-s3";
import { S3VectorsClient } from "@aws-sdk/client-s3vectors";
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, describe, expect, it } from "vitest";

import { s3Event } from "./helpers/events";
import { rustHandler } from "./helpers/rust";

const handler = rustHandler("cleanup-adapter");

const dynamoMock = mockClient(DynamoDBDocumentClient);
const s3Mock = mockClient(S3Client);
const vectorsMock = mockClient(S3VectorsClient);

describe("S3 cleanup adapter", () => {
  beforeEach(() => {
    dynamoMock.reset();
    s3Mock.reset();
    vectorsMock.reset();
  });

  it("refunds the storage and frees the name the DELETING mark returns, for a direct S3 deletion", async () => {
    const now = new Date().toISOString();
    dynamoMock.on(GetCommand).callsFake((input) => {
      if (input.Key?.pk === "ACCOUNT#owner" && input.Key?.sk === "PROFILE") {
        return {
          Item: {
            pk: "ACCOUNT#owner",
            sk: "PROFILE",
            planId: "basic",
            priceMonthlyCents: 0,
            monthlyAllowanceCents: 100,
            storageBytes: 100,
            storageCostCycleStart: now,
            storageCostNano: 0,
            storageCostUpdatedAt: now,
            createdAt: now,
            updatedAt: now,
          },
        };
      }
      if (input.Key?.pk === "ACCOUNT#owner") return {};
      // A recount or a move can change the row between this read and the DELETING mark.
      return {
        Item: {
          countedBytes: 60,
          dedupeKey: "dedupe-1",
          pk: "DOC#doc-1",
          sk: "META",
          status: "EMBEDDED",
          userId: "owner",
        },
      };
    });
    dynamoMock.on(QueryCommand).resolves({ Items: [] });
    dynamoMock.on(TransactWriteCommand).resolves({});
    dynamoMock.on(DeleteCommand).resolves({});
    dynamoMock.on(UpdateCommand).resolves({
      Attributes: {
        countedBytes: 100,
        dedupeKey: "dedupe-2",
        pk: "DOC#doc-1",
        sk: "META",
        status: "DELETING",
        userId: "owner",
      },
    });
    s3Mock.on(ListObjectVersionsCommand).resolves({});
    s3Mock
      .on(HeadObjectCommand)
      .rejects(new NotFound({ $metadata: {}, message: "not found" }));

    await handler(s3Event("raw/doc-1/file.pdf", 0));

    const transaction =
      dynamoMock.commandCalls(TransactWriteCommand)[0].args[0].input
        .TransactItems;
    expect(
      transaction?.[0].Update?.ExpressionAttributeValues?.[":nextBytes"],
    ).toBe(0);
    expect(transaction?.[1].Put?.Item?.sk).toBe("STORAGE#delete:doc-1");
    expect(
      dynamoMock
        .commandCalls(DeleteCommand)
        .map((call) => call.args[0].input.Key!.sk),
    ).toEqual(["DOCUMENT#dedupe-2", "META"]);
  });

  it("skips a removal whose object was uploaded again", async () => {
    dynamoMock.on(GetCommand).resolves({
      Item: {
        countedBytes: 100,
        pk: "DOC#doc-1",
        sk: "META",
        sourceKey: "raw/doc-1/file.pdf",
        status: "EMBEDDED",
        userId: "owner",
      },
    });
    s3Mock.on(HeadObjectCommand).resolves({ ContentLength: 100 });

    await handler(s3Event("raw/doc-1/file.pdf", 0));

    expect(s3Mock.commandCalls(ListObjectVersionsCommand)).toHaveLength(0);
    expect(s3Mock.commandCalls(DeleteObjectsCommand)).toHaveLength(0);
    expect(dynamoMock.commandCalls(DeleteCommand)).toHaveLength(0);
  });

  it("skips a removal while a replacement upload is reserved", async () => {
    dynamoMock.on(GetCommand).resolves({
      Item: {
        pk: "DOC#doc-1",
        sk: "META",
        replacementToken: "token-1",
        sourceKey: "raw/doc-1/file.pdf",
        status: "EMBEDDED",
        userId: "owner",
      },
    });
    dynamoMock.on(UpdateCommand).rejects(
      new ConditionalCheckFailedException({
        $metadata: {},
        message: "reserved",
      }),
    );
    s3Mock
      .on(HeadObjectCommand)
      .rejects(new NotFound({ $metadata: {}, message: "not found" }));

    await handler(s3Event("raw/doc-1/file.pdf", 0));

    expect(
      dynamoMock.commandCalls(UpdateCommand)[0].args[0].input
        .ConditionExpression,
    ).toContain(
      "attribute_not_exists(replacementToken) OR replacementExpiresAt < :t",
    );
    expect(s3Mock.commandCalls(ListObjectVersionsCommand)).toHaveLength(0);
    expect(dynamoMock.commandCalls(DeleteCommand)).toHaveLength(0);
  });
});
