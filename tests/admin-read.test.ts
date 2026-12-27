import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import {
  BatchGetCommand,
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  type QueryCommandInput,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Real signing needs a bucket, a region and any credentials; nothing is sent.
vi.hoisted(() => {
  process.env.STORAGE_BUCKET_NAME = "storage-bucket";
  process.env.TABLE_NAME = "meta";
  process.env.AWS_REGION = "us-east-1";
  process.env.AWS_ACCESS_KEY_ID = "test-key";
  process.env.AWS_SECRET_ACCESS_KEY = "test-secret";
});

import type { Document } from "../web/src/lib/types";
import { apiEvent } from "./helpers/events";
import { rustHandler } from "./helpers/rust";

const getDocument = rustHandler("admin-get");
const listDocuments = rustHandler("admin-list");

const dynamoMock = mockClient(DynamoDBDocumentClient);
const s3Mock = mockClient(S3Client);
const DOCX =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

describe("document read APIs", () => {
  beforeEach(() => {
    dynamoMock.reset();
    s3Mock.reset();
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

  describe("GET /documents fields", () => {
    const now = new Date("2026-03-10T12:00:00.000Z");

    beforeEach(() => {
      vi.useFakeTimers({ now: now, toFake: ["Date"] });
      // Like DynamoDB, returns only the fields the query's projection names.
      dynamoMock.on(QueryCommand, { IndexName: "GSI2" }).callsFake((input) => ({
        Items: [
          {
            pk: "DOC#doc-1",
            sk: "META",
            gsi2pk: "USER#owner",
            gsi2sk: "2026-03-02T00:00:00.000Z",
            userId: "owner",
            folder: "a/",
            movingTo: "b/",
            filename: "paper.pdf",
            title: "Paper",
            status: "FAILED",
            lastError: "Parse failed",
            retryCount: 2,
            failedStep: "PARSING",
            mimeType: "application/pdf",
            tags: ["survey"],
            authors: ["Ada Lovelace"],
            year: 2024,
            createdAt: "2026-03-01T00:00:00.000Z",
            updatedAt: "2026-03-03T00:00:00.000Z",
            // Only this field makes the settled document count as in flight.
            replacementExpiresAt: "2026-03-10T12:05:00.000Z",
            countedBytes: 2048,
            chunkCount: 12,
            sourceKey: "raw/doc-1/paper.pdf",
            contentSha256: "abc123",
          },
        ].map((item) => project(item, input)),
      }));
      dynamoMock
        .on(QueryCommand, {
          KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
        })
        .resolves({ Items: [] });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    const document = {
      documentId: "doc-1",
      filename: "paper.pdf",
      folder: "a/",
      movingTo: "b/",
      title: "Paper",
      status: "FAILED",
      userId: "owner",
      lastError: "Parse failed",
      retryCount: 2,
      failedStep: "PARSING",
      mimeType: "application/pdf",
      tags: ["survey"],
      authors: ["Ada Lovelace"],
      year: 2024,
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-03T00:00:00.000Z",
      inFlight: true,
      sizeBytes: 2048,
      chunkCount: 12,
    };

    it("reads every field a refresh returns, filters and counts by", async () => {
      // Between createdAt and gsi2sk, so only the index's own time keeps the document.
      const response = await listDocuments(
        apiEvent({
          queryStringParameters: { since: "2026-03-01T12:00:00.000Z" },
        }),
      );

      expect(JSON.parse(response.body!)).toEqual({
        count: 1,
        documents: [document],
        folders: [],
        summaries: [
          { path: "", count: 1, failed: 1, files: 0, indexed: 0 },
          { path: "b/", count: 1, failed: 1, files: 1, indexed: 0 },
        ],
      });
    });

    it("reads every field a page and its cursor return", async () => {
      const response = await listDocuments(
        apiEvent({ queryStringParameters: { folder: "a/", limit: "1" } }),
      );
      const body = JSON.parse(response.body!);

      expect(body.documents).toEqual([document]);
      expect(
        JSON.parse(Buffer.from(body.cursor, "base64url").toString()),
      ).toEqual({ at: "2026-03-02T00:00:00.000Z", id: "doc-1" });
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

    it.each([
      ["a name in any case", { name: "REPORT 7" }, ["doc-1", "doc-4"]],
      ["a tag", { tag: "work" }, ["doc-3", "doc-4"]],
      ["an accent typed as one character", { name: "caf\u00e9" }, ["doc-2"]],
      ["both", { name: "report 7", tag: "work" }, ["doc-4"]],
      ["only part of a tag", { tag: "wor" }, []],
    ])("finds documents by %s, past other pages", async (_name, query, ids) => {
      const at = "2026-03-01T00:00:00.000Z";
      dynamoMock
        .on(QueryCommand)
        .resolves({ Items: [{ sk: "FOLDER#empty/" }] });
      dynamoMock
        .on(QueryCommand, { IndexName: "GSI2" })
        .callsFake(({ ExclusiveStartKey }) =>
          ExclusiveStartKey
            ? {
                Items: [
                  { ...row("doc-3", "", at), tags: ["work"] },
                  {
                    ...row("doc-4", "", at),
                    title: "Report 7",
                    tags: ["work"],
                  },
                ],
              }
            : {
                Items: [
                  { ...row("doc-1", "", at), filename: "report 7.pdf" },
                  { ...row("doc-2", "", at), filename: "Cafe\u0301.pdf" },
                ],
                LastEvaluatedKey: { pk: "DOC#doc-2" },
              },
        );

      const all = await listDocuments(
        apiEvent({ queryStringParameters: query }),
      );
      const paged = await listDocuments(
        apiEvent({ queryStringParameters: { ...query, limit: "10" } }),
      );

      for (const response of [all, paged]) {
        expect(
          JSON.parse(response.body!).documents.map(
            (doc: Document) => doc.documentId,
          ),
        ).toEqual(ids);
      }
      expect(JSON.parse(all.body!).folders).toEqual([]);
    });

    it("finds by name only what a folder key may see", async () => {
      const at = "2026-03-01T00:00:00.000Z";
      const named = (id: string, folder: string): Record<string, unknown> => ({
        ...row(id, folder, at),
        filename: "report.pdf",
      });
      dynamoMock.on(QueryCommand).resolves({ Items: [] });
      dynamoMock.on(QueryCommand, { IndexName: "GSI2" }).resolves({
        Items: [
          named("doc-1", "team/"),
          named("doc-2", "team/"),
          named("doc-3", "private/"),
        ],
      });
      dynamoMock.on(BatchGetCommand).resolves({
        Responses: {
          meta: [named("doc-1", "team/"), named("doc-2", "private/")],
        },
      });

      const response = await listDocuments(
        folderKeyEvent("team/", { folder: "team/", name: "report" }),
      );

      expect(
        JSON.parse(response.body!).documents.map(
          (doc: Document) => doc.documentId,
        ),
      ).toEqual(["doc-1"]);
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
      [{ since: "2026-03-01", name: "report" }],
    ])("refuses %o", async (query) => {
      const response = await listDocuments(
        apiEvent({ queryStringParameters: query }),
      );

      expect(response.statusCode).toBe(400);
      expect(dynamoMock.commandCalls(QueryCommand)).toHaveLength(0);
    });

    it.each([
      "2026-03-01T02:00:00+02:00",
      "2026-03-01T00:00:00Z",
      "2026-03-01",
    ])("reads since %s as an instant", async (since) => {
      dynamoMock.on(QueryCommand).resolves({ Items: [] });
      dynamoMock.on(QueryCommand, { IndexName: "GSI2" }).resolves({
        Items: [
          row("doc-1", "", "2026-03-01T00:00:00.500Z"),
          row("doc-2", "", "2026-02-28T23:59:59.999Z"),
        ],
      });

      const response = await listDocuments(
        apiEvent({ queryStringParameters: { since: since } }),
      );

      expect(
        JSON.parse(response.body!).documents.map(
          (doc: Document) => doc.documentId,
        ),
      ).toEqual(["doc-1"]);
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

    // The index still lists doc-2 and doc-3 in team/, but their rows have moved out.
    it.each([
      ["fills the page past them", "2", ["doc-1", "doc-4"], "doc-4"],
      ["points the cursor at the last one shown", "1", ["doc-1"], "doc-1"],
      ["ends without a cursor on a short page", "3", ["doc-1", "doc-4"], null],
    ])(
      "drops documents that moved out of a folder key's folder and %s",
      async (_name, limit, shown, cursorId) => {
        const at = "2026-03-01T00:00:00.000Z";
        dynamoMock.on(QueryCommand).resolves({
          Items: ["doc-1", "doc-2", "doc-3", "doc-4"].map((id) =>
            row(id, "team/", at),
          ),
        });
        dynamoMock.on(BatchGetCommand).resolves({
          Responses: {
            meta: [
              row("doc-1", "team/", at),
              row("doc-2", "private/", at),
              row("doc-3", "private/", at),
              row("doc-4", "team/", at),
            ],
          },
        });

        const response = await listDocuments(
          folderKeyEvent("team/", { folder: "team/", limit: limit }),
        );
        const { cursor, documents } = JSON.parse(response.body!);

        expect(documents.map((doc: Document) => doc.documentId)).toEqual(shown);
        expect(
          cursor && JSON.parse(Buffer.from(cursor, "base64url").toString()),
        ).toEqual(cursorId && { at: at, id: cursorId });
      },
    );

    it("reads on past an index page whose documents all moved out of a folder key's folder", async () => {
      const moved = Array.from({ length: 30 }, (_, at) => `moved-${at}`);
      const at = "2026-03-01T00:00:00.000Z";
      dynamoMock
        .on(QueryCommand)
        .resolvesOnce({
          Items: moved.map((id) => row(id, "team/", at)),
          LastEvaluatedKey: { pk: "DOC#moved-29" },
        })
        .resolves({ Items: [row("doc-1", "team/", at)] });
      dynamoMock.on(BatchGetCommand).resolves({
        Responses: {
          meta: [
            ...moved.map((id) => row(id, "private/", at)),
            row("doc-1", "team/", at),
          ],
        },
      });

      const response = await listDocuments(
        folderKeyEvent("team/", { folder: "team/", limit: "1" }),
      );
      const { cursor, documents } = JSON.parse(response.body!);

      expect(documents.map((doc: Document) => doc.documentId)).toEqual([
        "doc-1",
      ]);
      expect(JSON.parse(Buffer.from(cursor, "base64url").toString())).toEqual({
        at: at,
        id: "doc-1",
      });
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

  describe("gzip", () => {
    it.each(["GET /documents", "GET /folders"])(
      "compresses a large %s response for a client that takes gzip",
      async (routeKey) => {
        mockFolders(100);

        const plain = await listDocuments(apiEvent({ routeKey: routeKey }));
        const zipped = await listDocuments(
          apiEvent({
            routeKey: routeKey,
            headers: { "accept-encoding": "gzip, deflate, br" },
          }),
        );

        expect(zipped).toMatchObject({
          statusCode: 200,
          isBase64Encoded: true,
          headers: {
            "Content-Type": "application/json",
            "Content-Encoding": "gzip",
            Vary: "Accept-Encoding",
          },
        });
        expect(gunzipSync(Buffer.from(zipped.body!, "base64")).toString()).toBe(
          plain.body,
        );
      },
    );

    it.each([
      ["no accept-encoding", {}, 100],
      ["only br", { "accept-encoding": "br" }, 100],
      ["gzip;q=0", { "accept-encoding": "br, gzip;q=0" }, 100],
      ["gzip; q=0.0", { "accept-encoding": "gzip; q=0.0" }, 100],
      ["a small body", { "accept-encoding": "gzip" }, 1],
    ])("answers plain JSON for %s", async (_, headers, count) => {
      mockFolders(count);

      const response = await listDocuments(
        apiEvent({ routeKey: "GET /documents", headers: headers }),
      );

      expect(response.isBase64Encoded).toBeUndefined();
      expect(response.headers).toEqual({ "Content-Type": "application/json" });
      expect(JSON.parse(response.body!).count).toBe(count);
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

    const TEXT_PAGES = [
      { pageNumber: 1, text: "# Title\n\nHello [Comment: note] world" },
      { pageNumber: 2, text: "| A | B |\n| --- | --- |\n| 1 | 2 |" },
    ];
    const FORMATTED = TEXT_PAGES.map((page) => page.text).join("\n\n");

    function mockTextDocument(
      status = "EMBEDDED",
      mimeType = "application/pdf",
      pages: Array<{ pageNumber: number; text: string }> = TEXT_PAGES,
      extra: Record<string, unknown> = {},
    ) {
      dynamoMock.on(GetCommand).resolves({
        Item: {
          pk: "DOC#doc-1",
          sk: "META",
          userId: "owner",
          title: "Document",
          status: status,
          sourceKey: "raw/doc-1/document.pdf",
          mimeType: mimeType,
          contentSha256: "abc123",
          updatedAt: "2026-01-01T00:00:00.000Z",
          ...extra,
        },
      });
      s3Mock.on(GetObjectCommand).resolves({
        Body: {
          transformToString: async () => JSON.stringify({ pages: pages }),
        } as never,
      });
    }

    async function getText(query: Record<string, string>) {
      const response = await getDocument(
        apiEvent({
          pathParameters: { id: "doc-1" },
          queryStringParameters: query,
        }),
      );

      return { response: response, body: JSON.parse(response.body!) };
    }

    it("returns the formatted text in slices that page to the end", async () => {
      mockTextDocument();

      const first = await getText({ text: "formatted", limit: "10" });
      const second = await getText({
        text: "formatted",
        offset: String(FORMATTED.length - 3),
      });

      expect(first.response.statusCode).toBe(200);
      expect(first.body).toMatchObject({
        documentId: "doc-1",
        contentSha256: "abc123",
        updatedAt: "2026-01-01T00:00:00.000Z",
        format: "formatted",
        text: FORMATTED.slice(0, 10),
        offsetChars: 0,
        returnedChars: 10,
        totalChars: FORMATTED.length,
        nextOffsetChars: 10,
      });
      expect(s3Mock.commandCalls(GetObjectCommand)[0].args[0].input.Key).toBe(
        "parsed/doc-1/v1/pages.json",
      );
      expect(second.body.text).toBe(FORMATTED.slice(-3));
      expect(second.body.nextOffsetChars).toBeNull();
    });

    it("unwraps nested Word marks and keeps brackets inside them", async () => {
      mockTextDocument("EMBEDDED", DOCX, [
        {
          pageNumber: 1,
          text: "# Head\n\n- item one\n\n[Highlight yellow: a [Comment: see [1] here] b]\n\n| A \\| B | C |\n| --- | --- |\n| 1 | 2 |",
        },
      ]);

      const { body } = await getText({ text: "raw" });

      expect(body.text).toBe(
        "Head\n\nitem one\n\na see [1] here b\n\nA | B\tC\n1\t2",
      );
    });

    it("returns a PDF's extracted text unchanged as raw", async () => {
      mockTextDocument();

      const { body } = await getText({ text: "raw" });

      expect(body.text).toBe(FORMATTED);
    });

    it("never slices between the halves of a surrogate pair", async () => {
      mockTextDocument("EMBEDDED", "application/pdf", [
        { pageNumber: 1, text: "a😀b" },
      ]);

      const first = await getText({ text: "formatted", limit: "2" });
      const second = await getText({ text: "formatted", offset: "2" });

      expect(first.body.text).toBe("a");
      expect(first.body.nextOffsetChars).toBe(1);
      expect(second.body).toMatchObject({
        text: "b",
        offsetChars: 3,
        nextOffsetChars: null,
      });

      // An emoji counts as 2 characters, so a limit of 1 still returns it whole.
      const smallest = await getText({
        text: "formatted",
        offset: "1",
        limit: "1",
      });

      expect(smallest.body).toMatchObject({
        text: "😀",
        offsetChars: 1,
        returnedChars: 2,
        nextOffsetChars: 3,
      });
    });

    it.each([
      ["PARSING", undefined, 409],
      ["QUEUED", undefined, 409],
      ["DELETING", undefined, 409],
      ["FAILED", "PARSING", 409],
      ["FAILED", "EMBEDDING", 200],
    ])(
      "answers status %s with %i for text",
      async (status, failedStep, expected) => {
        mockTextDocument(status, "application/pdf", TEXT_PAGES, {
          failedStep: failedStep,
        });

        const { response } = await getText({ text: "formatted" });

        expect(response.statusCode).toBe(expected);
      },
    );

    it.each([
      ["EMBEDDED", undefined, 200],
      ["FAILED", "EMBEDDING", 200],
      ["FAILED", "PARSING", 409],
    ])(
      "answers for the status %s (%s) an edit is holding, with %i",
      async (previousStatus, failedStep, expected) => {
        mockTextDocument("UPDATING", "application/pdf", TEXT_PAGES, {
          failedStep: failedStep,
          previousStatus: previousStatus,
        });

        const { response } = await getText({ text: "formatted" });

        expect(response.statusCode).toBe(expected);
      },
    );

    it("refuses text when the stored pages hold none", async () => {
      mockTextDocument("EMBEDDED", "application/pdf", []);

      const { response } = await getText({ text: "formatted" });

      expect(response.statusCode).toBe(409);
    });

    it("gives a folder key text inside its folder, and none outside it", async () => {
      mockTextDocument("EMBEDDED", "application/pdf", TEXT_PAGES, {
        folder: "team/",
      });
      const inside = await getDocument({
        ...folderKeyEvent(
          "team/",
          { text: "formatted", limit: "5" },
          "GET /documents/{id}",
        ),
        pathParameters: { id: "doc-1" },
      });
      const outside = await getDocument({
        ...folderKeyEvent(
          "other/",
          { text: "formatted" },
          "GET /documents/{id}",
        ),
        pathParameters: { id: "doc-1" },
      });

      expect(inside.statusCode).toBe(200);
      expect(JSON.parse(inside.body!).text).toBe(FORMATTED.slice(0, 5));
      expect(outside.statusCode).toBe(404);
    });

    it("withholds text when the document moves out of the folder mid-read", async () => {
      const inScope = {
        pk: "DOC#doc-1",
        sk: "META",
        userId: "owner",
        title: "Document",
        status: "EMBEDDED",
        mimeType: "application/pdf",
        folder: "team/",
      };
      dynamoMock
        .on(GetCommand)
        .resolvesOnce({ Item: inScope })
        .resolvesOnce({ Item: { ...inScope, movingTo: "other/" } });
      s3Mock.on(GetObjectCommand).resolves({
        Body: {
          transformToString: async () => JSON.stringify({ pages: TEXT_PAGES }),
        } as never,
      });

      const response = await getDocument({
        ...folderKeyEvent(
          "team/",
          { text: "formatted" },
          "GET /documents/{id}",
        ),
        pathParameters: { id: "doc-1" },
      });
      const body = JSON.parse(response.body!);

      expect(response.statusCode).toBe(409);
      expect(body.error).toBe(
        "Document moved out of the folder while its text was being read",
      );
      expect(body.text).toBeUndefined();
    });

    it("returns a Markdown file's own text exactly as raw", async () => {
      mockTextDocument("EMBEDDED", "text/markdown", [
        { pageNumber: 1, text: "# Title\n\n- item" },
      ]);

      const { body } = await getText({ text: "raw" });

      expect(body.text).toBe("# Title\n\n- item");
    });

    it("returns text instead of file links when both are asked for", async () => {
      mockTextDocument();

      const { response, body } = await getText({
        text: "formatted",
        file: "1",
      });

      expect(response.statusCode).toBe(200);
      expect(body.format).toBe("formatted");
      expect(body.fileUrl).toBeUndefined();
    });

    it("ignores paging values on a request that did not ask for text", async () => {
      mockTextDocument();
      dynamoMock.on(QueryCommand).resolves({ Items: [] });

      const { response, body } = await getText({ offset: "-1" });

      expect(response.statusCode).toBe(200);
      expect(body.chunkCount).toBe(0);
    });

    it.each([
      ["an unknown format", { text: "markdown" }],
      ["a negative offset", { text: "raw", offset: "-1" }],
      ["a zero limit", { text: "raw", limit: "0" }],
      ["a limit over the cap", { text: "raw", limit: "1000001" }],
    ])("refuses text with %s", async (_, query) => {
      mockTextDocument();

      const { response } = await getText(query);

      expect(response.statusCode).toBe(400);
    });

    it("refuses text for an image, which has none", async () => {
      mockTextDocument("EMBEDDED", "image/png");

      const { response, body } = await getText({ text: "formatted" });

      expect(response.statusCode).toBe(409);
      expect(body.error).toBe("Images have no text to retrieve");
      expect(s3Mock.commandCalls(GetObjectCommand)).toHaveLength(0);
    });

    it("refuses text before parsing has stored any", async () => {
      mockTextDocument("UPLOADED");

      const { response, body } = await getText({ text: "raw" });

      expect(response.statusCode).toBe(409);
      expect(body.error).toBe("Document text is not available yet");
    });

    it("refuses text when the stored pages are missing", async () => {
      mockTextDocument();
      s3Mock
        .on(GetObjectCommand)
        .rejects(
          Object.assign(new Error("no such key"), { name: "NoSuchKey" }),
        );

      const { response } = await getText({ text: "formatted" });

      expect(response.statusCode).toBe(409);
    });

    it("does not expose text owned by another user", async () => {
      dynamoMock.on(GetCommand).resolves({
        Item: { pk: "DOC#doc-1", sk: "META", userId: "another-user" },
      });

      const { response } = await getText({ text: "raw" });

      expect(response.statusCode).toBe(404);
      expect(s3Mock.commandCalls(GetObjectCommand)).toHaveLength(0);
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

    it.each([
      ["the stored count", 12, 12],
      ["0 before the document is chunked", undefined, 0],
    ])(
      "reads no chunk rows with chunks=0 and returns %s",
      async (_, stored, expected) => {
        dynamoMock.on(GetCommand).resolves({
          Item: {
            pk: "DOC#doc-1",
            sk: "META",
            userId: "owner",
            status: "EMBEDDED",
            sourceKey: "raw/doc-1/notes.pdf",
            mimeType: "application/pdf",
            chunkCount: stored,
          },
        });
        dynamoMock.on(QueryCommand).resolves({
          Items: [{ pk: "DOC#doc-1", sk: "CHUNK#chunk-1" }],
        });

        const response = await getDocument(
          apiEvent({
            pathParameters: { id: "doc-1" },
            queryStringParameters: { file: "1", chunks: "0" },
          }),
        );
        const body = JSON.parse(response.body!);

        expect(response.statusCode).toBe(200);
        expect(dynamoMock.commandCalls(QueryCommand)).toHaveLength(0);
        expect(body.chunks).toEqual([]);
        expect(body.chunkCount).toBe(expected);
        expect(body.fileUrl).toEqual(expect.any(String));
      },
    );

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

/** Answers the index with this many documents, each in its own folder, and no empty folders. */
function mockFolders(count: number): void {
  dynamoMock.on(QueryCommand).resolves({ Items: [] });
  dynamoMock.on(QueryCommand, { IndexName: "GSI2" }).resolves({
    Items: Array.from({ length: count }, (_, index) =>
      row(`doc-${index}`, `f${index}/`, "2026-03-01T00:00:00.000Z"),
    ),
  });
}

/** The item with only the fields a query's ProjectionExpression names, or all without one. */
function project(
  item: Record<string, unknown>,
  input: QueryCommandInput,
): Record<string, unknown> {
  if (!input.ProjectionExpression) return item;
  const fields = input.ProjectionExpression.split(", ").map(
    (field) => input.ExpressionAttributeNames?.[field] ?? field,
  );

  return Object.fromEntries(
    Object.entries(item).filter(([field]) => fields.includes(field)),
  );
}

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
