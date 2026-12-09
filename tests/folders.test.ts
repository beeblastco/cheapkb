import {
  SendMessageBatchCommand,
  SendMessageCommand,
  SQSClient,
} from "@aws-sdk/client-sqs";
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.TABLE_NAME = "meta";
  process.env.ACCOUNTS_TABLE_NAME = "accounts";
  process.env.PIPELINE_QUEUE_URL = "https://sqs.example.com/pipeline";
});
const edits = vi.hoisted(() => ({ editDocument: vi.fn() }));
vi.mock("../functions/utils", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../functions/utils")>()),
  checkRateLimit: vi.fn().mockResolvedValue({ allowed: true, remaining: 59 }),
}));
vi.mock("../functions/admin/update", () => edits);

import { handler as folders } from "../functions/admin/folders";
import { handler as move } from "../functions/move";
import { apiEvent, sqsEvent } from "./helpers/events";

const dynamoMock = mockClient(DynamoDBDocumentClient);
const sqsMock = mockClient(SQSClient);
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

function moveMessage(documentId: string): string {
  return JSON.stringify({
    stage: "move",
    documentId: documentId,
    userId: "owner",
  });
}

describe("PATCH /folders", () => {
  beforeEach(() => {
    dynamoMock.reset();
    sqsMock.reset();
    dynamoMock.on(GetCommand).resolves({});
    dynamoMock.on(PutCommand).resolves({});
    dynamoMock.on(UpdateCommand).resolves({});
    sqsMock.on(SendMessageBatchCommand).resolves({ Failed: [] });
    dynamoMock.on(QueryCommand).resolves({ Items: [] });
    dynamoMock.on(QueryCommand, { IndexName: "GSI2" }).resolves({
      Items: [
        {
          pk: "DOC#doc-1",
          folder: "Projects/acme/",
          filename: "a.pdf",
          mimeType: "application/pdf",
        },
        {
          pk: "DOC#doc-2",
          folder: "Projects/acme/notes/",
          filename: "b.md",
          mimeType: "text/markdown",
        },
        {
          pk: "DOC#doc-3",
          folder: "Inbox/",
          movingTo: "Projects/acme/z/",
          filename: "c.md",
          mimeType: "text/markdown",
        },
        {
          pk: "DOC#doc-4",
          folder: "Projects/acmex/",
          filename: "d.md",
          mimeType: "text/markdown",
        },
      ],
    });
  });

  it("records where each document under the folder is going, including one still moving in", async () => {
    dynamoMock
      .on(GetCommand, { Key: { pk: "ACCOUNT#owner", sk: "MCP_KEY" } })
      .resolves({ Item: { folder: "Projects/acme/notes/" } });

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
      // The agent key limited to a subfolder follows the rename.
      ["ACCOUNT#owner", "Clients/acme/notes/"],
    ]);
    const entries = sqsMock.commandCalls(SendMessageBatchCommand)[0].args[0]
      .input.Entries!;
    expect(entries.map((entry) => JSON.parse(entry.MessageBody!))).toEqual(
      ["doc-1", "doc-2", "doc-3"].map((documentId) => ({
        stage: "move",
        documentId: documentId,
        userId: "owner",
      })),
    );
  });

  it("refuses a target that already holds one of the names, before moving anything", async () => {
    dynamoMock
      .on(GetCommand)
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
});

describe("move stage", () => {
  beforeEach(() => {
    dynamoMock.reset();
    sqsMock.reset();
    dynamoMock.on(UpdateCommand).resolves({});
    edits.editDocument.mockReset();
    edits.editDocument.mockResolvedValue({ statusCode: 200 });
  });

  it("moves the document to its movingTo, then clears only that target", async () => {
    dynamoMock.on(GetCommand).resolves({
      Item: {
        pk: "DOC#doc-2",
        userId: "owner",
        folder: "Projects/acme/notes/",
        movingTo: "Clients/acme/notes/",
      },
    });

    const result = await move(sqsEvent("m-1", moveMessage("doc-2")));

    expect(result.batchItemFailures).toEqual([]);
    expect(edits.editDocument.mock.calls[0][2]).toBe("Clients/acme/notes/");
    const clear = dynamoMock.commandCalls(UpdateCommand)[0].args[0].input;
    expect(clear.UpdateExpression).toBe("REMOVE movingTo");
    expect(clear.ExpressionAttributeValues).toEqual({
      ":target": "Clients/acme/notes/",
    });
  });

  it("skips a document with no move left, and asks a busy one again later", async () => {
    dynamoMock
      .on(GetCommand)
      .resolvesOnce({ Item: { pk: "DOC#doc-1", userId: "owner" } })
      .resolves({
        Item: { pk: "DOC#doc-2", userId: "owner", movingTo: "B/" },
      });
    edits.editDocument.mockResolvedValue({
      statusCode: 409,
      body: JSON.stringify({ error: "Cannot edit metadata" }),
    });

    const done = await move(sqsEvent("m-1", moveMessage("doc-1")));
    const busy = await move(sqsEvent("m-2", moveMessage("doc-2")));

    expect(done.batchItemFailures).toEqual([]);
    expect(busy.batchItemFailures).toEqual([]);
    expect(edits.editDocument).toHaveBeenCalledTimes(1);
    const retry = sqsMock.commandCalls(SendMessageCommand)[0].args[0].input;
    expect(retry.DelaySeconds).toBe(900);
    expect(JSON.parse(retry.MessageBody!).attempt).toBe(1);
    expect(dynamoMock.commandCalls(UpdateCommand)).toHaveLength(0);
  });
});
