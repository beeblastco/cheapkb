import {
  BatchGetCommand,
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Real signing needs a bucket, a region and any credentials; nothing is sent.
vi.hoisted(() => {
  process.env.STORAGE_BUCKET_NAME = "storage-bucket";
  process.env.TABLE_NAME = "meta";
  process.env.AWS_REGION = "us-east-1";
  process.env.AWS_ACCESS_KEY_ID = "test-key";
  process.env.AWS_SECRET_ACCESS_KEY = "test-secret";
});

import { handler as getDocument } from "../functions/admin/get";
import { handler as listDocuments } from "../functions/admin/list";
import type { Document } from "../functions/types";
import { apiEvent } from "./helpers/events";

const dynamoMock = mockClient(DynamoDBDocumentClient);
const DOCX =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

describe("document read APIs", () => {
  beforeEach(() => {
    dynamoMock.reset();
  });

  describe("GET /documents", () => {
    it("queries only the authenticated user's index partition", async () => {
      dynamoMock.on(QueryCommand).resolves({
        Items: [
          {
            pk: "DOC#doc-1",
            sk: "META",
            title: "Document",
            status: "EMBEDDED",
            createdAt: "2026-01-01T00:00:00.000Z",
            countedBytes: 2048,
            chunkCount: 12,
          },
          {
            pk: "DOC#doc-2",
            sk: "META",
            status: "QUEUED",
            updatedAt: new Date().toISOString(),
          },
        ],
      });

      const response = await listDocuments(apiEvent());

      expect(response.statusCode).toBe(200);
      expect(dynamoMock.commandCalls(QueryCommand)[0].args[0].input).toEqual(
        expect.objectContaining({
          IndexName: "GSI2",
          ExpressionAttributeValues: { ":pk": "USER#owner" },
        }),
      );
      expect(JSON.parse(response.body!)).toMatchObject({
        count: 2,
        documents: [
          {
            documentId: "doc-1",
            inFlight: false,
            sizeBytes: 2048,
            chunkCount: 12,
          },
          {
            documentId: "doc-2",
            inFlight: true,
            sizeBytes: null,
            chunkCount: null,
          },
        ],
      });
    });
  });

  describe("GET /documents pages", () => {
    it("returns a cursor from the last document and resumes on the owner's partition", async () => {
      dynamoMock.on(QueryCommand).resolves({
        Items: [
          row("doc-1", "", "2026-03-02T00:00:00.000Z"),
          row("doc-2", "", "2026-03-01T00:00:00.000Z"),
        ],
        LastEvaluatedKey: { pk: "DOC#doc-2" },
      });

      const first = await listDocuments(
        apiEvent({ queryStringParameters: { limit: "2" } }),
      );
      const { cursor, documents } = JSON.parse(first.body!);
      await listDocuments(
        apiEvent({ queryStringParameters: { limit: "2", cursor: cursor } }),
      );

      expect(documents.map((doc: Document) => doc.documentId)).toEqual([
        "doc-1",
        "doc-2",
      ]);
      const [, resumed] = dynamoMock.commandCalls(QueryCommand);
      expect(resumed.args[0].input).toMatchObject({
        Limit: 2,
        ExclusiveStartKey: {
          gsi2pk: "USER#owner",
          gsi2sk: "2026-03-01T00:00:00.000Z",
          pk: "DOC#doc-2",
          sk: "META",
        },
      });
    });

    it("reads on through index pages until a folder's page is full", async () => {
      dynamoMock
        .on(QueryCommand)
        .resolvesOnce({
          Items: [
            row("doc-1", "a/", "2026-03-04T00:00:00.000Z"),
            row("doc-2", "b/", "2026-03-03T00:00:00.000Z"),
          ],
          LastEvaluatedKey: { pk: "DOC#doc-2" },
        })
        .resolvesOnce({
          Items: [
            row("doc-3", "a/x/", "2026-03-02T00:00:00.000Z"),
            row("doc-4", "a/", "2026-03-01T00:00:00.000Z"),
          ],
        });

      const response = await listDocuments(
        apiEvent({ queryStringParameters: { folder: "a/", limit: "2" } }),
      );
      const body = JSON.parse(response.body!);

      expect(body.documents.map((doc: Document) => doc.documentId)).toEqual([
        "doc-1",
        "doc-3",
      ]);
      expect(
        JSON.parse(Buffer.from(body.cursor, "base64url").toString()),
      ).toEqual({ at: "2026-03-02T00:00:00.000Z", id: "doc-3" });
      expect(dynamoMock.commandCalls(QueryCommand)[0].args[0].input.Limit).toBe(
        undefined,
      );
    });

    it("ends with no cursor on a short page", async () => {
      dynamoMock.on(QueryCommand).resolves({
        Items: [row("doc-1", "", "2026-03-01T00:00:00.000Z")],
      });

      const response = await listDocuments(
        apiEvent({ queryStringParameters: { limit: "100" } }),
      );

      expect(JSON.parse(response.body!).cursor).toBe(null);
    });

    it.each([
      [{ limit: "0" }],
      [{ limit: "1001" }],
      [{ limit: "2.5" }],
      [{ limit: "10", cursor: "not-a-cursor" }],
      [
        {
          limit: "10",
          cursor: Buffer.from(
            JSON.stringify({ at: "2026", id: "../x" }),
          ).toString("base64url"),
        },
      ],
      [{ since: "yesterday" }],
    ])("refuses %o", async (query) => {
      const response = await listDocuments(
        apiEvent({ queryStringParameters: query }),
      );

      expect(response.statusCode).toBe(400);
      expect(dynamoMock.commandCalls(QueryCommand)).toHaveLength(0);
    });

    it("keeps documents created at or after since and adds the folder counts from the same read", async () => {
      dynamoMock.on(QueryCommand, { IndexName: "GSI2" }).resolves({
        Items: [
          row("doc-1", "a/", "2026-03-02T00:00:00.000Z"),
          row("doc-2", "", "2026-02-01T00:00:00.000Z"),
        ],
      });
      dynamoMock
        .on(QueryCommand, {
          KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
        })
        .resolves({ Items: [] });

      const response = await listDocuments(
        apiEvent({
          queryStringParameters: { since: "2026-03-01T00:00:00.000Z" },
        }),
      );
      const body = JSON.parse(response.body!);

      expect(body.documents.map((doc: Document) => doc.documentId)).toEqual([
        "doc-1",
      ]);
      expect(body.summaries).toEqual([
        { path: "", count: 2, failed: 0, files: 1, indexed: 2 },
        { path: "a/", count: 1, failed: 0, files: 1, indexed: 1 },
      ]);
      expect(
        dynamoMock.commandCalls(QueryCommand, { IndexName: "GSI2" }),
      ).toHaveLength(1);
    });

    it("drops a page's documents a folder key's table rows place outside its folder", async () => {
      dynamoMock.on(QueryCommand).resolves({
        Items: [
          row("doc-1", "team/", "2026-03-02T00:00:00.000Z"),
          row("doc-2", "team/", "2026-03-01T00:00:00.000Z"),
        ],
      });
      dynamoMock.on(BatchGetCommand).resolves({
        Responses: {
          meta: [
            { ...row("doc-1", "team/", "2026-03-02T00:00:00.000Z") },
            { ...row("doc-2", "private/", "2026-03-01T00:00:00.000Z") },
          ],
        },
      });

      const response = await listDocuments(
        folderKeyEvent("team/", { folder: "team/", limit: "2" }),
      );

      expect(
        JSON.parse(response.body!).documents.map(
          (doc: Document) => doc.documentId,
        ),
      ).toEqual(["doc-1"]);
    });
  });

  describe("GET /folders", () => {
    it("counts each folder's documents, files and statuses, with empty folders", async () => {
      dynamoMock.on(QueryCommand, { IndexName: "GSI2" }).resolves({
        Items: [
          { ...row("doc-1", "a/b/", "2026-03-04T00:00:00.000Z") },
          {
            ...row("doc-2", "a/", "2026-03-03T00:00:00.000Z"),
            status: "FAILED",
          },
          {
            ...row("doc-3", "a/", "2026-03-02T00:00:00.000Z"),
            movingTo: "c/",
          },
          {
            ...row("doc-4", "a/", "2026-03-01T00:00:00.000Z"),
            status: "DELETING",
          },
          row("doc-5", "", "2026-02-01T00:00:00.000Z"),
        ],
      });
      dynamoMock
        .on(QueryCommand, {
          KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
        })
        .resolves({ Items: [{ sk: "FOLDER#empty/inner/" }] });

      const response = await listDocuments(
        apiEvent({ routeKey: "GET /folders" }),
      );

      expect(JSON.parse(response.body!).folders).toEqual([
        { path: "", count: 4, failed: 1, files: 1, indexed: 3 },
        { path: "a/", count: 2, failed: 1, files: 1, indexed: 1 },
        { path: "a/b/", count: 1, failed: 0, files: 1, indexed: 1 },
        { path: "c/", count: 1, failed: 0, files: 1, indexed: 1 },
        { path: "empty/", count: 0, failed: 0, files: 0, indexed: 0 },
        { path: "empty/inner/", count: 0, failed: 0, files: 0, indexed: 0 },
      ]);
    });

    it("leaves a document moving out of the asked folder out of its counts", async () => {
      dynamoMock.on(QueryCommand, { IndexName: "GSI2" }).resolves({
        Items: [
          row("doc-1", "a/", "2026-03-02T00:00:00.000Z"),
          { ...row("doc-2", "a/", "2026-03-01T00:00:00.000Z"), movingTo: "b/" },
        ],
      });
      dynamoMock
        .on(QueryCommand, {
          KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
        })
        .resolves({ Items: [] });

      const response = await listDocuments(
        apiEvent({
          routeKey: "GET /folders",
          queryStringParameters: { folder: "a/" },
        }),
      );

      expect(JSON.parse(response.body!).folders).toEqual([
        { path: "a/", count: 1, failed: 0, files: 1, indexed: 1 },
      ]);
    });

    it("summarizes only inside a folder key's folder", async () => {
      dynamoMock.on(QueryCommand, { IndexName: "GSI2" }).resolves({
        Items: [
          row("doc-1", "team/", "2026-03-02T00:00:00.000Z"),
          row("doc-2", "private/", "2026-03-01T00:00:00.000Z"),
        ],
      });
      dynamoMock
        .on(QueryCommand, {
          KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
        })
        .resolves({ Items: [] });
      dynamoMock.on(BatchGetCommand).resolves({
        Responses: {
          meta: [row("doc-1", "team/", "2026-03-02T00:00:00.000Z")],
        },
      });

      const inside = await listDocuments(
        folderKeyEvent("team/", { folder: "team/" }, "GET /folders"),
      );
      const outside = await listDocuments(
        folderKeyEvent("team/", {}, "GET /folders"),
      );

      expect(JSON.parse(inside.body!).folders).toEqual([
        { path: "team/", count: 1, failed: 0, files: 1, indexed: 1 },
      ]);
      expect(outside.statusCode).toBe(403);
    });
  });

  describe("GET /documents/{id}", () => {
    it("does not expose chunks owned by another user", async () => {
      dynamoMock.on(GetCommand).resolves({
        Item: { pk: "DOC#doc-1", sk: "META", userId: "another-user" },
      });

      const response = await getDocument(
        apiEvent({ pathParameters: { id: "doc-1" } }),
      );

      expect(response.statusCode).toBe(404);
      expect(dynamoMock.commandCalls(QueryCommand)).toHaveLength(0);
    });

    it("returns API-visible chunk metadata for the owner", async () => {
      dynamoMock.on(GetCommand).resolves({
        Item: {
          pk: "DOC#doc-1",
          sk: "META",
          userId: "owner",
          title: "Document",
          status: "EMBEDDED",
          sourceKey: "raw/doc-1/page.html",
          mimeType: "text/html",
        },
      });
      dynamoMock.on(QueryCommand).resolves({
        Count: 1,
        Items: [
          {
            pk: "DOC#doc-1",
            sk: "CHUNK#chunk-1",
            pageStart: 1,
            pageEnd: 2,
            tokenCount: 100,
            status: "EMBEDDED",
            internalValue: "hidden",
          },
        ],
      });

      const response = await getDocument(
        apiEvent({
          pathParameters: { id: "doc-1" },
          queryStringParameters: { file: "1" },
        }),
      );
      const body = JSON.parse(response.body!);

      expect(response.statusCode).toBe(200);
      expect(body.chunkCount).toBe(1);
      expect(body.chunks).toEqual([
        {
          chunkId: "chunk-1",
          pageStart: 1,
          pageEnd: 2,
          tokenCount: 100,
          status: "EMBEDDED",
        },
      ]);
      const fileUrl = new URL(body.fileUrl);
      expect(fileUrl.hostname).toBe(
        "storage-bucket.s3.us-east-1.amazonaws.com",
      );
      expect(fileUrl.pathname).toBe("/raw/doc-1/page.html");
      expect(fileUrl.searchParams.get("X-Amz-Expires")).toBe("600");
      // Signed at the window's start, so a reopen within it reuses the cached file.
      expect(fileUrl.searchParams.get("X-Amz-Date")).toMatch(/T\d\d\d[05]00Z$/);
      // Stored HTML must never run as a page on the storage origin.
      expect(fileUrl.searchParams.get("response-content-type")).toBe(
        "text/plain; charset=utf-8",
      );
      expect(body.textUrl).toBeNull();
    });

    it("downloads a Word file and previews the Markdown it was indexed as", async () => {
      dynamoMock.on(GetCommand).resolves({
        Item: {
          pk: "DOC#doc-1",
          sk: "META",
          userId: "owner",
          status: "EMBEDDED",
          sourceKey: "raw/doc-1/codebook.docx",
          mimeType: DOCX,
        },
      });
      dynamoMock.on(QueryCommand).resolves({ Items: [] });

      const response = await getDocument(
        apiEvent({
          pathParameters: { id: "doc-1" },
          queryStringParameters: { file: "1" },
        }),
      );
      const body = JSON.parse(response.body!);

      const fileUrl = new URL(body.fileUrl);
      expect(fileUrl.pathname).toBe("/raw/doc-1/codebook.docx");
      expect(fileUrl.searchParams.get("response-content-disposition")).toBe(
        "attachment",
      );
      expect(fileUrl.searchParams.get("response-content-type")).toBe(DOCX);
      const textUrl = new URL(body.textUrl);
      expect(textUrl.pathname).toBe("/parsed/doc-1/v1/document.md");
      expect(textUrl.searchParams.get("response-content-type")).toBe(
        "text/plain; charset=utf-8",
      );
    });

    it.each([
      ["while it is parsing", "PARSING", undefined, false],
      ["when parsing failed", "FAILED", "PARSING", false],
      ["when only embedding failed", "FAILED", "EMBEDDING", true],
    ])(
      "links a Word file's Markdown only once it is parsed: %s",
      async (_, status, failedStep, linked) => {
        dynamoMock.on(GetCommand).resolves({
          Item: {
            pk: "DOC#doc-1",
            sk: "META",
            userId: "owner",
            status: status,
            failedStep: failedStep,
            sourceKey: "raw/doc-1/codebook.docx",
            mimeType: DOCX,
          },
        });
        dynamoMock.on(QueryCommand).resolves({ Items: [] });

        const response = await getDocument(
          apiEvent({
            pathParameters: { id: "doc-1" },
            queryStringParameters: { file: "1" },
          }),
        );
        const body = JSON.parse(response.body!);

        expect(body.fileUrl).toEqual(expect.any(String));
        expect(body.textUrl).toEqual(linked ? expect.any(String) : null);
      },
    );

    it.each([
      ["a request that did not ask for it", "EMBEDDED", undefined],
      ["a document being deleted", "DELETING", { file: "1" }],
      ["a document whose file has not landed", "UPLOADED", { file: "1" }],
    ])("gives no file link to %s", async (_, status, query) => {
      dynamoMock.on(GetCommand).resolves({
        Item: {
          pk: "DOC#doc-1",
          sk: "META",
          userId: "owner",
          status: status,
          sourceKey: "raw/doc-1/notes.pdf",
          mimeType: "application/pdf",
        },
      });
      dynamoMock.on(QueryCommand).resolves({ Items: [] });

      const response = await getDocument(
        apiEvent({
          pathParameters: { id: "doc-1" },
          queryStringParameters: query,
        }),
      );

      expect(JSON.parse(response.body!).fileUrl).toBeNull();
    });

    it("follows chunk query pages past the first 1 MB", async () => {
      dynamoMock.on(GetCommand).resolves({
        Item: { pk: "DOC#doc-1", sk: "META", userId: "owner" },
      });
      dynamoMock
        .on(QueryCommand)
        .resolvesOnce({
          Items: [{ pk: "DOC#doc-1", sk: "CHUNK#chunk-1" }],
          LastEvaluatedKey: { pk: "DOC#doc-1", sk: "CHUNK#chunk-1" },
        })
        .resolvesOnce({ Items: [{ pk: "DOC#doc-1", sk: "CHUNK#chunk-2" }] });

      const response = await getDocument(
        apiEvent({ pathParameters: { id: "doc-1" } }),
      );
      const body = JSON.parse(response.body!);

      expect(body.chunkCount).toBe(2);
      expect(
        body.chunks.map((chunk: { chunkId: string }) => chunk.chunkId),
      ).toEqual(["chunk-1", "chunk-2"]);
      expect(
        dynamoMock.commandCalls(QueryCommand)[1].args[0].input
          .ExclusiveStartKey,
      ).toEqual({ pk: "DOC#doc-1", sk: "CHUNK#chunk-1" });
    });
  });
});

/** An index row for the owner's embedded document in a folder, uploaded at a time. */
function row(id: string, folder: string, at: string): Record<string, unknown> {
  return {
    pk: `DOC#${id}`,
    sk: "META",
    userId: "owner",
    folder: folder,
    status: "EMBEDDED",
    createdAt: at,
    gsi2sk: at,
  };
}

/** A request made with an agent key limited to a folder. */
function folderKeyEvent(
  scope: string,
  query: Record<string, string>,
  routeKey = "GET /documents",
): ReturnType<typeof apiEvent> {
  const event = apiEvent({ queryStringParameters: query, routeKey: routeKey });

  return {
    ...event,
    requestContext: {
      ...event.requestContext,
      authorizer: { lambda: { userId: "owner", folder: scope } },
    },
  };
}
