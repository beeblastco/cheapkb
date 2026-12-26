import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

// The chunker model in proofs/Proofs/Chunker.lean counts one token per character.
vi.mock("gpt-tokenizer", () => ({
  decode: (tokens: number[]): string => String.fromCodePoint(...tokens),
  encode: (text: string): number[] =>
    Array.from(text, (char) => char.codePointAt(0)!),
}));

import { splitIntoChunks } from "../functions/chunk/index";
import { packEmbeddingBatches, truncateUtf8 } from "../functions/embed/index";
import { buildFilter, scopeFilters } from "../functions/query/index";
import type { DocumentRow } from "../functions/types";
import {
  checkRateLimit,
  currentCycle,
  dynamo,
  fitFilterableMetadata,
  isDocumentInFlight,
  isOwnedInScope,
  normalizeTags,
  parseFolder,
  storageCostNanoUsd,
  updateStorageBytes,
} from "../functions/utils";

type Scalar = string | number | boolean;
type Filter = [string, "ops" | "scalar", Scalar | Array<[string, unknown]>];

// PROOF_VECTORS points at another folder of `lake exe vectors`, such as random cases.
const VECTORS = process.env.PROOF_VECTORS ?? "../proofs/vectors";
const TOKEN_UNITS = 3_600_000;

// Vectors come from `lake exe vectors`, which runs the proved Lean models.
function vectors<T>(name: string): T[] {
  return JSON.parse(
    readFileSync(new URL(`${VECTORS}/${name}.json`, import.meta.url), {
      encoding: "utf8",
    }),
  ) as T[];
}

/** The date a row stores for a time in a vector; null there is a missing attribute. */
function iso(ms: number | null): string | undefined {
  return ms === null ? undefined : new Date(ms).toISOString();
}

/** A filter object from the key, kind and value triples a vector holds. */
function toFilters(filters: Filter[]): Record<string, unknown> {
  return Object.fromEntries(
    filters.map(([key, kind, value]) => [
      key,
      kind === "ops"
        ? Object.fromEntries(value as Array<[string, unknown]>)
        : value,
    ]),
  );
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Lean models agree with the TypeScript", () => {
  it("keeps every source snippet a model stands for", () => {
    for (const { file, text } of vectors<{ file: string; text: string }>(
      "anchors",
    )) {
      // functions/logic/tests/proofs.rs checks the Rust ones.
      if (!file.endsWith(".ts") && !file.endsWith(".yml")) continue;
      const source = readFileSync(new URL(`../${file}`, import.meta.url), {
        encoding: "utf8",
      });
      expect(source, `${file} no longer contains: ${text}`).toContain(text);
    }
  });

  it("truncates UTF-8 like Proofs.Truncate", () => {
    for (const { text, maxBytes, expected } of vectors<{
      text: string;
      maxBytes: number;
      expected: string;
    }>("truncate")) {
      expect(truncateUtf8(text, maxBytes)).toBe(expected);
    }
  });

  it("fits filterable metadata like Proofs.Metadata", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    for (const { input, expected } of vectors<{
      input: Record<string, unknown>;
      expected: Record<string, unknown>;
    }>("metadata")) {
      expect(fitFilterableMetadata(input)).toEqual(expected);
    }
  });

  it("splits pages into chunks like Proofs.Chunker", () => {
    for (const {
      pages,
      maxTokens,
      overlapTokens,
      maxChunks,
      expected,
    } of vectors<{
      pages: Array<{ pageNumber: number; text: string }>;
      maxTokens: number;
      overlapTokens: number;
      maxChunks: number;
      expected: {
        chunks?: Array<{ text: string; pageStart: number; pageEnd: number }>;
        error?: string;
      };
    }>("chunker")) {
      const run = (): unknown =>
        splitIntoChunks(pages, maxTokens, overlapTokens, maxChunks).map(
          ({ chunk }) => chunk,
        );
      if (expected.error) {
        expect(run).toThrow(expected.error);
      } else {
        expect(run()).toEqual(expected.chunks);
      }
    }
  });

  it("picks billing cycles like Proofs.Billing", () => {
    for (const { createdAtMs, nowMs, startMs, endMs } of vectors<{
      createdAtMs: number;
      nowMs: number;
      startMs: number;
      endMs: number;
    }>("cycles")) {
      const account = {
        planId: "basic",
        priceMonthlyCents: 0,
        monthlyAllowanceCents: 0,
        storageBytes: 0,
        createdAt: new Date(createdAtMs).toISOString(),
        updatedAt: new Date(createdAtMs).toISOString(),
      };
      expect(currentCycle(account, nowMs)).toEqual({
        startMs: startMs,
        endMs: endMs,
      });
    }
  });

  it("prices stored bytes like the Lean model's IEEE arithmetic", () => {
    for (const { bytes, milliseconds, expected } of vectors<{
      bytes: number;
      milliseconds: number;
      expected: number;
    }>("storage-cost")) {
      expect(storageCostNanoUsd(bytes, milliseconds / 1000)).toBe(expected);
    }
  });

  it("packs Cohere requests like Proofs.Batching", () => {
    process.env.EMBEDDING_DIMENSION = "1024";
    for (const { items, batchSizes } of vectors<{
      items: Array<{ userId: string; text: string; repeat: number }>;
      batchSizes: number[] | null;
    }>("packing")) {
      const work = items.map(({ userId, text, repeat }, index) => ({
        attempt: 1,
        createdAt: "2026-01-01T00:00:00.000Z",
        messageId: `m-${index}`,
        metadata: {
          chunkId: `chunk-${index}`,
          documentId: "doc",
          modality: "text" as const,
          userId: userId,
        },
        text: text.repeat(repeat),
      }));
      if (batchSizes === null) {
        expect(() => packEmbeddingBatches(work)).toThrow(
          "One Cohere embedding input exceeds the request limit",
        );
        continue;
      }
      const batches = packEmbeddingBatches(work);
      expect(batches.map((batch) => batch.length)).toEqual(batchSizes);
      expect(batches.flat()).toEqual(work);
    }
  });

  it("isolates every query to its caller like Proofs.QueryFilter", () => {
    for (const { filters, expected } of vectors<{
      filters: Filter[];
      expected: Array<[string, string, unknown]> | { error: true };
    }>("filter")) {
      const input = toFilters(filters);
      const run = (): unknown =>
        (
          buildFilter(input, "user-7").$and as Array<Record<string, object>>
        ).map((condition) => {
          const [[key, operation]] = Object.entries(condition);
          const [[operator, value]] = Object.entries(operation);
          return [key, operator, value];
        });
      if ("error" in expected) {
        expect(run).toThrow();
      } else {
        expect(run()).toEqual(expected);
      }
    }
  });

  it("normalizes tags like Proofs.Tags", () => {
    for (const { tags, expected } of vectors<{
      tags: string[];
      expected: string[] | null;
    }>("tags")) {
      expect(normalizeTags(tags)).toEqual(expected);
    }
  });

  it("limits a folder key's search like Proofs.QueryFilter", () => {
    for (const { filters, scope, expected } of vectors<{
      filters: Filter[];
      scope: string;
      expected: Filter[] | { error: true };
    }>("scope-filter")) {
      const run = (): unknown => scopeFilters(toFilters(filters), scope);
      if ("error" in expected) {
        expect(run).toThrow(`only reaches folder "${scope.slice(0, -1)}"`);
      } else {
        // Compared as text, since the order of conditions matters too.
        expect(JSON.stringify(run())).toBe(JSON.stringify(toFilters(expected)));
      }
    }
  });

  it("reads folder paths like Proofs.Folders", () => {
    for (const { value, expected } of vectors<{
      value: string;
      expected: { folder: string } | { error: string };
    }>("folder")) {
      expect(parseFolder(value), JSON.stringify(value)).toEqual(expected);
    }
  });

  it("scopes a row to its owner and folder like Proofs.Folders", () => {
    for (const { userId, folder, movingTo, scope, expected } of vectors<{
      userId: string | null;
      folder: string | null;
      movingTo: string | null;
      scope: string;
      expected: boolean;
    }>("owned")) {
      const row = {
        userId: userId ?? undefined,
        folder: folder ?? undefined,
        movingTo: movingTo ?? undefined,
      } as DocumentRow;
      expect(isOwnedInScope(row, "user-7", scope)).toBe(expected);
    }
  });

  it("counts in-flight documents like Proofs.InFlight", () => {
    for (const { expected, nowMs, ...row } of vectors<{
      status: string;
      updatedAt: number | null;
      replacementExpiresAt: number | null;
      nowMs: number;
      expected: boolean;
    }>("in-flight")) {
      const item = {
        status: row.status,
        updatedAt: iso(row.updatedAt),
        replacementExpiresAt: iso(row.replacementExpiresAt),
      };
      expect(isDocumentInFlight(item, nowMs), JSON.stringify(item)).toBe(
        expected,
      );
    }
  });

  it("spends rate limit tokens like Proofs.RateLimit", async () => {
    vi.useFakeTimers();
    for (const vector of vectors<{
      tokenUnits: number;
      lastRefillMs: number;
      clockMs: number;
      max: number;
      refillPerHour: number;
      nowMs: number;
      expectedUnits: number | null;
    }>("rate-limit")) {
      vi.setSystemTime(vector.clockMs);
      const item = {
        tokens: vector.tokenUnits / TOKEN_UNITS,
        lastRefill: iso(vector.lastRefillMs),
      };
      const send = vi
        .fn()
        .mockResolvedValueOnce({ Item: item })
        .mockResolvedValueOnce({});
      const { allowed } = await checkRateLimit(
        "user-7",
        "rate-limits",
        "QUERY",
        vector.max,
        vector.refillPerHour,
        { send: send } as unknown as typeof dynamo,
      );
      expect(allowed, JSON.stringify(vector)).toBe(
        vector.expectedUnits !== null,
      );
      if (vector.expectedUnits === null) continue;
      const values = send.mock.calls[1][0].input.ExpressionAttributeValues;
      expect(values[":lr"]).toBe(iso(vector.nowMs));
      expect(values[":t"] * TOKEN_UNITS).toBeCloseTo(vector.expectedUnits, 2);
    }
  });

  it("moves storage and its cost like Proofs.Billing", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    for (const vector of vectors<{
      createdAtMs: number;
      bytes: number;
      cost: number;
      updatedAtMs: number | null;
      cycleStartMs: number | null;
      clockMs: number;
      delta: number;
      cap: number | null;
      expectedBytes: number | null;
      expected:
        | "unchanged"
        | "overCap"
        | { bytes: number; cost: number; cycleStartMs: number; nowMs: number };
    }>("storage-step")) {
      vi.setSystemTime(vector.clockMs);
      const send = vi.spyOn(dynamo, "send").mockImplementation((async () => ({
        Item: {
          createdAt: iso(vector.createdAtMs),
          storageBytes: vector.bytes,
          storageCostNano: vector.cost,
          storageCostUpdatedAt: iso(vector.updatedAtMs),
          storageCostCycleStart: iso(vector.cycleStartMs),
        },
      })) as unknown as typeof dynamo.send);
      send.mockClear();
      const written = await updateStorageBytes(
        "user-7",
        "accounts",
        vector.delta,
        undefined,
        // A paired write makes a change of 0 bytes run too.
        { Delete: { TableName: "accounts", Key: { pk: "pk", sk: "sk" } } },
        vector.expectedBytes ?? undefined,
        vector.cap ?? undefined,
      );
      expect(written).toBe(vector.expected !== "overCap");
      expect(send).toHaveBeenCalledTimes(
        typeof vector.expected === "string" ? 1 : 2,
      );
      if (typeof vector.expected === "string") continue;
      const { input } = send.mock.calls[1][0] as unknown as {
        input: {
          TransactItems: Array<{
            Update: { ExpressionAttributeValues: Record<string, unknown> };
          }>;
        };
      };
      expect(
        input.TransactItems[0].Update.ExpressionAttributeValues,
      ).toMatchObject({
        ":nextBytes": vector.expected.bytes,
        ":cost": vector.expected.cost,
        ":cycleStart": iso(vector.expected.cycleStartMs),
        ":now": iso(vector.expected.nowMs),
      });
    }
  });
});
