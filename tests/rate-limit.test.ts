import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { callRust } from "./helpers/rust";

const NOW = Date.parse("2026-01-01T12:00:00.000Z");
// One token refills every 36 seconds at 100 an hour.
const TOKEN_MS = 36_000;

const dynamoMock = mockClient(DynamoDBDocumentClient);
let bucket: { lastRefill: string; tokens: number } | undefined;

describe("rate limit buckets", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    dynamoMock.reset();
    bucket = undefined;
    // One DynamoDB row: each write checks its condition and applies in a single step.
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
      if (input.UpdateExpression === "SET tokens = tokens - :one") {
        expect(input.ConditionExpression).toBe("tokens >= :one");
        if (bucket!.tokens < values[":one"]) throw conditionFailed();
        bucket!.tokens -= values[":one"];
      } else {
        expect(input.ConditionExpression).toBe(
          "lastRefill = :oldLr AND tokens = :oldTokens",
        );
        if (
          bucket!.lastRefill !== values[":oldLr"] ||
          bucket!.tokens !== values[":oldTokens"]
        ) {
          throw conditionFailed();
        }
        bucket = { lastRefill: values[":lr"], tokens: values[":t"] };
      }
      return { Attributes: { ...bucket } };
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("uses an operation-specific key", async () => {
    await take();

    const [put] = dynamoMock.commandCalls(PutCommand);
    expect(put.args[0].input.Item?.sk).toBe("LIMIT#QUERY");
  });

  it("spends one token with one read and one write", async () => {
    bucket = { tokens: 50, lastRefill: at(-1000) };

    expect(await take()).toEqual({ allowed: true, remaining: 49 });
    expect(bucket).toEqual({ tokens: 49, lastRefill: at(-1000) });
    expect(dynamoMock.commandCalls(GetCommand)).toHaveLength(1);
    expect(dynamoMock.commandCalls(UpdateCommand)).toHaveLength(1);
  });

  it.each([
    { name: "a used bucket", tokens: 60, age: 0, allowed: 50, left: 10 },
    { name: "the last tokens", tokens: 5, age: 0, allowed: 5, left: 0 },
    { name: "an empty bucket", tokens: 0, age: 30_000, allowed: 0, left: 0 },
    { name: "one refill", tokens: 0, age: TOKEN_MS, allowed: 1, left: 0 },
    { name: "a full refill", tokens: 3, age: 1e9, allowed: 50, left: 50 },
    // Rows written before refills were whole tokens hold a fraction.
    { name: "an old fraction", tokens: 0.5, age: 18_000, allowed: 1, left: 0 },
    { name: "an old row", tokens: 7.25, age: 1000, allowed: 7, left: 0.25 },
  ])(
    "gives 50 parallel requests exactly what $name holds",
    async ({ tokens, age, allowed, left }) => {
      bucket = { tokens: tokens, lastRefill: at(-age) };

      const results = await takeTogether(50);

      expect(results.filter((result) => result.allowed)).toHaveLength(allowed);
      expect(bucket.tokens).toBe(left);
    },
  );

  it("allows parallel first requests", async () => {
    const results = await takeTogether(20);

    expect(results.every((result) => result.allowed)).toBe(true);
    expect(bucket?.tokens).toBe(80);
  });

  it("reports different tokens left to parallel requests", async () => {
    bucket = { tokens: 3, lastRefill: at(0) };

    const results = await takeTogether(3);

    expect(results.map((result) => result.remaining).sort()).toEqual([0, 1, 2]);
  });

  it("keeps the time of an unfinished token when it refills", async () => {
    bucket = { tokens: 0, lastRefill: at(-1.5 * TOKEN_MS) };

    expect((await take()).allowed).toBe(true);
    expect(bucket).toEqual({ tokens: 0, lastRefill: at(-0.5 * TOKEN_MS) });
    vi.setSystemTime(NOW + 0.5 * TOKEN_MS);

    expect((await take()).allowed).toBe(true);
    expect(bucket).toEqual({ tokens: 0, lastRefill: at(0.5 * TOKEN_MS) });
  });

  it("does not undo a subtraction that lands during a refill", async () => {
    bucket = { tokens: 2, lastRefill: at(-TOKEN_MS) };
    dynamoMock.on(GetCommand).callsFake(() => {
      const read = { ...bucket };
      bucket!.tokens = 0;
      return { Item: read };
    });

    expect(await take()).toEqual({ allowed: true, remaining: 0 });
    expect(bucket).toEqual({ tokens: 0, lastRefill: at(0) });
  });

  it("holds an old row to a limit that was lowered", async () => {
    bucket = { tokens: 180, lastRefill: at(-1) };

    expect(await take()).toEqual({ allowed: true, remaining: 99 });
  });

  it("never moves lastRefill back when this Lambda's clock trails it", async () => {
    bucket = { tokens: 1, lastRefill: at(60_000) };

    expect(await take()).toEqual({ allowed: true, remaining: 0 });
    expect(bucket).toEqual({ tokens: 0, lastRefill: at(60_000) });
  });

  it("refills a bucket whose lastRefill is far in the future, so it never stays locked", async () => {
    bucket = { tokens: 0, lastRefill: at(365 * 24 * 3600 * 1000) };

    expect(await take()).toEqual({ allowed: true, remaining: 99 });
    expect(Date.parse(bucket.lastRefill)).toBeLessThan(NOW + 60_000);
  });
});

async function take(): Promise<{ allowed: boolean; remaining: number }> {
  return callRust("checkRateLimit", "user", "table", "QUERY", 100, 100);
}

async function takeTogether(count: number) {
  return Promise.all(Array.from({ length: count }, take));
}

function at(offsetMs: number): string {
  return new Date(NOW + offsetMs).toISOString();
}

function conditionFailed(): ConditionalCheckFailedException {
  return new ConditionalCheckFailedException({
    $metadata: {},
    message: "The conditional request failed",
  });
}
