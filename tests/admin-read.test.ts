import {
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Real signing needs a bucket, a region and any credentials; nothing is sent.
vi.hoisted(() => {
  process.env.STORAGE_BUCKET_NAME = "storage-bucket";
  process.env.AWS_REGION = "us-east-1";
  process.env.AWS_ACCESS_KEY_ID = "test-key";
  process.env.AWS_SECRET_ACCESS_KEY = "test-secret";
});

import { handler as getDocument } from "../functions/admin/get";
import { handler as listDocuments } from "../functions/admin/list";
import { apiEvent } from "./helpers/events";

const dynamoMock = mockClient(DynamoDBDocumentClient);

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
      const docx =
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
      dynamoMock.on(GetCommand).resolves({
        Item: {
          pk: "DOC#doc-1",
          sk: "META",
          userId: "owner",
          status: "EMBEDDED",
          sourceKey: "raw/doc-1/codebook.docx",
          mimeType: docx,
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
      expect(fileUrl.searchParams.get("response-content-type")).toBe(docx);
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
            mimeType:
              "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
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
        expect(body.textUrl === null).toBe(!linked);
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
