import { TransactionCanceledException } from "@aws-sdk/client-dynamodb";
import { DeleteObjectCommand, S3Client } from "@aws-sdk/client-s3";
import {
  BatchGetCommand,
  BatchWriteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.TABLE_NAME = "meta";
  process.env.ACCOUNTS_TABLE_NAME = "accounts";
  process.env.TAGS_TABLE_NAME = "tags";
  process.env.RATE_LIMITS_TABLE_NAME = "rate-limits";
  process.env.STORAGE_BUCKET_NAME = "storage";
});

import { apiEvent } from "./helpers/events";
import { rustHandler } from "./helpers/rust";

const handler = rustHandler("account-reset");

const s3Mock = mockClient(S3Client);
const dynamoMock = mockClient(DynamoDBDocumentClient);

let documents: Array<Record<string, unknown>>;
let storageBytes: number;

/** The status, counted bytes and account total each transaction wrote, and its refund rows. */
function transactions() {
  return dynamoMock.commandCalls(TransactWriteCommand).map((call) => {
    const writes = call.args[0].input.TransactItems!;
    const account = writes.find((write) => write.Update?.TableName !== "meta");
    return {
      marked: writes
        .filter((write) => write.Update?.TableName === "meta")
        .map((write) => write.Update!.Key!.pk),
      nextBytes: account?.Update?.ExpressionAttributeValues?.[":nextBytes"],
      refunded: writes
        .filter((write) => write.Put)
        .map((write) => write.Put!.Item!.sk),
    };
  });
}

describe("DELETE /account/data", () => {
  beforeEach(() => {
    s3Mock.reset();
    dynamoMock.reset();
    const now = new Date().toISOString();
    storageBytes = 400;
    documents = [
      {
        pk: "DOC#a",
        userId: "owner",
        status: "EMBEDDED",
        countedBytes: 100,
        sourceKey: "raw/a/a.pdf",
      },
      {
        pk: "DOC#b",
        userId: "owner",
        status: "EMBEDDED",
        countedBytes: 50,
        sourceKey: "raw/b/b.md",
      },
    ];
    dynamoMock.on(GetCommand).callsFake((input) => {
      if (input.TableName === "rate-limits") return {};
      return {
        Item: {
          pk: "ACCOUNT#owner",
          sk: "PROFILE",
          storageBytes: storageBytes,
          storageCostCycleStart: now,
          storageCostNano: 0,
          storageCostUpdatedAt: now,
          createdAt: now,
          updatedAt: now,
        },
      };
    });
    dynamoMock.on(PutCommand).resolves({});
    dynamoMock.on(TransactWriteCommand).callsFake((input) => {
      for (const write of input.TransactItems) {
        storageBytes =
          write.Update?.ExpressionAttributeValues[":nextBytes"] ?? storageBytes;
      }
      return {};
    });
    dynamoMock.on(BatchWriteCommand).resolves({});
    dynamoMock
      .on(BatchGetCommand)
      .callsFake(() => ({ Responses: { meta: documents } }));
    dynamoMock
      .on(QueryCommand, { IndexName: "GSI2" })
      .callsFake(() => ({ Items: documents }));
    dynamoMock
      .on(QueryCommand, { TableName: "tags" })
      .resolves({ Items: [{ pk: "USER#owner", sk: "TAG#research" }] });
    dynamoMock
      .on(QueryCommand, { TableName: "meta", IndexName: undefined })
      .resolves({ Items: [] });
    s3Mock.on(DeleteObjectCommand).resolves({});
  });

  it("skips the drift correction when storage changed while it marked", async () => {
    // Another request's 500 bytes land after this request first read the total.
    // The first batch read lists the documents, before the total; the second marks them.
    let reads = 0;
    dynamoMock.on(BatchGetCommand).callsFake(() => {
      reads += 1;
      if (reads === 2) storageBytes = 900;
      return { Responses: { meta: documents } };
    });

    await handler(apiEvent());

    expect(transactions().map((write) => write.nextBytes)).toEqual([750]);
    expect(s3Mock.commandCalls(DeleteObjectCommand)).toHaveLength(2);
  });

  it("refunds and marks documents together, removes drift, then deletes every source, tag and empty folder", async () => {
    dynamoMock
      .on(QueryCommand, { TableName: "meta", IndexName: undefined })
      .resolves({ Items: [{ pk: "USER#owner", sk: "FOLDER#Projects/" }] });

    const response = await handler(apiEvent());

    expect(response.statusCode).toBe(202);
    // 400 stored, 150 counted on documents: the 250 of drift goes last.
    expect(transactions()).toEqual([
      {
        marked: ["DOC#a", "DOC#b"],
        nextBytes: 250,
        refunded: ["STORAGE#delete:a", "STORAGE#delete:b"],
      },
      { marked: [], nextBytes: 0, refunded: [] },
    ]);
    const mark = dynamoMock
      .commandCalls(TransactWriteCommand)[0]
      .args[0].input.TransactItems!.find(
        (write) => write.Update?.Key?.pk === "DOC#a",
      )!.Update!;
    expect(mark.UpdateExpression).toContain("countedBytes = :zero");
    expect(mark.ConditionExpression).toContain(
      "countedBytes = :previous AND #s <> :deleting",
    );
    expect(mark.ExpressionAttributeValues).toMatchObject({
      ":deleting": "DELETING",
      ":previous": 100,
      ":zero": 0,
    });
    expect(
      s3Mock.commandCalls(DeleteObjectCommand).map((c) => c.args[0].input.Key),
    ).toEqual(["raw/a/a.pdf", "raw/b/b.md"]);
    expect(
      dynamoMock
        .commandCalls(BatchWriteCommand)
        .map((c) => Object.values(c.args[0].input.RequestItems!)[0][0])
        .map((request) => request.DeleteRequest!.Key!.sk),
    ).toEqual(["TAG#research", "FOLDER#Projects/"]);
  });

  it("deletes a document uploaded moments ago, which the index does not list yet", async () => {
    dynamoMock.on(QueryCommand, { IndexName: "GSI2" }).resolves({ Items: [] });
    dynamoMock
      .on(GetCommand, {
        TableName: "accounts",
        ProjectionExpression: "recentUploads",
      })
      .resolves({ Item: { recentUploads: { a: Date.now(), b: Date.now() } } });

    const response = await handler(apiEvent());

    expect(JSON.parse(response.body).deletingDocuments).toBe(2);
    expect(
      s3Mock.commandCalls(DeleteObjectCommand).map((c) => c.args[0].input.Key),
    ).toEqual(["raw/a/a.pdf", "raw/b/b.md"]);
  });

  it("leaves the refund of a document already DELETING to whoever marked it", async () => {
    storageBytes = 150;
    documents[0].status = "DELETING";

    await handler(apiEvent());

    // The 100 bytes left belong to document a, so they are not drift either.
    expect(transactions()).toEqual([
      {
        marked: ["DOC#a", "DOC#b"],
        nextBytes: 100,
        refunded: ["STORAGE#delete:b"],
      },
    ]);
    expect(s3Mock.commandCalls(DeleteObjectCommand)).toHaveLength(2);
  });

  it("reads the documents again when one changed before its transaction", async () => {
    storageBytes = 170;
    dynamoMock.on(TransactWriteCommand).callsFakeOnce(() => {
      documents[0].countedBytes = 120;
      throw new TransactionCanceledException({
        $metadata: {},
        message: "cancelled",
        CancellationReasons: [
          { Code: "None" },
          { Code: "ConditionalCheckFailed" },
        ],
      });
    });

    const response = await handler(apiEvent());

    expect(response.statusCode).toBe(202);
    expect(transactions().map((write) => write.nextBytes)).toEqual([20, 0]);
    expect(s3Mock.commandCalls(DeleteObjectCommand)).toHaveLength(2);
  });

  it("deletes no source when a transaction fails", async () => {
    dynamoMock.on(TransactWriteCommand).rejects(new Error("timeout"));

    const response = await handler(apiEvent());

    expect(response.statusCode).toBe(500);
    expect(s3Mock.commandCalls(DeleteObjectCommand)).toHaveLength(0);
  });

  it("backs off before resending throttled tag deletes", async () => {
    const unprocessed = {
      tags: [
        { DeleteRequest: { Key: { pk: "USER#owner", sk: "TAG#research" } } },
      ],
    };
    const sentAt: number[] = [];
    dynamoMock.on(BatchWriteCommand).callsFake(() => {
      sentAt.push(Date.now());
      return sentAt.length < 3 ? { UnprocessedItems: unprocessed } : {};
    });

    const response = await handler(apiEvent());

    expect(response.statusCode).toBe(202);
    expect(dynamoMock.commandCalls(BatchWriteCommand)).toHaveLength(3);
    expect(sentAt[1] - sentAt[0]).toBeGreaterThanOrEqual(99);
    expect(sentAt[2] - sentAt[1]).toBeGreaterThanOrEqual(199);
  });
});
