import {
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, describe, expect, it } from "vitest";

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
        apiEvent({ pathParameters: { id: "doc-1" } }),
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
