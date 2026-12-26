import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, describe, expect, it } from "vitest";
import { callRust } from "./helpers/rust";

const dynamoMock = mockClient(DynamoDBDocumentClient);

describe("rate limit buckets", () => {
  beforeEach(() => {
    dynamoMock.reset();
    dynamoMock.on(GetCommand).resolves({});
    dynamoMock.on(PutCommand).resolves({});
    dynamoMock.on(UpdateCommand).resolves({});
  });

  it("uses an operation-specific key", async () => {
    await callRust("checkRateLimit", "user", "table", "QUERY", 100, 100);

    const [put] = dynamoMock.commandCalls(PutCommand);
    expect(put.args[0].input.Item?.sk).toBe("LIMIT#QUERY");
  });

  it("spends a token only if the row is unchanged since it was read", async () => {
    const lastRefill = new Date().toISOString();
    dynamoMock
      .on(GetCommand)
      .resolves({ Item: { tokens: 1, lastRefill: lastRefill } });

    await callRust("checkRateLimit", "user", "table", "QUERY", 100, 100);

    // A write in the same millisecond keeps lastRefill, so only the tokens tell it apart.
    const [update] = dynamoMock.commandCalls(UpdateCommand);
    expect(update.args[0].input.ConditionExpression).toBe(
      "lastRefill = :oldLr AND tokens = :oldTokens",
    );
    expect(update.args[0].input.ExpressionAttributeValues![":oldTokens"]).toBe(
      1,
    );
  });

  it("never moves lastRefill back when this Lambda's clock trails it", async () => {
    const lastRefill = new Date(Date.now() + 60_000).toISOString();
    dynamoMock
      .on(GetCommand)
      .resolves({ Item: { tokens: 1, lastRefill: lastRefill } });

    await callRust("checkRateLimit", "user", "table", "QUERY", 100, 100);

    const [update] = dynamoMock.commandCalls(UpdateCommand);
    expect(update.args[0].input.ExpressionAttributeValues![":lr"]).toBe(
      lastRefill,
    );
    expect(update.args[0].input.ExpressionAttributeValues![":t"]).toBe(0);
  });

  it("treats a lastRefill far in the future as a bad clock and resets it", async () => {
    const lastRefill = new Date(
      Date.now() + 365 * 24 * 3600 * 1000,
    ).toISOString();
    dynamoMock
      .on(GetCommand)
      .resolves({ Item: { tokens: 1, lastRefill: lastRefill } });

    const result = await callRust(
      "checkRateLimit",
      "user",
      "table",
      "QUERY",
      100,
      100,
    );

    // Refill never goes negative, and the row moves back to the real time.
    expect(result.allowed).toBe(true);
    const [update] = dynamoMock.commandCalls(UpdateCommand);
    expect(
      Date.parse(update.args[0].input.ExpressionAttributeValues![":lr"]),
    ).toBeLessThan(Date.parse(lastRefill));
  });

  it("refills a bucket whose lastRefill is far in the future, so it never stays locked", async () => {
    const lastRefill = new Date(
      Date.now() + 365 * 24 * 3600 * 1000,
    ).toISOString();
    dynamoMock
      .on(GetCommand)
      .resolves({ Item: { tokens: 0, lastRefill: lastRefill } });

    const result = await callRust(
      "checkRateLimit",
      "user",
      "table",
      "QUERY",
      100,
      100,
    );

    expect(result).toEqual({ allowed: true, remaining: 99 });
  });
});
