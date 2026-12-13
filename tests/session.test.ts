import {
  DeleteCommand,
  DynamoDBDocumentClient,
  PutCommand,
  QueryCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.ACCOUNTS_TABLE_NAME = "accounts";
  process.env.RATE_LIMITS_TABLE_NAME = "rate-limits";
});
vi.mock("../functions/utils", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../functions/utils")>()),
  checkRateLimit: vi.fn().mockResolvedValue({ allowed: true, remaining: 19 }),
}));

import { handler } from "../functions/admin/session";
import { apiEvent } from "./helpers/events";

const dynamoMock = mockClient(DynamoDBDocumentClient);
const OWNER_ID = Buffer.from("owner").toString("base64url");
// Only the claims matter here: the authorizer has already verified the signature.
const SHOO_TOKEN = `e30.${Buffer.from(JSON.stringify({ aud: "origin:https://app.example.com" })).toString("base64url")}.sig`;

describe("Session route", () => {
  beforeEach(() => {
    dynamoMock.reset();
    dynamoMock.on(PutCommand).resolves({});
    dynamoMock.on(DeleteCommand).resolves({});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("starts a 30-day session for an approved Shoo sign-in and stores only its hash", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const before = Date.now();

    const result = await handler(
      sessionEvent("POST", "/v1/session", SHOO_TOKEN, "shoo"),
    );

    expect(result.statusCode).toBe(201);
    const { token, expiresAt } = JSON.parse(String(result.body));
    expect(token).toMatch(/^cks_b3duZXI\.[\w-]{43}$/);
    expect(expiresAt - before).toBeGreaterThanOrEqual(2_592_000_000);
    expect(expiresAt - Date.now()).toBeLessThanOrEqual(2_592_000_000);
    const item = dynamoMock.commandCalls(PutCommand)[0].args[0].input.Item;
    expect(item?.pk).toBe("ACCOUNT#owner");
    expect(item?.sk).toBe(
      `SESSION#${createHash("sha256").update(token).digest("hex")}`,
    );
    expect(JSON.stringify(item)).not.toContain(token);
    expect(item?.ttl).toBe(Math.ceil(expiresAt / 1000));
    const [[url, init]] = fetchMock.mock.calls;
    expect(String(url)).toBe("https://shoo.dev/session/check");
    expect(init.headers).toEqual({
      Authorization: `Bearer ${SHOO_TOKEN}`,
      Origin: "https://app.example.com",
    });
  });

  it("refuses to start a session from another session token", async () => {
    vi.stubGlobal("fetch", vi.fn());

    const result = await handler(
      sessionEvent("POST", "/v1/session", `cks_${OWNER_ID}.fake`, "session"),
    );

    expect(result.statusCode).toBe(403);
    expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(0);
  });

  it("refuses a sign-in the user disconnected at Shoo", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response(
            JSON.stringify({ status: "login_required", reason: "revoked" }),
            { status: 401 },
          ),
        ),
    );

    const result = await handler(
      sessionEvent("POST", "/v1/session", SHOO_TOKEN, "shoo"),
    );

    expect(result.statusCode).toBe(401);
    expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(0);
  });

  it("fails closed with 503 when Shoo cannot be reached", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new TypeError("fetch failed")),
    );

    const result = await handler(
      sessionEvent("POST", "/v1/session", SHOO_TOKEN, "shoo"),
    );

    expect(result.statusCode).toBe(503);
    expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(0);
  });

  it("ends only the caller's own session on log out", async () => {
    const token = `cks_${OWNER_ID}.fake`;

    const result = await handler(
      sessionEvent("DELETE", "/v1/session", token, "session"),
    );

    expect(result.statusCode).toBe(204);
    expect(
      dynamoMock
        .commandCalls(DeleteCommand)
        .map((call) => call.args[0].input.Key),
    ).toEqual([
      {
        pk: "ACCOUNT#owner",
        sk: `SESSION#${createHash("sha256").update(token).digest("hex")}`,
      },
    ]);
  });

  it("ends every session of the caller and no one else's", async () => {
    dynamoMock
      .on(QueryCommand)
      .resolvesOnce({
        Items: [{ pk: "ACCOUNT#owner", sk: "SESSION#a" }],
        LastEvaluatedKey: { pk: "ACCOUNT#owner", sk: "SESSION#a" },
      })
      .resolves({ Items: [{ pk: "ACCOUNT#owner", sk: "SESSION#b" }] });

    const result = await handler(
      sessionEvent("DELETE", "/v1/sessions", `cks_${OWNER_ID}.fake`, "session"),
    );

    expect(result.statusCode).toBe(204);
    const queries = dynamoMock
      .commandCalls(QueryCommand)
      .map((call) => call.args[0].input);
    expect(queries.every((input) => input.ConsistentRead)).toBe(true);
    expect(queries.map((input) => input.ExpressionAttributeValues)).toEqual([
      { ":pk": "ACCOUNT#owner", ":prefix": "SESSION#" },
      { ":pk": "ACCOUNT#owner", ":prefix": "SESSION#" },
    ]);
    expect(
      dynamoMock
        .commandCalls(DeleteCommand)
        .map((call) => call.args[0].input.Key),
    ).toEqual([
      { pk: "ACCOUNT#owner", sk: "SESSION#a" },
      { pk: "ACCOUNT#owner", sk: "SESSION#b" },
    ]);
  });
});

function sessionEvent(
  method: string,
  path: string,
  token: string,
  kind: string,
): ReturnType<typeof apiEvent> {
  const event = apiEvent({ headers: { authorization: `Bearer ${token}` } });

  return {
    ...event,
    requestContext: {
      ...event.requestContext,
      authorizer: { lambda: { userId: "owner", kind: kind } },
      http: { ...event.requestContext.http, method: method, path: path },
    },
  };
}
