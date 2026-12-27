import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { callRust } from "./helpers/rust";

const NOW = Date.parse("2026-01-01T12:00:00.000Z");
const dynamoMock = mockClient(DynamoDBDocumentClient);

describe("rate limit buckets", () => {
  beforeEach(() => {
    vi.useRealTimers();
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

  it.each([
    { name: "a used bucket", row: { tokens: 60, age: 0 }, allowed: 50 },
    { name: "the last tokens", row: { tokens: 5, age: 0 }, allowed: 5 },
    { name: "an empty bucket", row: { tokens: 0, age: 30_000 }, allowed: 0 },
    { name: "one refill", row: { tokens: 0, age: 36_000 }, allowed: 1 },
    { name: "a full refill", row: { tokens: 3, age: 1e9 }, allowed: 50 },
    { name: "a first burst", row: undefined, allowed: 50 },
  ])(
    "gives 50 parallel requests exactly what $name holds",
    async ({ row, allowed }) => {
      vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
      mockRow(
        row && {
          tokens: row.tokens,
          lastRefill: new Date(NOW - row.age).toISOString(),
        },
      );

      const results = await Promise.all(
        Array.from({ length: 50 }, () =>
          callRust("checkRateLimit", "user", "table", "QUERY", 100, 100),
        ),
      );

      const passed = results.filter((result) => result.allowed);
      expect(passed).toHaveLength(allowed);
      expect(new Set(passed.map((result) => result.remaining)).size).toBe(
        allowed,
      );
    },
  );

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
    const [update] = dynamoMock.commandCalls(UpdateCommand);
    // The row moves back to the real time.
    expect(
      Date.parse(update.args[0].input.ExpressionAttributeValues![":lr"]),
    ).toBeLessThan(Date.parse(lastRefill));
  });
});

function conditionFailed(): ConditionalCheckFailedException {
  return new ConditionalCheckFailedException({
    $metadata: {},
    message: "The conditional request failed",
  });
}

/** One DynamoDB row: each write checks its condition and applies in a single step. */
function mockRow(bucket: { lastRefill: string; tokens: number } | undefined) {
  dynamoMock
    .on(GetCommand)
    .callsFake(() => ({ Item: bucket && { ...bucket } }));
  dynamoMock.on(PutCommand).callsFake(({ Item }) => {
    if (bucket) throw conditionFailed();
    bucket = { lastRefill: Item.lastRefill, tokens: Item.tokens };
    return {};
  });
  dynamoMock.on(UpdateCommand).callsFake((input) => {
    const values = input.ExpressionAttributeValues;
    const row = bucket!;
    if (input.UpdateExpression === "SET tokens = tokens - :one") {
      if (row.tokens < values[":one"]) throw conditionFailed();
      row.tokens -= values[":one"];
      return { Attributes: { tokens: row.tokens } };
    }
    if (
      row.lastRefill !== values[":oldLr"] ||
      row.tokens !== values[":oldTokens"]
    ) {
      throw conditionFailed();
    }
    bucket = { lastRefill: values[":lr"], tokens: values[":t"] };
    return {};
  });
}
