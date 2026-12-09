import { SendMessageBatchCommand, SQSClient } from "@aws-sdk/client-sqs";
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.TABLE_NAME = "meta";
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

describe("PATCH /folders", () => {
  beforeEach(() => {
    dynamoMock.reset();
    sqsMock.reset();
    dynamoMock.on(GetCommand).resolves({});
    dynamoMock.on(PutCommand).resolves({});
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
      ],
    });
  });

  it("queues one move per document under the folder, subfolders included", async () => {
    const response = await folders(
      patchFolder({ from: "Projects/acme", to: "Clients/acme" }),
    );

    expect(response.statusCode).toBe(202);
    const entries = sqsMock.commandCalls(SendMessageBatchCommand)[0].args[0]
      .input.Entries!;
    expect(entries.map((entry) => JSON.parse(entry.MessageBody!))).toEqual([
      {
        stage: "move",
        documentId: "doc-1",
        userId: "owner",
        from: "Projects/acme/",
        to: "Clients/acme/",
      },
      {
        stage: "move",
        documentId: "doc-2",
        userId: "owner",
        from: "Projects/acme/",
        to: "Clients/acme/",
      },
    ]);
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
    expect(sqsMock.commandCalls(SendMessageBatchCommand)).toHaveLength(0);
  });

  it("refuses to move a folder into itself", async () => {
    const response = await folders(
      patchFolder({ from: "Projects", to: "Projects/acme" }),
    );

    expect(response.statusCode).toBe(400);
    expect(sqsMock.commandCalls(SendMessageBatchCommand)).toHaveLength(0);
  });
});

describe("move stage", () => {
  beforeEach(() => {
    dynamoMock.reset();
    edits.editDocument.mockReset();
    edits.editDocument.mockResolvedValue({ statusCode: 200 });
  });

  it("keeps the part of the path under the moved folder", async () => {
    dynamoMock.on(GetCommand).resolves({
      Item: {
        pk: "DOC#doc-2",
        userId: "owner",
        folder: "Projects/acme/notes/",
      },
    });

    const result = await move(
      sqsEvent(
        "m-1",
        JSON.stringify({
          stage: "move",
          documentId: "doc-2",
          userId: "owner",
          from: "Projects/acme/",
          to: "Clients/acme/",
        }),
      ),
    );

    expect(result.batchItemFailures).toEqual([]);
    expect(edits.editDocument.mock.calls[0][2]).toBe("Clients/acme/notes/");
  });

  it("leaves a document that already left the folder, and retries a busy one", async () => {
    dynamoMock
      .on(GetCommand)
      .resolvesOnce({
        Item: { pk: "DOC#doc-1", userId: "owner", folder: "Projects/acmex/" },
      })
      .resolves({
        Item: { pk: "DOC#doc-2", userId: "owner", folder: "Projects/acme/" },
      });
    edits.editDocument.mockResolvedValue({
      statusCode: 409,
      body: JSON.stringify({ error: "Cannot edit metadata" }),
    });
    const message = (documentId: string): string =>
      JSON.stringify({
        stage: "move",
        documentId: documentId,
        userId: "owner",
        from: "Projects/acme/",
        to: "Clients/acme/",
      });

    const left = await move(sqsEvent("m-1", message("doc-1")));
    const busy = await move(sqsEvent("m-2", message("doc-2")));

    expect(left.batchItemFailures).toEqual([]);
    expect(busy.batchItemFailures).toEqual([{ itemIdentifier: "m-2" }]);
    expect(edits.editDocument).toHaveBeenCalledTimes(1);
  });
});
