import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import {
  DeleteObjectCommand,
  HeadObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import {
  SendMessageBatchCommand,
  SendMessageCommand,
  SQSClient,
} from "@aws-sdk/client-sqs";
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
  process.env.PIPELINE_QUEUE_URL = "https://sqs.example.com/pipeline";
});

import { apiEvent, sqsEvent } from "./helpers/events";
import { rustHandler, stubLimits } from "./helpers/rust";

// SHA-256 of the test caller, "owner".
const OWNER_GROUP =
  "4c1029697ee358715d3a14a2add817c4b01651440de808371f78165ac90dc581";
const folders = rustHandler("admin-folders");
const move = rustHandler("move");
const pipeline = rustHandler("pipeline");

const dynamoMock = mockClient(DynamoDBDocumentClient);
const s3Mock = mockClient(S3Client);
const sqsMock = mockClient(SQSClient);
const SOURCES: Record<string, string> = {
  "DOC#doc-1": "raw/doc-1/a.pdf",
  "DOC#doc-2": "raw/doc-2/b.pdf",
  "DOC#doc-3": "raw/doc-3/c.pdf",
};
const DOC_2 = { pk: "DOC#doc-2", sk: "META" };
const { requestContext } = apiEvent();

function patchFolder(body: unknown) {
  return apiEvent({
    body: JSON.stringify(body),
    requestContext: {
      ...requestContext,
      http: { ...requestContext.http, method: "PATCH" },
    },
  });
}

function deleteChosen(documentIds: unknown, folder?: string) {
  return apiEvent({
    body: JSON.stringify({ documentIds: documentIds }),
    requestContext: {
      ...requestContext,
      http: { ...requestContext.http, method: "DELETE" },
      authorizer: {
        lambda: { userId: "owner", ...(folder && { folder: folder }) },
      },
    },
  });
}

function moveMessage(documentId: string, to: string): string {
  return JSON.stringify({
    stage: "move",
    documentId: documentId,
    userId: "owner",
    to: to,
  });
}

describe("PATCH /folders", () => {
  beforeEach(() => {
    dynamoMock.reset();
    sqsMock.reset();
    stubLimits("checkRateLimit");
    dynamoMock.on(GetCommand).resolves({});
    dynamoMock.on(PutCommand).resolves({});
    dynamoMock.on(UpdateCommand).resolves({});
    dynamoMock.on(BatchWriteCommand).resolves({});
    sqsMock.on(SendMessageBatchCommand).resolves({ Failed: [] });
    dynamoMock.on(QueryCommand).resolves({ Items: [] });
    // The index lags: it still shows doc-3 in Inbox/, while its row is moving into the folder.
    dynamoMock.on(QueryCommand, { IndexName: "GSI2" }).resolves({
      Items: ["doc-1", "doc-2", "doc-3", "doc-4"].map((id) => ({
        pk: `DOC#${id}`,
        folder: "Inbox/",
      })),
    });
    dynamoMock.on(BatchGetCommand).resolves({
      Responses: {
        meta: [
          ["doc-1", "Projects/acme/", undefined, "a.pdf", "application/pdf"],
          ["doc-2", "Projects/acme/notes/", undefined, "b.md", "text/markdown"],
          ["doc-3", "Inbox/", "Projects/acme/z/", "c.md", "text/markdown"],
          ["doc-4", "Projects/acmex/", undefined, "d.md", "text/markdown"],
        ].map(([id, folder, movingTo, filename, mimeType]) => ({
          pk: `DOC#${id}`,
          userId: "owner",
          folder: folder,
          ...(movingTo ? { movingTo: movingTo } : {}),
          filename: filename,
          mimeType: mimeType,
        })),
      },
    });
  });

  it("records where each document under the folder is going, including one still moving in", async () => {
    const response = await folders(
      patchFolder({ from: "Projects/acme", to: "Clients/acme" }),
    );

    expect(response.statusCode).toBe(202);
    const targets = dynamoMock
      .commandCalls(UpdateCommand)
      .map((call) => call.args[0].input)
      .map((input) => [input.Key!.pk, input.ExpressionAttributeValues![":to"]]);
    expect(targets).toEqual([
      ["DOC#doc-1", "Clients/acme/"],
      ["DOC#doc-2", "Clients/acme/notes/"],
      ["DOC#doc-3", "Clients/acme/z/"],
    ]);
    const entries = sqsMock.commandCalls(SendMessageBatchCommand)[0].args[0]
      .input.Entries!;
    expect(entries.map((entry) => JSON.parse(entry.MessageBody!))).toEqual(
      targets.slice(0, 3).map(([pk, to]) => ({
        stage: "move",
        documentId: String(pk).slice(4),
        userId: "owner",
        to: to,
      })),
    );
  });

  it("resends failed moves, then clears the ones that never went out", async () => {
    // doc-2 fails every time; on the resends it is the only entry, so its id is "0".
    sqsMock
      .on(SendMessageBatchCommand)
      .resolvesOnce({
        Failed: [{ Id: "1", SenderFault: false, Code: "InternalError" }],
      })
      .resolves({
        Failed: [{ Id: "0", SenderFault: false, Code: "InternalError" }],
      });

    const response = await folders(
      patchFolder({ from: "Projects/acme", to: "Clients/acme" }),
    );

    expect(response.statusCode).toBe(500);
    expect(sqsMock.commandCalls(SendMessageBatchCommand)).toHaveLength(3);
    const cleared = dynamoMock
      .commandCalls(UpdateCommand)
      .map((call) => call.args[0].input)
      .filter((input) => input.UpdateExpression === "REMOVE movingTo");
    expect(cleared.map((input) => input.Key!.pk)).toEqual(["DOC#doc-2"]);
  });

  it("refuses a target that already holds one of the names, before moving anything", async () => {
    dynamoMock
      .on(GetCommand, { TableName: "meta" })
      .resolvesOnce({ Item: { documentId: "doc-9" } })
      .resolves({});

    const response = await folders(
      patchFolder({ from: "Projects/acme", to: "Clients/acme" }),
    );

    expect(response.statusCode).toBe(409);
    expect(JSON.parse(response.body!).error).toBe(
      '"Clients/acme" already has a file named "a.pdf"',
    );
    expect(dynamoMock.commandCalls(UpdateCommand)).toHaveLength(0);
    expect(sqsMock.commandCalls(SendMessageBatchCommand)).toHaveLength(0);
  });

  it("counts a name once when the target holds it and two chosen files share it", async () => {
    dynamoMock.on(GetCommand).callsFake((input) => ({
      Item: input.Key.pk.startsWith("DOC#")
        ? {
            pk: input.Key.pk,
            userId: "owner",
            folder: "A/",
            filename: "r.pdf",
            mimeType: "application/pdf",
          }
        : { documentId: "doc-9" },
    }));

    const response = await folders(
      patchFolder({ documentIds: ["doc-1", "doc-2"], to: "C" }),
    );

    expect(JSON.parse(response.body!)).toEqual({
      code: "NAME_TAKEN",
      error: '"C" already has a file named "r.pdf"',
      names: ["r.pdf"],
    });
  });

  it("answers 404 for a folder that does not exist, and creates nothing", async () => {
    const response = await folders(patchFolder({ from: "Typo", to: "New" }));

    expect(response.statusCode).toBe(404);
    expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(0);
  });

  it("answers 202 when a rename that already finished is sent again", async () => {
    const response = await folders(
      patchFolder({ from: "Old", to: "Projects/acme" }),
    );

    expect(response.statusCode).toBe(202);
  });

  it("moves a document only the account's recent uploads list yet", async () => {
    dynamoMock
      .on(GetCommand, { TableName: "accounts" })
      .resolves({ Item: { recentUploads: { "doc-5": 1 } } });
    dynamoMock.on(BatchGetCommand).callsFake((input) => ({
      Responses: {
        meta: input.RequestItems.meta.Keys.filter(
          (key: { pk: string }) => key.pk === "DOC#doc-5",
        ).map(() => ({
          pk: "DOC#doc-5",
          userId: "owner",
          folder: "Projects/acme/",
          filename: "new.md",
          mimeType: "text/markdown",
        })),
      },
    }));

    const response = await folders(
      patchFolder({ from: "Projects/acme", to: "Clients/acme" }),
    );

    expect(JSON.parse(response.body!).movingDocuments).toBe(1);
  });

  it("keeps a marker a move into the parent recreates", async () => {
    dynamoMock
      .on(QueryCommand, {
        KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
      })
      .resolves({ Items: [{ sk: "FOLDER#a/b/b/" }] });

    await folders(patchFolder({ from: "a/b", to: "a" }));

    const deleted = dynamoMock
      .commandCalls(BatchWriteCommand)
      .flatMap((call) => call.args[0].input.RequestItems!.meta)
      .map((request) => request.DeleteRequest!.Key!.sk);
    expect(deleted).toEqual(["FOLDER#a/b/b/"]);
  });

  it("refuses two chosen files with the same name for one folder", async () => {
    dynamoMock
      .on(GetCommand, { Key: { pk: "DOC#doc-1", sk: "META" } })
      .resolves({
        Item: {
          pk: "DOC#doc-1",
          userId: "owner",
          folder: "A/",
          filename: "r.pdf",
          mimeType: "application/pdf",
        },
      });
    dynamoMock
      .on(GetCommand, { Key: { pk: "DOC#doc-2", sk: "META" } })
      .resolves({
        Item: {
          pk: "DOC#doc-2",
          userId: "owner",
          folder: "B/",
          filename: "r.pdf",
          mimeType: "application/pdf",
        },
      });

    const response = await folders(
      patchFolder({ documentIds: ["doc-1", "doc-2"], to: "C" }),
    );

    expect(response.statusCode).toBe(409);
    expect(JSON.parse(response.body!).names).toEqual(["r.pdf"]);
    expect(dynamoMock.commandCalls(UpdateCommand)).toHaveLength(0);
  });

  it("refuses to move a folder into itself", async () => {
    const response = await folders(
      patchFolder({ from: "Projects", to: "Projects/acme" }),
    );

    expect(response.statusCode).toBe(400);
    expect(sqsMock.commandCalls(SendMessageBatchCommand)).toHaveLength(0);
  });

  it("moves only the caller's chosen documents into one folder", async () => {
    dynamoMock
      .on(GetCommand, { Key: { pk: "DOC#doc-1", sk: "META" } })
      .resolves({ Item: { pk: "DOC#doc-1", userId: "owner", folder: "A/" } });
    dynamoMock
      .on(GetCommand, { Key: { pk: "DOC#doc-x", sk: "META" } })
      .resolves({ Item: { pk: "DOC#doc-x", userId: "someone-else" } });

    const response = await folders(
      patchFolder({ documentIds: ["doc-1", "doc-x"], to: "" }),
    );

    expect(JSON.parse(response.body!)).toEqual({
      folder: "",
      movingDocuments: 1,
    });
    expect(
      dynamoMock.commandCalls(UpdateCommand)[0].args[0].input.Key!.pk,
    ).toBe("DOC#doc-1");
  });

  it("keeps a folder key below its own folder on create, move and delete", async () => {
    dynamoMock
      .on(GetCommand, { Key: { pk: "DOC#doc-1", sk: "META" } })
      .resolves({
        Item: { pk: "DOC#doc-1", userId: "owner", folder: "Projects/acme/" },
      });
    dynamoMock
      .on(GetCommand, { Key: { pk: "DOC#doc-4", sk: "META" } })
      .resolves({
        Item: { pk: "DOC#doc-4", userId: "owner", folder: "Projects/acmex/" },
      });
    dynamoMock
      .on(GetCommand, { Key: { pk: "DOC#doc-3", sk: "META" } })
      .resolves({
        Item: {
          pk: "DOC#doc-3",
          userId: "owner",
          folder: "Inbox/",
          movingTo: "Projects/acme/z/",
        },
      });
    const asKey = (
      method: string,
      input: { body?: unknown; path?: string },
    ): ReturnType<typeof apiEvent> =>
      apiEvent({
        body: input.body === undefined ? undefined : JSON.stringify(input.body),
        queryStringParameters: input.path ? { path: input.path } : undefined,
        requestContext: {
          ...requestContext,
          http: { ...requestContext.http, method: method },
          authorizer: {
            lambda: { userId: "owner", folder: "Projects/acme/" },
          },
        },
      });

    const refused = await Promise.all([
      folders(asKey("POST", { body: { path: "Other" } })),
      folders(asKey("DELETE", { path: "Projects/acme" })),
      folders(
        asKey("PATCH", { body: { from: "Projects/acme", to: "Projects/b" } }),
      ),
      folders(
        asKey("PATCH", {
          body: { from: "Projects/acme/notes", to: "Projects/acmex" },
        }),
      ),
      folders(
        asKey("PATCH", { body: { documentIds: ["doc-1"], to: "Other" } }),
      ),
    ]);
    expect(refused.map((response) => response.statusCode)).toEqual([
      403, 403, 403, 403, 403,
    ]);
    expect(dynamoMock.commandCalls(UpdateCommand)).toHaveLength(0);
    expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(0);

    const moved = await folders(
      asKey("PATCH", {
        body: {
          documentIds: ["doc-1", "doc-3", "doc-4"],
          to: "Projects/acme/old",
        },
      }),
    );

    // doc-3 is only queued to move in, and doc-4's folder just shares the prefix's letters.
    expect(JSON.parse(moved.body!)).toEqual({
      folder: "Projects/acme/old/",
      movingDocuments: 1,
    });
    const [recorded] = dynamoMock.commandCalls(UpdateCommand);
    const [{ input }] = recorded.args;
    expect(input.Key!.pk).toBe("DOC#doc-1");
    // The write itself checks the folder, so a document moved out meanwhile is not pulled back.
    expect(input.ExpressionAttributeValues![":scope"]).toBe("Projects/acme/");
  });
});

describe("DELETE /folders", () => {
  beforeEach(() => {
    dynamoMock.reset();
    s3Mock.reset();
    dynamoMock.on(GetCommand).resolves({});
    dynamoMock.on(QueryCommand).resolves({ Items: [] });
    // Marking returns the row it replaced.
    dynamoMock.on(UpdateCommand).callsFake((input) => ({
      Attributes: {
        pk: input.Key.pk,
        sourceKey: SOURCES[input.Key.pk],
      },
    }));
    dynamoMock.on(BatchWriteCommand).resolves({});
    dynamoMock.on(BatchGetCommand).resolves({
      Responses: {
        meta: [
          {
            pk: "DOC#doc-1",
            userId: "owner",
            folder: "Old/",
            status: "EMBEDDED",
            sourceKey: "raw/doc-1/a.pdf",
          },
          {
            pk: "DOC#doc-3",
            userId: "owner",
            folder: "Old/",
            status: "QUEUED",
            sourceKey: "raw/doc-3/c.pdf",
          },
          {
            pk: "DOC#doc-2",
            userId: "owner",
            folder: "Old/",
            sourceKey: "raw/doc-2/b.pdf",
            countedBytes: 50,
          },
        ],
      },
    });
    dynamoMock.on(QueryCommand, { IndexName: "GSI2" }).resolves({
      Items: [{ pk: "DOC#doc-1" }, { pk: "DOC#doc-2" }, { pk: "DOC#doc-3" }],
    });
    s3Mock.on(HeadObjectCommand).resolves({ ContentLength: 1234 });
    s3Mock.on(DeleteObjectCommand).resolves({});
  });

  it("saves an older document's size before deleting its file, but not one ingest has yet to charge", async () => {
    const response = await folders(
      apiEvent({
        queryStringParameters: { path: "Old" },
        requestContext: {
          ...requestContext,
          http: { ...requestContext.http, method: "DELETE" },
        },
      }),
    );

    expect(response.statusCode).toBe(202);
    expect(s3Mock.commandCalls(HeadObjectCommand)).toHaveLength(1);
    const saved = dynamoMock
      .commandCalls(UpdateCommand)
      .map((call) => call.args[0].input)
      .filter((input) => input.UpdateExpression === "SET countedBytes = :b");
    expect(
      saved.map((input) => [
        input.Key!.pk,
        input.ExpressionAttributeValues![":b"],
      ]),
    ).toEqual([["DOC#doc-1", 1234]]);
    // Saved before the mark, so a retry after a cut-short request, which sees DELETING, has it.
    const writes = dynamoMock
      .commandCalls(UpdateCommand)
      .map((call) => call.args[0].input)
      .filter((input) => input.Key!.pk === "DOC#doc-1")
      .map((input) => input.UpdateExpression);
    expect(writes[0]).toBe("SET countedBytes = :b");
    expect(
      s3Mock
        .commandCalls(DeleteObjectCommand)
        .map((call) => call.args[0].input.Key)
        .sort(),
    ).toEqual(["raw/doc-1/a.pdf", "raw/doc-2/b.pdf", "raw/doc-3/c.pdf"]);
  });

  it("refunds the documents it marked in one write, but not one another delete marked first", async () => {
    const account = {
      pk: "ACCOUNT#owner",
      sk: "PROFILE",
      storageBytes: 5000,
      storageCostUpdatedAt: new Date().toISOString(),
    };
    dynamoMock
      .on(GetCommand, { TableName: "accounts" })
      .resolves({ Item: account });
    const bytes: Record<string, number> = { "doc-1": 1234, "doc-2": 50 };
    dynamoMock.on(UpdateCommand).callsFake((input) => {
      const id = input.Key.pk.slice(4);
      const status = id === "doc-3" ? "DELETING" : "EMBEDDED";
      return {
        Attributes: {
          pk: input.Key.pk,
          status: status,
          countedBytes: bytes[id] ?? 700,
          sourceKey: `raw/${id}/f`,
        },
      };
    });
    dynamoMock.on(TransactWriteCommand).resolves({});

    const response = await folders(
      apiEvent({
        queryStringParameters: { path: "Old" },
        requestContext: {
          ...requestContext,
          http: { ...requestContext.http, method: "DELETE" },
        },
      }),
    );

    expect(response.statusCode).toBe(202);
    const writes = dynamoMock.commandCalls(TransactWriteCommand);
    expect(writes).toHaveLength(1);
    const [storage, ...operations] = writes[0].args[0].input.TransactItems!;
    expect(storage.Update!.ExpressionAttributeValues![":nextBytes"]).toBe(3716);
    expect(operations.map((write) => write.Put!.Item!.sk)).toEqual([
      "STORAGE#delete:doc-1",
      "STORAGE#delete:doc-2",
    ]);
  });

  it("still deletes a finished document's missing file, so its delete marker starts the cleanup", async () => {
    s3Mock
      .on(HeadObjectCommand)
      .rejects(Object.assign(new Error("Not Found"), { name: "NotFound" }));

    const response = await folders(
      apiEvent({
        queryStringParameters: { path: "Old" },
        requestContext: {
          ...requestContext,
          http: { ...requestContext.http, method: "DELETE" },
        },
      }),
    );

    expect(response.statusCode).toBe(202);
    expect(
      s3Mock
        .commandCalls(DeleteObjectCommand)
        .map((call) => call.args[0].input.Key)
        .sort(),
    ).toEqual(["raw/doc-1/a.pdf", "raw/doc-2/b.pdf", "raw/doc-3/c.pdf"]);
  });
});

describe("DELETE /folders with documentIds", () => {
  const inFolder = {
    userId: "owner",
    folder: "Projects/acme/",
    status: "EMBEDDED",
    countedBytes: 100,
  };

  beforeEach(() => {
    dynamoMock.reset();
    s3Mock.reset();
    dynamoMock.on(GetCommand).resolves({});
    dynamoMock.on(GetCommand, { TableName: "accounts" }).resolves({
      Item: {
        pk: "ACCOUNT#owner",
        sk: "PROFILE",
        storageBytes: 5000,
        storageCostUpdatedAt: new Date().toISOString(),
      },
    });
    dynamoMock.on(UpdateCommand).callsFake((input) => ({
      Attributes: { ...inFolder, pk: input.Key.pk },
    }));
    dynamoMock.on(TransactWriteCommand).resolves({});
    s3Mock.on(DeleteObjectCommand).resolves({});
    sqsMock.reset();
    sqsMock.on(SendMessageCommand).resolves({});
  });

  it("deletes only the caller's documents that are and stay in the key's folder", async () => {
    const rows = [
      { ...inFolder, pk: "DOC#mine", sourceKey: "raw/mine/a.pdf" },
      { ...inFolder, pk: "DOC#no-source" },
      { ...inFolder, pk: "DOC#foreign", userId: "someone-else" },
      { ...inFolder, pk: "DOC#outside", folder: "Projects/acmex/" },
      { ...inFolder, pk: "DOC#leaving", movingTo: "Private/" },
    ];
    dynamoMock.on(BatchGetCommand).resolves({ Responses: { meta: rows } });

    const response = await folders(
      deleteChosen(
        [
          "mine",
          "mine",
          "no-source",
          "foreign",
          "outside",
          "leaving",
          "missing",
        ],
        "Projects/acme/",
      ),
    );

    expect(response.statusCode).toBe(202);
    const notFound = { status: 404, error: "Document not found" };
    expect(JSON.parse(response.body!)).toEqual({
      deletingDocuments: 2,
      failed: [
        { ...notFound, documentId: "foreign" },
        { ...notFound, documentId: "outside" },
        { ...notFound, documentId: "leaving" },
        { ...notFound, documentId: "missing" },
      ],
    });
    expect(
      dynamoMock
        .commandCalls(UpdateCommand)
        .map((call) => call.args[0].input.Key!.pk)
        .sort(),
    ).toEqual(["DOC#mine", "DOC#no-source"]);
    expect(
      s3Mock
        .commandCalls(DeleteObjectCommand)
        .map((call) => call.args[0].input.Key)
        .sort(),
    ).toEqual(["raw/mine/a.pdf", "raw/no-source/source"]);
    const [read] = dynamoMock.commandCalls(BatchGetCommand);
    expect(read.args[0].input.RequestItems!.meta.ConsistentRead).toBe(true);
    // The pipeline finishes only what passed the checks, should this call die halfway.
    const [later] = sqsMock.commandCalls(SendMessageCommand);
    const message = JSON.parse(later.args[0].input.MessageBody!);
    expect(later.args[0].input.DelaySeconds).toBe(900);
    expect(later.args[0].input.MessageGroupId).toBe(OWNER_GROUP);
    expect(message.documentIds.sort()).toEqual(["mine", "no-source"]);
  });

  it("refuses a document that left the key's folder after it was read", async () => {
    const mine = { ...inFolder, pk: "DOC#mine", sourceKey: "raw/mine/a.pdf" };
    dynamoMock.on(BatchGetCommand).resolves({ Responses: { meta: [mine] } });
    dynamoMock
      .on(GetCommand, { Key: { pk: "DOC#mine", sk: "META" } })
      .resolves({ Item: { ...mine, folder: "Private/" } });
    // Stands in for DynamoDB: the write fails only when its condition holds the folder.
    dynamoMock.on(UpdateCommand).callsFake((input) => {
      if (
        input.ConditionExpression.includes("begins_with(folder, :scope)") &&
        input.ExpressionAttributeValues[":scope"] === "Projects/acme/"
      ) {
        throw new ConditionalCheckFailedException({
          message: "outside",
          $metadata: {},
        });
      }
      return { Attributes: mine };
    });

    const response = await folders(deleteChosen(["mine"], "Projects/acme/"));

    expect(JSON.parse(response.body!)).toEqual({
      deletingDocuments: 0,
      failed: [
        { documentId: "mine", status: 404, error: "Document not found" },
      ],
    });
    expect(s3Mock.commandCalls(DeleteObjectCommand)).toHaveLength(0);
  });

  it("marks nothing when the message that finishes a cut-short call cannot be queued", async () => {
    dynamoMock
      .on(BatchGetCommand)
      .resolves({ Responses: { meta: [{ ...inFolder, pk: "DOC#mine" }] } });
    sqsMock.on(SendMessageCommand).rejects(new Error("SQS is down"));

    await expect(folders(deleteChosen(["mine"]))).rejects.toThrow();

    expect(dynamoMock.commandCalls(UpdateCommand)).toHaveLength(0);
  });

  it("frees the file name of a deleted document, never one a new upload took", async () => {
    const mine = { ...inFolder, pk: "DOC#mine", dedupeKey: "name-1" };
    dynamoMock.on(BatchGetCommand).resolves({ Responses: { meta: [mine] } });
    // Moved between the read and the mark, which returns the name it holds now.
    dynamoMock
      .on(UpdateCommand)
      .resolves({ Attributes: { ...mine, dedupeKey: "name-2" } });

    await folders(deleteChosen(["mine"]));

    const freed = dynamoMock
      .commandCalls(TransactWriteCommand)
      .flatMap((call) => call.args[0].input.TransactItems!)
      .flatMap((write) => write.Delete ?? []);
    expect(freed).toHaveLength(1);
    expect(freed[0]).toMatchObject({
      Key: { pk: "USER#owner", sk: "DOCUMENT#name-2" },
      ConditionExpression:
        "attribute_not_exists(pk) OR documentId = :documentId",
      ExpressionAttributeValues: { ":documentId": "mine" },
    });
  });

  it("saves the size of an older document that stopped after it was charged, not before", async () => {
    const stopped = { ...inFolder, countedBytes: undefined, status: "FAILED" };
    const rows = [
      { ...stopped, pk: "DOC#charged", failedStep: "EMBEDDING" },
      { ...stopped, pk: "DOC#refused", failedStep: "UPLOAD" },
    ].map((row) => ({ ...row, sourceKey: `raw/${row.pk.slice(4)}/a.pdf` }));
    dynamoMock.on(BatchGetCommand).resolves({ Responses: { meta: rows } });
    s3Mock.on(HeadObjectCommand).resolves({ ContentLength: 1234 });

    await folders(deleteChosen(["charged", "refused"]));

    const saved = dynamoMock
      .commandCalls(UpdateCommand)
      .map((call) => call.args[0].input)
      .filter((input) => input.UpdateExpression === "SET countedBytes = :b");
    expect(
      saved.map((input) => [
        input.Key!.pk,
        input.ExpressionAttributeValues![":b"],
      ]),
    ).toEqual([["DOC#charged", 1234]]);
  });

  it("reports a document being edited and one whose file stays, and refunds only the rest", async () => {
    const rows = ["done", "edited", "stuck"].map((id) => ({
      ...inFolder,
      pk: `DOC#${id}`,
      sourceKey: `raw/${id}/a.pdf`,
    }));
    dynamoMock.on(BatchGetCommand).resolves({ Responses: { meta: rows } });
    dynamoMock
      .on(GetCommand, { Key: { pk: "DOC#edited", sk: "META" } })
      .resolves({ Item: { ...rows[1], status: "UPDATING" } });
    dynamoMock
      .on(UpdateCommand, { Key: { pk: "DOC#edited", sk: "META" } })
      .rejects(
        new ConditionalCheckFailedException({
          message: "lease is live",
          $metadata: {},
        }),
      );
    s3Mock
      .on(DeleteObjectCommand, { Key: "raw/stuck/a.pdf" })
      .rejects(new Error("S3 is down"));

    const response = await folders(deleteChosen(["done", "edited", "stuck"]));

    const unfinished = "Delete did not finish, try again";
    expect(JSON.parse(response.body!)).toEqual({
      deletingDocuments: 1,
      failed: [
        {
          documentId: "edited",
          status: 409,
          error: "Document is being edited, try again",
        },
        { documentId: "stuck", status: 500, error: unfinished },
      ],
    });
    const errors = dynamoMock
      .commandCalls(UpdateCommand)
      .map((call) => call.args[0].input)
      .filter((input) => input.ExpressionAttributeValues![":e"])
      .map((input) => [input.Key!.pk, input.ExpressionAttributeValues![":e"]]);
    expect(errors).toEqual([["DOC#stuck", unfinished]]);
    const writes = dynamoMock.commandCalls(TransactWriteCommand);
    expect(writes).toHaveLength(1);
    const [storage, ...operations] = writes[0].args[0].input.TransactItems!;
    expect(storage.Update!.ExpressionAttributeValues![":nextBytes"]).toBe(4900);
    expect(operations.map((write) => write.Put!.Item!.sk)).toEqual([
      "STORAGE#delete:done",
    ]);
  });

  it("refuses a list that is empty, too long or not ids", async () => {
    const tooMany = Array.from({ length: 101 }, (_, index) => `doc-${index}`);
    for (const documentIds of [[], tooMany, [1], "doc-1", null]) {
      const response = await folders(deleteChosen(documentIds));
      expect(response.statusCode).toBe(400);
    }
    expect(dynamoMock.commandCalls(UpdateCommand)).toHaveLength(0);
  });
});

describe("delete stage", () => {
  it("finishes only the documents still marked deleting for their owner", async () => {
    dynamoMock.reset();
    s3Mock.reset();
    s3Mock.on(DeleteObjectCommand).resolves({});
    dynamoMock.on(GetCommand).resolves({});
    for (const [id, status, userId] of [
      ["stuck", "DELETING", "owner"],
      ["refused", "EMBEDDED", "owner"],
      ["foreign", "DELETING", "someone-else"],
    ]) {
      dynamoMock
        .on(GetCommand, {
          Key: { pk: `DOC#${id}`, sk: "META" },
          ConsistentRead: true,
        })
        .resolves({
          Item: { status: status, userId: userId, sourceKey: `raw/${id}/a` },
        });
    }

    const result = await pipeline(
      sqsEvent(
        "m1",
        JSON.stringify({
          stage: "delete",
          documentIds: ["gone", "refused", "foreign", "stuck"],
          userId: "owner",
        }),
      ),
    );

    expect(result.batchItemFailures).toEqual([]);
    expect(
      s3Mock
        .commandCalls(DeleteObjectCommand)
        .map((call) => call.args[0].input.Key),
    ).toEqual(["raw/stuck/a"]);
  });
});

describe("move stage", () => {
  beforeEach(() => {
    dynamoMock.reset();
    sqsMock.reset();
    dynamoMock.on(UpdateCommand).resolves({});
    dynamoMock.on(TransactWriteCommand).resolves({});
    dynamoMock.on(QueryCommand).resolves({ Items: [] });
  });

  it("moves the document to its message's target and ignores a message a newer move replaced", async () => {
    dynamoMock.on(GetCommand).resolves({});
    dynamoMock.on(GetCommand, { Key: DOC_2 }).resolves({
      Item: {
        ...DOC_2,
        userId: "owner",
        filename: "b.md",
        mimeType: "text/markdown",
        status: "EMBEDDED",
        folder: "Projects/acme/notes/",
        movingTo: "Clients/acme/notes/",
      },
    });

    const stale = await move(sqsEvent("m-0", moveMessage("doc-2", "Old/")));
    const result = await move(
      sqsEvent("m-1", moveMessage("doc-2", "Clients/acme/notes/")),
    );

    expect(stale.batchItemFailures).toEqual([]);
    expect(result.batchItemFailures).toEqual([]);
    // The move's own write clears movingTo only while it still names this target.
    const transactions = dynamoMock.commandCalls(TransactWriteCommand);
    expect(transactions).toHaveLength(1);
    const { ConditionExpression, ExpressionAttributeValues, UpdateExpression } =
      transactions[0].args[0].input.TransactItems![0].Update!;
    expect(UpdateExpression).toContain("movingTo");
    expect(ConditionExpression).toContain("movingTo = :movingTo");
    expect(ExpressionAttributeValues).toMatchObject({
      ":folder": "Clients/acme/notes/",
      ":movingTo": "Clients/acme/notes/",
    });
  });

  it("moves a batch of documents at once, and fails only the one that failed", async () => {
    const waiting: Array<() => void> = [];
    dynamoMock.on(GetCommand).resolves({});
    for (const id of ["doc-1", "doc-2", "doc-3"]) {
      dynamoMock
        .on(GetCommand, {
          Key: { pk: `DOC#${id}`, sk: "META" },
          ConsistentRead: true,
        })
        .callsFake(async () => {
          // Answers only once all three have asked.
          await new Promise<void>((resolve) => {
            waiting.push(resolve);
            if (waiting.length === 3) waiting.forEach((answer) => answer());
          });
          if (id === "doc-2") throw new Error("Read failed");
          return {
            Item: {
              pk: `DOC#${id}`,
              sk: "META",
              chunkCount: 1000,
              userId: "owner",
              filename: `${id}.md`,
              mimeType: "text/markdown",
              status: "EMBEDDED",
              movingTo: "B/",
            },
          };
        });
    }

    const result = await move({
      Records: ["doc-1", "doc-2", "doc-3"].flatMap(
        (id) => sqsEvent(id, moveMessage(id, "B/")).Records,
      ),
    });

    expect(result.batchItemFailures).toEqual([{ itemIdentifier: "doc-2" }]);
    expect(dynamoMock.commandCalls(TransactWriteCommand)).toHaveLength(2);
  });

  it("skips a document with no move left, and asks a busy one again later", async () => {
    dynamoMock
      .on(GetCommand)
      .resolvesOnce({ Item: { pk: "DOC#doc-1", userId: "owner" } })
      .resolves({
        Item: {
          pk: "DOC#doc-2",
          userId: "owner",
          filename: "b.md",
          mimeType: "text/markdown",
          status: "CHUNKING",
          movingTo: "B/",
        },
      });

    const done = await move(sqsEvent("m-1", moveMessage("doc-1", "B/")));
    const busy = await move(sqsEvent("m-2", moveMessage("doc-2", "B/")));

    expect(done.batchItemFailures).toEqual([]);
    expect(busy.batchItemFailures).toEqual([]);
    expect(dynamoMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
    const retry = sqsMock.commandCalls(SendMessageCommand)[0].args[0].input;
    expect(retry.DelaySeconds).toBe(5);
    expect(JSON.parse(retry.MessageBody!).waitedSeconds).toBe(5);
    expect(dynamoMock.commandCalls(UpdateCommand)).toHaveLength(0);
  });

  it("waits longer between tries up to a minute, and gives the move up after two hours", async () => {
    dynamoMock.on(GetCommand).resolves({
      Item: {
        ...DOC_2,
        userId: "owner",
        filename: "b.md",
        mimeType: "text/markdown",
        status: "CHUNKING",
        movingTo: "B/",
      },
    });

    // The last one is from before waitedSeconds and starts its two hours again.
    for (const progress of [
      { waitedSeconds: 40 },
      { waitedSeconds: 7140 },
      { attempt: 7 },
    ]) {
      const message = {
        ...JSON.parse(moveMessage("doc-2", "B/")),
        ...progress,
      };
      await move(sqsEvent("m-1", JSON.stringify(message)));
    }
    expect(dynamoMock.commandCalls(UpdateCommand)).toHaveLength(0);
    const last = {
      ...JSON.parse(moveMessage("doc-2", "B/")),
      waitedSeconds: 7200,
    };
    await move(sqsEvent("m-2", JSON.stringify(last)));

    const retries = sqsMock
      .commandCalls(SendMessageCommand)
      .map((call) => call.args[0].input);
    expect(
      retries.map((retry) => [
        retry.DelaySeconds,
        JSON.parse(retry.MessageBody!).waitedSeconds,
      ]),
    ).toEqual([
      [40, 80],
      [60, 7200],
      [5, 5],
    ]);
    const [cleared] = dynamoMock.commandCalls(UpdateCommand);
    expect(cleared.args[0].input.UpdateExpression).toBe("REMOVE movingTo");
  });

  it("tries a move whose write failed again only after 15 minutes, since it rewrote every vector", async () => {
    dynamoMock.on(GetCommand).resolves({});
    dynamoMock.on(GetCommand, { Key: DOC_2 }).resolves({
      Item: {
        ...DOC_2,
        userId: "owner",
        filename: "b.md",
        mimeType: "text/markdown",
        status: "EMBEDDED",
        movingTo: "B/",
      },
    });
    dynamoMock.on(TransactWriteCommand).rejects(new Error("Write failed"));

    await move(sqsEvent("m-1", moveMessage("doc-2", "B/")));

    const [retry] = sqsMock.commandCalls(SendMessageCommand);
    expect(retry.args[0].input.DelaySeconds).toBe(900);
  });
});
