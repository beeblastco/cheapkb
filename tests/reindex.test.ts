import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import { SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import {
  DynamoDBDocumentClient,
  GetCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { apiEvent } from "./helpers/events";
import { limits, rustHandler, stubLimits } from "./helpers/rust";

const handler = rustHandler("admin-reindex");

const sqsMock = mockClient(SQSClient);
const dynamoMock = mockClient(DynamoDBDocumentClient);

describe("reindex migration", () => {
  beforeEach(() => {
    sqsMock.reset();
    dynamoMock.reset();
    stubLimits("checkRateLimit", "checkUsageLimit");
  });

  it("re-chunks an embedded document from its parsed file", async () => {
    dynamoMock.on(GetCommand).callsFake((input) => {
      if (input.Key?.pk?.startsWith("RATE#")) return {};
      return {
        Item: {
          documentId: "doc-1",
          userId: "owner",
          status: "EMBEDDED",
          updatedAt: new Date().toISOString(),
        },
      };
    });
    dynamoMock.on(UpdateCommand).resolves({});
    sqsMock.on(SendMessageCommand).resolves({});

    const response = await handler(
      apiEvent({ pathParameters: { id: "doc-1" } }),
    );

    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body!).restartFrom).toBe("CHUNKING");
    // The chunk stage overwrites the chunk rows, so only META is written here.
    const [claim] = dynamoMock.commandCalls(UpdateCommand);
    expect(dynamoMock.commandCalls(UpdateCommand)).toHaveLength(1);
    // Embed messages from before this reset must not count toward the new embeddedCount.
    expect(claim.args[0].input.UpdateExpression).toContain(
      "embeddedCount = :zero",
    );
    expect(claim.args[0].input.UpdateExpression).toContain("reindexedAt = :t");
    const message = JSON.parse(
      String(
        sqsMock.commandCalls(SendMessageCommand)[0].args[0].input.MessageBody,
      ),
    );
    expect(message).toEqual({
      stage: "chunk",
      documentId: "doc-1",
      parsedKey: "parsed/doc-1/v1/pages.json",
      reindexedAt: claim.args[0].input.ExpressionAttributeValues?.[":t"],
    });
  });

  it("marks the document FAILED when the reindex cannot be queued", async () => {
    dynamoMock.on(GetCommand).callsFake((input) => {
      if (input.Key?.pk?.startsWith("RATE#")) return {};
      return {
        Item: {
          documentId: "doc-1",
          userId: "owner",
          status: "EMBEDDED",
          updatedAt: new Date().toISOString(),
        },
      };
    });
    dynamoMock.on(UpdateCommand).resolves({});
    sqsMock.on(SendMessageCommand).rejects(new Error("queue down"));

    const response = await handler(
      apiEvent({ pathParameters: { id: "doc-1" } }),
    );

    expect(response.statusCode).toBe(500);
    const rollback = dynamoMock.commandCalls(UpdateCommand).at(-1)!.args[0]
      .input;
    expect(rollback.ExpressionAttributeValues).toEqual(
      expect.objectContaining({ ":failed": "FAILED", ":step": "CHUNKING" }),
    );
  });

  it("refuses a document whose replacement can still land", async () => {
    dynamoMock.on(GetCommand).callsFake((input) => {
      if (input.Key?.pk?.startsWith("RATE#")) return {};
      return {
        Item: {
          documentId: "doc-1",
          userId: "owner",
          status: "EMBEDDED",
          replacementExpiresAt: new Date(
            Date.now() - 10 * 60 * 1000,
          ).toISOString(),
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      };
    });

    const response = await handler(
      apiEvent({ pathParameters: { id: "doc-1" } }),
    );

    expect(response.statusCode).toBe(409);
    expect(dynamoMock.commandCalls(UpdateCommand)).toHaveLength(0);
  });

  it("refuses to claim a document with a pending replacement upload", async () => {
    dynamoMock.on(GetCommand).callsFake((input) => {
      if (input.Key?.pk?.startsWith("RATE#")) return {};
      return {
        Item: {
          documentId: "doc-1",
          userId: "owner",
          status: "FAILED",
          failedStep: "PARSING",
          sourceKey: "raw/doc-1/file.pdf",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      };
    });
    dynamoMock.on(UpdateCommand).resolves({});
    sqsMock.on(SendMessageCommand).resolves({});

    await handler(apiEvent({ pathParameters: { id: "doc-1" } }));

    const claim = dynamoMock.commandCalls(UpdateCommand)[0].args[0].input;
    // A second concurrent reindex reads the same row, so this makes it lose.
    expect(claim.ConditionExpression).toContain(
      "#s = :current AND updatedAt = :updatedAt AND ",
    );
    expect(claim.ExpressionAttributeValues).toMatchObject({
      ":current": "FAILED",
      ":updatedAt": "2026-01-01T00:00:00.000Z",
    });
    // Landing the replacement deletes the chunks this reindex would process.
    expect(claim.ConditionExpression).toContain(
      "attribute_not_exists(replacementExpiresAt) OR replacementExpiresAt < :replacementCutoff",
    );
    // The cutoff includes the adapter's 15-minute grace for a late POST.
    const cutoff = Date.parse(
      String(claim.ExpressionAttributeValues?.[":replacementCutoff"]),
    );
    expect(Date.now() - cutoff).toBeGreaterThanOrEqual(15 * 60 * 1000 - 1000);
    expect(Date.now() - cutoff).toBeLessThan(15 * 60 * 1000 + 60_000);
  });

  it("restarts failed image chunking from the image manifest", async () => {
    dynamoMock.on(GetCommand).resolves({
      Item: {
        documentId: "doc-1",
        userId: "owner",
        status: "FAILED",
        failedStep: "CHUNKING",
        mimeType: "image/png",
        updatedAt: new Date().toISOString(),
      },
    });
    dynamoMock.on(UpdateCommand).resolves({});
    sqsMock.on(SendMessageCommand).resolves({});

    const response = await handler(
      apiEvent({ pathParameters: { id: "doc-1" } }),
    );

    expect(response.statusCode).toBe(200);
    const message = JSON.parse(
      String(
        sqsMock.commandCalls(SendMessageCommand)[0].args[0].input.MessageBody,
      ),
    );
    expect(message).toEqual(
      expect.objectContaining({
        stage: "chunk",
        parsedKey: "parsed/doc-1/v1/image.json",
      }),
    );
  });

  it("refuses a document that is still processing", async () => {
    dynamoMock.on(GetCommand).resolves({
      Item: {
        documentId: "doc-1",
        userId: "owner",
        status: "EMBEDDING",
        updatedAt: new Date().toISOString(),
      },
    });

    const response = await handler(
      apiEvent({ pathParameters: { id: "doc-1" } }),
    );

    expect(response.statusCode).toBe(409);
    expect(dynamoMock.commandCalls(UpdateCommand)).toHaveLength(0);
    expect(sqsMock.calls()).toHaveLength(0);
  });

  it("restarts a document stuck in processing for over an hour", async () => {
    dynamoMock.on(GetCommand).resolves({
      Item: {
        documentId: "doc-1",
        userId: "owner",
        status: "PARSING",
        sourceKey: "raw/doc-1/file.pdf",
        updatedAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
      },
    });
    dynamoMock.on(UpdateCommand).resolves({});
    sqsMock.on(SendMessageCommand).resolves({});

    const response = await handler(
      apiEvent({ pathParameters: { id: "doc-1" } }),
    );

    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body!).restartFrom).toBe("PARSING");
    expect(dynamoMock.commandCalls(UpdateCommand)).toHaveLength(1);
    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(1);
  });

  it("starts both limit checks before either answers", async () => {
    dynamoMock.on(GetCommand).resolves({});
    limits.checkRateLimit.mockClear();
    limits.checkUsageLimit.mockClear();
    const rate = Promise.withResolvers<unknown>();
    const usage = Promise.withResolvers<unknown>();
    limits.checkRateLimit.mockReturnValueOnce(rate.promise);
    limits.checkUsageLimit.mockReturnValueOnce(usage.promise);

    const pending = handler(apiEvent({ pathParameters: { id: "doc-1" } }));

    await vi.waitFor(() => {
      expect(limits.checkRateLimit).toHaveBeenCalledTimes(1);
      expect(limits.checkUsageLimit).toHaveBeenCalledTimes(1);
    });
    rate.resolve({ allowed: true, remaining: 9 });
    usage.resolve({ allowed: true });
    expect((await pending).statusCode).toBe(404);
  });

  it("refuses when the rate limit or usage allowance is used up", async () => {
    limits.checkRateLimit.mockResolvedValueOnce({
      allowed: false,
      remaining: 0,
    });
    limits.checkUsageLimit.mockResolvedValueOnce({ allowed: false });
    const rateLimited = await handler(
      apiEvent({ pathParameters: { id: "doc-1" } }),
    );
    limits.checkUsageLimit.mockResolvedValueOnce({ allowed: false });
    const overAllowance = await handler(
      apiEvent({ pathParameters: { id: "doc-1" } }),
    );

    expect(rateLimited.statusCode).toBe(429);
    // Both limits refuse the first call, and the rate limit answers.
    expect(JSON.parse(rateLimited.body!).error).toBe(
      "Rate limit exceeded. Try again later.",
    );
    expect(rateLimited.headers?.["X-RateLimit-Remaining"]).toBe("0");
    expect(overAllowance.statusCode).toBe(429);
    expect(JSON.parse(overAllowance.body!).error).toBe(
      "Monthly usage allowance reached. Upgrade to continue.",
    );
    expect(dynamoMock.calls()).toHaveLength(0);
    expect(sqsMock.calls()).toHaveLength(0);
  });

  it("lets only one of two concurrent reindexes start", async () => {
    const stored = {
      documentId: "doc-1",
      userId: "owner",
      status: "FAILED",
      failedStep: "PARSING",
      sourceKey: "raw/doc-1/file.pdf",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const snapshot = { ...stored };
    dynamoMock.on(GetCommand).resolves({ Item: snapshot });
    dynamoMock.on(UpdateCommand).callsFake((input) => {
      const values = input.ExpressionAttributeValues;
      // Only what the condition names is checked, as DynamoDB does.
      const condition = input.ConditionExpression ?? "";
      if (
        (condition.includes("#s = :current") &&
          stored.status !== values[":current"]) ||
        (condition.includes("updatedAt = :updatedAt") &&
          stored.updatedAt !== values[":updatedAt"])
      ) {
        throw new ConditionalCheckFailedException({
          $metadata: {},
          message: "The conditional request failed",
        });
      }
      stored.status = values[":s"];
      stored.updatedAt = values[":t"];
      return {};
    });
    sqsMock.on(SendMessageCommand).resolves({});

    const responses = await Promise.all([
      handler(apiEvent({ pathParameters: { id: "doc-1" } })),
      handler(apiEvent({ pathParameters: { id: "doc-1" } })),
    ]);

    expect(responses.map((response) => response.statusCode).sort()).toEqual([
      200, 409,
    ]);
    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(1);
  });
});
