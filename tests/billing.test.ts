import {
  InternalServerError,
  TransactionCanceledException,
  TransactionConflictException,
} from "@aws-sdk/client-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";

import { callRust } from "./helpers/rust";

const dynamoMock = mockClient(DynamoDBDocumentClient);

describe("billing", () => {
  beforeEach(() => {
    dynamoMock.reset();
    process.env.PLANS_TABLE_NAME = "table";
  });

  describe("account", () => {
    it("creates a default account when none exists", async () => {
      dynamoMock.on(GetCommand).resolves({});
      dynamoMock
        .on(GetCommand, {
          TableName: "table",
          Key: { pk: "PLAN#basic", sk: "PLAN" },
        })
        .resolves({
          Item: {
            pk: "PLAN#basic",
            sk: "PLAN",
            planId: "basic",
            label: "Basic",
            priceMonthlyCents: 0,
            monthlyAllowanceCents: 100,
          },
        });
      dynamoMock.on(PutCommand).resolves({});

      const account = await callRust("getOrCreateAccount", "user-1", "table");

      expect(account.pk).toBe("ACCOUNT#user-1");
      expect(account.planId).toBe("basic");
      expect(account.monthlyAllowanceCents).toBe(100);
    });

    it("keeps cost accrued under the old mid-day cycle start", async () => {
      const oldStart = "2024-02-15T18:30:00.000Z";
      const clock = vi
        .spyOn(Date, "now")
        .mockReturnValue(Date.UTC(2024, 1, 16, 18, 30));
      dynamoMock.on(GetCommand).resolves({
        Item: {
          pk: "ACCOUNT#user-1",
          sk: "PROFILE",
          storageBytes: 0,
          storageCostCycleStart: oldStart,
          storageCostNano: 1234,
          storageCostUpdatedAt: oldStart,
          createdAt: "2024-01-15T18:30:00.000Z",
          updatedAt: oldStart,
        },
      });
      dynamoMock.on(TransactWriteCommand).resolves({});

      try {
        await callRust("updateStorageBytes", "user-1", "table", 1024);
      } finally {
        clock.mockRestore();
      }

      const update =
        dynamoMock.commandCalls(TransactWriteCommand)[0].args[0].input
          .TransactItems?.[0].Update;
      expect(update?.ExpressionAttributeValues?.[":cost"]).toBe(1234);
    });

    it("settles at 0 when a delete would make storage negative", async () => {
      const now = new Date().toISOString();
      dynamoMock.on(GetCommand).resolves({
        Item: {
          pk: "ACCOUNT#user-1",
          sk: "PROFILE",
          storageBytes: 100,
          storageCostCycleStart: now,
          storageCostNano: 0,
          storageCostUpdatedAt: now,
          createdAt: now,
          updatedAt: now,
        },
      });
      dynamoMock.on(TransactWriteCommand).resolves({});

      await callRust("updateStorageBytes", "user-1", "table", -500);

      const update =
        dynamoMock.commandCalls(TransactWriteCommand)[0].args[0].input
          .TransactItems?.[0].Update;
      expect(update?.ExpressionAttributeValues?.[":nextBytes"]).toBe(0);
    });

    it("accrues the old storage size before a deletion", async () => {
      const cycleStart = "2024-01-01T00:00:00.000Z";
      const now = Date.UTC(2024, 0, 16);
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      dynamoMock.on(GetCommand).resolves({
        Item: {
          pk: "ACCOUNT#user-1",
          sk: "PROFILE",
          planId: "basic",
          priceMonthlyCents: 0,
          monthlyAllowanceCents: 100,
          storageBytes: 1024 * 1024 * 1024,
          storageCostCycleStart: cycleStart,
          storageCostNano: 0,
          storageCostUpdatedAt: cycleStart,
          createdAt: cycleStart,
          updatedAt: cycleStart,
        },
      });
      dynamoMock.on(TransactWriteCommand).resolves({});

      try {
        await callRust(
          "updateStorageBytes",
          "user-1",
          "table",
          -(1024 * 1024 * 1024),
        );
      } finally {
        clock.mockRestore();
      }

      const update =
        dynamoMock.commandCalls(TransactWriteCommand)[0].args[0].input
          .TransactItems?.[0].Update;
      expect(update?.ExpressionAttributeValues?.[":nextBytes"]).toBe(0);
      expect(update?.ExpressionAttributeValues?.[":cost"]).toBe(11_500_000);
    });
    it("keeps accrued storage cost when this Lambda's clock trails the last write", async () => {
      const lastWrite = Date.UTC(2024, 0, 16);
      const clock = vi.spyOn(Date, "now").mockReturnValue(lastWrite - 5_000);
      dynamoMock.on(GetCommand).resolves({
        Item: {
          pk: "ACCOUNT#user-1",
          sk: "PROFILE",
          storageBytes: 1024,
          storageCostCycleStart: "2024-01-01T00:00:00.000Z",
          storageCostNano: 777,
          storageCostUpdatedAt: new Date(lastWrite).toISOString(),
          createdAt: "2024-01-01T00:00:00.000Z",
        },
      });
      dynamoMock.on(TransactWriteCommand).resolves({});

      try {
        await callRust("updateStorageBytes", "user-1", "table", 1024);
      } finally {
        clock.mockRestore();
      }

      // A skewed clock used to start the cycle's cost over and drop the 777 already accrued.
      const update =
        dynamoMock.commandCalls(TransactWriteCommand)[0].args[0].input
          .TransactItems?.[0].Update;
      expect(update?.ExpressionAttributeValues?.[":cost"]).toBe(777);
      expect(update?.ExpressionAttributeValues?.[":now"]).toBe(
        new Date(lastWrite).toISOString(),
      );
    });
    it("ignores a storage write stamped far in the future, so the row heals", async () => {
      const now = Date.UTC(2024, 0, 16);
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      dynamoMock.on(GetCommand).resolves({
        Item: {
          pk: "ACCOUNT#user-1",
          sk: "PROFILE",
          storageBytes: 1024,
          storageCostCycleStart: "2024-01-01T00:00:00.000Z",
          storageCostNano: 777,
          storageCostUpdatedAt: "2025-01-16T00:00:00.000Z",
          createdAt: "2024-01-01T00:00:00.000Z",
        },
      });
      dynamoMock.on(TransactWriteCommand).resolves({});

      try {
        await callRust("updateStorageBytes", "user-1", "table", 1024);
      } finally {
        clock.mockRestore();
      }

      // Only a skew of up to a minute is trusted; a year ahead would freeze the cycle.
      const update =
        dynamoMock.commandCalls(TransactWriteCommand)[0].args[0].input
          .TransactItems?.[0].Update;
      expect(update?.ExpressionAttributeValues?.[":now"]).toMatch(
        /^2024-01-16T00:00:00/,
      );
      expect(update?.ExpressionAttributeValues?.[":cycleStart"]).toBe(
        "2024-01-01T00:00:00.000Z",
      );
    });

    it("charges growth that reaches the cap exactly and refuses one byte more", async () => {
      const now = new Date().toISOString();
      dynamoMock.on(GetCommand).resolves({
        Item: {
          pk: "ACCOUNT#user-1",
          sk: "PROFILE",
          storageBytes: 900,
          storageCostCycleStart: now,
          storageCostNano: 0,
          storageCostUpdatedAt: now,
          createdAt: now,
        },
      });
      dynamoMock.on(TransactWriteCommand).resolves({});

      const atCap = await callRust(
        "updateStorageBytes",
        "user-1",
        "table",
        100,
        undefined,
        undefined,
        undefined,
        1000,
      );
      const overCap = await callRust(
        "updateStorageBytes",
        "user-1",
        "table",
        101,
        undefined,
        undefined,
        undefined,
        1000,
      );

      expect(atCap).toBe(true);
      expect(overCap).toBe(false);
      expect(dynamoMock.commandCalls(TransactWriteCommand)).toHaveLength(1);
    });

    it("keeps charging a file while others hold the account row, once and on the row's new total", async () => {
      const now = new Date().toISOString();
      let tries = 0;
      dynamoMock.on(GetCommand).callsFake((input) =>
        input.Key?.sk === "PROFILE"
          ? {
              Item: {
                pk: "ACCOUNT#user-1",
                sk: "PROFILE",
                storageBytes: tries * 10,
                storageCostCycleStart: now,
                storageCostNano: 0,
                storageCostUpdatedAt: now,
                createdAt: now,
              },
            }
          : {},
      );
      dynamoMock.on(TransactWriteCommand).callsFake(() => {
        tries += 1;
        if (tries > 6) return {};
        throw cancelled([
          tries % 2 ? "TransactionConflict" : "ConditionalCheckFailed",
          "None",
        ]);
      });

      const charged = await callRust(
        "updateStorageBytes",
        "user-1",
        "table",
        100,
        "ingest:doc-1:1",
      );

      expect(charged).toBe(true);
      const charges = dynamoMock
        .commandCalls(TransactWriteCommand)
        .map((call) => call.args[0].input.TransactItems ?? []);
      expect(charges).toHaveLength(7);
      expect(
        charges[6][0].Update?.ExpressionAttributeValues?.[":nextBytes"],
      ).toBe(160);
      expect(charges[6][1].Put?.Item?.sk).toBe("STORAGE#ingest:doc-1:1");
      expect(charges[6][1].Put?.ConditionExpression).toBe(
        "attribute_not_exists(pk)",
      );
    });
  });

  describe("usage", () => {
    it.each([
      { results: 10, costNano: 9_000, storesResults: true },
      { results: 1, costNano: 5_400, storesResults: true },
      { results: 0, costNano: 5_000, storesResults: false },
    ])(
      "bills a search with $results results in one write",
      async ({ results, costNano, storesResults }) => {
        dynamoMock.on(UpdateCommand).resolves({});

        await callRust("recordQueryUsage", "user-1", "table", results);

        const calls = dynamoMock.commandCalls(UpdateCommand);
        expect(calls).toHaveLength(1);
        const update = calls[0].args[0].input;
        const values = update.ExpressionAttributeValues ?? {};
        expect(update.Key?.pk).toBe("ACCOUNT#user-1");
        expect(update.Key?.sk).toBe(`USAGE#${values[":day"]}`);
        expect(update.UpdateExpression).toContain(
          "queryOps = if_not_exists(queryOps, :zero) + :one",
        );
        expect(values[":one"]).toBe(1);
        expect(values[":c"]).toBe(costNano);
        // DynamoDB rejects a value the expression never uses, so both come and go together.
        expect(update.UpdateExpression?.includes("queryResults")).toBe(
          storesResults,
        );
        expect(values[":n"]).toBe(storesResults ? results : undefined);
        expect(":n" in values).toBe(storesResults);
      },
    );

    it("records an embed usage event priced by tokens", async () => {
      dynamoMock.on(UpdateCommand).resolves({});

      await callRust("recordUsage", "user-1", "table", "embed", 500);

      const update = dynamoMock.commandCalls(UpdateCommand)[0].args[0].input;
      expect(update.UpdateExpression).toContain("embedTokens");
      expect(update.ExpressionAttributeValues[":u"]).toBe(500);
      expect(update.ExpressionAttributeValues[":c"]).toBe(60_000);
    });

    it.each([
      { fn: "recordUsage", args: ["embed", 500] },
      { fn: "recordQueryUsage", args: [10] },
    ])(
      "$fn counts a paid request once an ingest charge lets go of the day's row",
      async ({ fn, args }) => {
        const conflict = new TransactionConflictException({
          $metadata: {},
          message: "Transaction is ongoing for the item",
        });
        dynamoMock
          .on(UpdateCommand)
          .rejectsOnce(conflict)
          .rejectsOnce(conflict)
          .resolves({});

        await callRust(fn, "user-1", "table", ...args);

        const [first, , last] = dynamoMock.commandCalls(UpdateCommand);
        expect(dynamoMock.commandCalls(UpdateCommand)).toHaveLength(3);
        expect(last.args[0].input).toEqual(first.args[0].input);
      },
    );

    it("never sends embed usage again when it may have been counted", async () => {
      dynamoMock.on(UpdateCommand).rejects(
        new InternalServerError({
          $metadata: { httpStatusCode: 500 },
          message: "no answer",
        }),
      );

      await expect(
        callRust("recordUsage", "user-1", "table", "embed", 500),
      ).rejects.toThrow();

      expect(dynamoMock.commandCalls(UpdateCommand)).toHaveLength(1);
    });

    it("charges an ingest under the same event after a conflict, and never past its marker", async () => {
      let counted = false;
      dynamoMock
        .on(GetCommand)
        .callsFake(() => (counted ? { Item: { pk: "ACCOUNT#user-1" } } : {}));
      dynamoMock
        .on(TransactWriteCommand)
        .rejectsOnce(cancelled(["TransactionConflict", "None"]))
        .callsFake(() => {
          counted = true;
          throw cancelled(["TransactionConflict", "ConditionalCheckFailed"]);
        });

      await callRust("recordUsage", "user-1", "table", "ingest", 1, "doc-1:1");

      const [first, second] = dynamoMock.commandCalls(TransactWriteCommand);
      expect(dynamoMock.commandCalls(TransactWriteCommand)).toHaveLength(2);
      expect(second.args[0].input.TransactItems).toEqual(
        first.args[0].input.TransactItems,
      );
    });

    it("records an idempotency marker with retried usage", async () => {
      dynamoMock.on(TransactWriteCommand).resolves({});

      await callRust(
        "recordUsage",
        "user-1",
        "table",
        "ingest",
        1,
        "doc-1:sequence-1",
      );

      const transaction =
        dynamoMock.commandCalls(TransactWriteCommand)[0].args[0].input
          .TransactItems;
      expect(transaction?.[0].Update?.ExpressionAttributeValues?.[":u"]).toBe(
        1,
      );
      expect(transaction?.[1].Put?.Item?.sk).toBe(
        "USAGEEVENT#doc-1:sequence-1",
      );
    });

    it("keeps accrued storage cost in the summary under a small clock skew", async () => {
      const lastWrite = Date.UTC(2024, 0, 16);
      const clock = vi.spyOn(Date, "now").mockReturnValue(lastWrite - 5_000);
      dynamoMock.on(GetCommand).callsFake((input) =>
        input.Key?.pk === "ACCOUNT#user-1"
          ? {
              Item: {
                storageBytes: 0,
                storageCostCycleStart: "2024-01-01T00:00:00.000Z",
                storageCostNano: 1_000_000,
                storageCostUpdatedAt: new Date(lastWrite).toISOString(),
                createdAt: "2024-01-01T00:00:00.000Z",
                updatedAt: "2024-01-01T00:00:00.000Z",
              },
            }
          : {},
      );
      dynamoMock.on(QueryCommand).resolves({ Items: [] });

      try {
        const summary = await callRust("getUsageSummary", "user-1", "table");
        expect(summary.storageUsd).toBe(0.001);
      } finally {
        clock.mockRestore();
      }
    });

    it("sums the real cycle's usage when the storage write is far in the future", async () => {
      const now = Date.UTC(2024, 0, 16);
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      dynamoMock.on(GetCommand).callsFake((input) =>
        input.Key?.pk === "ACCOUNT#user-1"
          ? {
              Item: {
                storageBytes: 0,
                storageCostCycleStart: "2025-01-01T00:00:00.000Z",
                storageCostNano: 0,
                storageCostUpdatedAt: "2025-01-16T00:00:00.000Z",
                createdAt: "2024-01-01T00:00:00.000Z",
                updatedAt: "2024-01-01T00:00:00.000Z",
              },
            }
          : {},
      );
      dynamoMock.on(QueryCommand).resolves({ Items: [] });

      try {
        await callRust("getUsageSummary", "user-1", "table");
      } finally {
        clock.mockRestore();
      }

      // A future cycle would read no usage rows and leave the allowance unenforced.
      expect(
        dynamoMock.commandCalls(QueryCommand)[0].args[0].input
          .ExpressionAttributeValues?.[":start"],
      ).toBe("USAGE#2024-01-01");
    });

    it("returns usage summary with default plan", async () => {
      const now = new Date();
      dynamoMock
        .on(GetCommand, {
          TableName: "table",
          Key: { pk: "ACCOUNT#user-1", sk: "PROFILE" },
        })
        .resolves({
          Item: {
            pk: "ACCOUNT#user-1",
            sk: "PROFILE",
            planId: "basic",
            priceMonthlyCents: 0,
            monthlyAllowanceCents: 100,
            storageBytes: 0,
            createdAt: now.toISOString(),
            updatedAt: now.toISOString(),
          },
        });
      dynamoMock
        .on(GetCommand, {
          TableName: "table",
          Key: { pk: "PLAN#basic", sk: "PLAN" },
        })
        .resolves({
          Item: {
            planId: "basic",
            label: "Basic",
            priceMonthlyCents: 0,
            monthlyAllowanceCents: 100,
          },
        });
      dynamoMock.on(QueryCommand).resolves({ Items: [] });

      const summary = await callRust("getUsageSummary", "user-1", "table");

      expect(summary.planId).toBe("basic");
      expect(summary.allowanceUsd).toBe(1);
      expect(summary.paused).toBe(false);
    });

    it("marks summary as paused when usage exceeds the monthly allowance", async () => {
      const now = new Date();
      dynamoMock
        .on(GetCommand, {
          TableName: "table",
          Key: { pk: "ACCOUNT#user-1", sk: "PROFILE" },
        })
        .resolves({
          Item: {
            pk: "ACCOUNT#user-1",
            sk: "PROFILE",
            planId: "basic",
            priceMonthlyCents: 0,
            monthlyAllowanceCents: 100,
            storageBytes: 0,
            createdAt: now.toISOString(),
            updatedAt: now.toISOString(),
          },
        });
      dynamoMock
        .on(GetCommand, {
          TableName: "table",
          Key: { pk: "PLAN#basic", sk: "PLAN" },
        })
        .resolves({
          Item: {
            planId: "basic",
            label: "Basic",
            priceMonthlyCents: 0,
            monthlyAllowanceCents: 100,
          },
        });
      // Basic allowance is $1 = 1_000_000_000 nano-USD; exceed it by 1 nano.
      dynamoMock.on(QueryCommand).resolves({
        Items: [{ costNano: 1_000_000_001 }],
      });

      const summary = await callRust("getUsageSummary", "user-1", "table");

      expect(summary.paused).toBe(true);
      expect(summary.pctUsed).toBeGreaterThanOrEqual(100);
    });
  });
});

function cancelled(codes: string[]): TransactionCanceledException {
  return new TransactionCanceledException({
    $metadata: {},
    message: "cancelled",
    CancellationReasons: codes.map((code) => ({ Code: code })),
  });
}
