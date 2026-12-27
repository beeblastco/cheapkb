import { DeleteObjectCommand, S3Client } from "@aws-sdk/client-s3";
import {
  BatchGetCommand,
  BatchWriteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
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

describe("DELETE /account/data", () => {
  beforeEach(() => {
    s3Mock.reset();
    dynamoMock.reset();
    const now = new Date().toISOString();
    dynamoMock.on(GetCommand).callsFake((input) => {
      if (input.TableName === "rate-limits") return {};
      return {
        Item: {
          pk: "ACCOUNT#owner",
          sk: "PROFILE",
          storageBytes: 400,
          storageCostCycleStart: now,
          storageCostNano: 0,
          storageCostUpdatedAt: now,
          createdAt: now,
          updatedAt: now,
        },
      };
    });
    dynamoMock.on(PutCommand).resolves({});
    // Marking returns the consistent row, which is where counted bytes come from.
    dynamoMock.on(UpdateCommand).callsFake((input) => ({
      Attributes: {
        pk: input.Key.pk,
        status: "EMBEDDED",
        countedBytes: input.Key.pk === "DOC#a" ? 100 : 50,
      },
    }));
    dynamoMock.on(TransactWriteCommand).resolves({});
    dynamoMock.on(BatchWriteCommand).resolves({});
    dynamoMock.on(QueryCommand, { IndexName: "GSI2" }).resolves({
      Items: [{ pk: "DOC#a" }, { pk: "DOC#b" }],
    });
    dynamoMock.on(BatchGetCommand).callsFake((input) => {
      const rows = [
        { pk: "DOC#a", userId: "owner", sourceKey: "raw/a/a.pdf" },
        { pk: "DOC#b", userId: "owner", sourceKey: "raw/b/b.md" },
      ];
      const asked = input.RequestItems.meta.Keys.map((key: any) => key.pk);
      return {
        Responses: { meta: rows.filter((row) => asked.includes(row.pk)) },
      };
    });
    dynamoMock
      .on(QueryCommand, { TableName: "tags" })
      .resolves({ Items: [{ pk: "USER#owner", sk: "TAG#research" }] });
    dynamoMock
      .on(QueryCommand, { TableName: "meta", IndexName: undefined })
      .resolves({ Items: [] });
    s3Mock.on(DeleteObjectCommand).resolves({});
  });

  it("skips the drift correction when storage changed after it was read", async () => {
    let reads = 0;
    const now = new Date().toISOString();
    dynamoMock.on(GetCommand).callsFake((input) => {
      if (input.TableName === "rate-limits") return {};
      if (input.ProjectionExpression === "recentUploads") return {};
      reads += 1;
      return {
        Item: {
          pk: "ACCOUNT#owner",
          sk: "PROFILE",
          storageBytes: reads === 1 ? 400 : 900,
          storageCostUpdatedAt: now,
          createdAt: now,
          updatedAt: now,
        },
      };
    });

    await handler(apiEvent());

    // Only the refund of the two documents' 150 bytes is written.
    expect(
      dynamoMock
        .commandCalls(TransactWriteCommand)
        .map(
          (c) =>
            c.args[0].input.TransactItems![0].Update!
              .ExpressionAttributeValues![":nextBytes"],
        ),
    ).toEqual([750]);
    expect(s3Mock.commandCalls(DeleteObjectCommand)).toHaveLength(2);
  });

  it("refunds a batch once its sources are gone, under the ids its cleanups check", async () => {
    const order: string[] = [];
    s3Mock.on(DeleteObjectCommand).callsFake(() => {
      order.push("delete");
      return {};
    });
    dynamoMock.on(TransactWriteCommand).callsFake((input) => {
      const [account, ...operations] = input.TransactItems;
      order.push(
        ...operations.map((write: any) => {
          expect(write.Put.ConditionExpression).toBe(
            "attribute_not_exists(pk)",
          );
          return write.Put.Item.sk;
        }),
      );
      // The first write is the drift correction, down to the 150 the documents count.
      expect(account.Update.ExpressionAttributeValues[":nextBytes"]).toBe(
        operations.length ? 250 : 150,
      );
      return {};
    });

    await handler(apiEvent());

    expect(order).toEqual([
      "delete",
      "delete",
      "STORAGE#delete:a",
      "STORAGE#delete:b",
    ]);
  });

  it("still deletes everything when the refund is refused, leaving it to the cleanups", async () => {
    dynamoMock.on(TransactWriteCommand).callsFake((input) => {
      if (input.TransactItems.length === 1) return {};
      throw Object.assign(new Error("cancelled"), {
        name: "TransactionCanceledException",
        CancellationReasons: [
          { Code: "None" },
          { Code: "ConditionalCheckFailed" },
          { Code: "None" },
        ],
      });
    });

    const response = await handler(apiEvent());

    expect(response.statusCode).toBe(202);
    expect(s3Mock.commandCalls(DeleteObjectCommand)).toHaveLength(2);
    expect(dynamoMock.commandCalls(BatchWriteCommand)).toHaveLength(1);
  });

  it("removes drift, then deletes every source, tag and empty folder", async () => {
    dynamoMock
      .on(QueryCommand, { TableName: "meta", IndexName: undefined })
      .resolves({ Items: [{ pk: "USER#owner", sk: "FOLDER#Projects/" }] });

    const response = await handler(apiEvent());

    expect(response.statusCode).toBe(202);
    // 400 stored, 150 counted on documents: the 250 of drift goes first, and
    // the cleanup adapter subtracts the remaining 150 per document.
    const storage =
      dynamoMock.commandCalls(TransactWriteCommand)[0].args[0].input
        .TransactItems?.[0].Update;
    expect(storage?.ExpressionAttributeValues?.[":nextBytes"]).toBe(150);
    expect(
      s3Mock.commandCalls(DeleteObjectCommand).map((c) => c.args[0].input.Key),
    ).toEqual(["raw/a/a.pdf", "raw/b/b.md"]);
    expect(
      dynamoMock
        .commandCalls(UpdateCommand)
        .map((c) => c.args[0].input.ExpressionAttributeValues?.[":s"]),
    ).toEqual(["DELETING", "DELETING"]);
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

  it("never adds storage or refunds twice when the documents are already being deleted", async () => {
    // They count 500 while 400 is stored, so an unguarded correction would add 100.
    dynamoMock.on(UpdateCommand).resolves({
      Attributes: { pk: "DOC#a", status: "DELETING", countedBytes: 500 },
    });
    dynamoMock.on(QueryCommand, { IndexName: "GSI2" }).resolves({
      Items: [{ pk: "DOC#a" }],
    });
    dynamoMock.on(BatchGetCommand).resolves({
      Responses: {
        meta: [
          {
            pk: "DOC#a",
            sk: "META",
            userId: "owner",
            countedBytes: 500,
            sourceKey: "raw/a/a.pdf",
          },
        ],
      },
    });

    await handler(apiEvent());

    expect(dynamoMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });
});
