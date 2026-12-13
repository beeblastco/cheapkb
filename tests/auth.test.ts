import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import type { APIGatewayRequestAuthorizerEventV2 } from "aws-lambda";
import { mockClient } from "aws-sdk-client-mock";
import { errors, jwtVerify } from "jose";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("jose", async (importOriginal) => ({
  errors: (await importOriginal<typeof import("jose")>()).errors,
  createRemoteJWKSet: vi.fn(),
  jwtVerify: vi.fn().mockResolvedValue({
    payload: { pairwise_sub: "owner" },
  }),
}));

import { handler, verifyShooToken } from "../functions/authorizer/index";
import { extractUserId } from "../functions/utils";
import { apiEvent } from "./helpers/events";

const dynamoMock = mockClient(DynamoDBDocumentClient);
const SECRET = "a".repeat(43);
const OWNER_SESSION = `cks_${Buffer.from("owner").toString("base64url")}.${SECRET}`;
const OWNER_SESSION_KEY = {
  pk: "ACCOUNT#owner",
  sk: `SESSION#${createHash("sha256").update(OWNER_SESSION).digest("hex")}`,
};

describe("Shoo token audience", () => {
  afterEach(() => {
    delete process.env.DEPLOYMENT_STAGE;
  });

  it("accepts local dev tokens outside production", async () => {
    process.env.DEPLOYMENT_STAGE = "dev";

    await verifyShooToken("token", "https://app.example.com");

    expect(vi.mocked(jwtVerify).mock.lastCall?.[2]?.audience).toEqual([
      "origin:https://app.example.com",
      "origin:http://localhost:5173",
    ]);
  });

  it("accepts only the app origin in production", async () => {
    process.env.DEPLOYMENT_STAGE = "production";

    await verifyShooToken("token", "https://app.example.com");

    expect(vi.mocked(jwtVerify).mock.lastCall?.[2]?.audience).toEqual([
      "origin:https://app.example.com",
    ]);
  });
});

describe("API authorizer", () => {
  it("passes the verified user id to the route", async () => {
    const result = await handler(authorizerEvent("Bearer token"));

    expect(vi.mocked(jwtVerify).mock.lastCall?.[0]).toBe("token");
    expect(result).toEqual({
      isAuthorized: true,
      context: { userId: "owner", kind: "shoo" },
    });
  });

  it("accepts the bearer scheme in any case", async () => {
    await handler(authorizerEvent("bearer lower"));

    expect(vi.mocked(jwtVerify).mock.lastCall?.[0]).toBe("lower");
  });

  it("denies a token that fails verification", async () => {
    vi.mocked(jwtVerify).mockRejectedValueOnce(
      new errors.JWTExpired("expired", {}),
    );

    const result = await handler(authorizerEvent("Bearer expired"));

    expect(result.isAuthorized).toBe(false);
  });

  it("fails without caching a deny when shoo.dev is unreachable", async () => {
    vi.mocked(jwtVerify).mockRejectedValueOnce(new errors.JWKSTimeout());

    await expect(handler(authorizerEvent("Bearer token"))).rejects.toThrow();
  });

  it("denies a token without a pairwise user id", async () => {
    vi.mocked(jwtVerify).mockResolvedValueOnce({
      payload: {},
      protectedHeader: { alg: "ES256" },
      key: new Uint8Array(),
    });

    const result = await handler(authorizerEvent("Bearer token"));

    expect(result.isAuthorized).toBe(false);
  });
});

describe("Session tokens", () => {
  beforeEach(() => {
    dynamoMock.reset();
  });

  it("accepts a live session as its owner without asking Shoo", async () => {
    dynamoMock
      .on(GetCommand, { Key: OWNER_SESSION_KEY })
      .resolves({ Item: { expiresAt: Date.now() + 60_000 } });
    vi.mocked(jwtVerify).mockClear();

    const result = await handler(authorizerEvent(`Bearer ${OWNER_SESSION}`));

    expect(result).toEqual({
      isAuthorized: true,
      context: { userId: "owner", kind: "session" },
    });
    expect(jwtVerify).not.toHaveBeenCalled();
    expect(
      dynamoMock.commandCalls(GetCommand)[0].args[0].input.ConsistentRead,
    ).toBe(true);
  });

  it("denies a malformed session token without reading DynamoDB", async () => {
    const oversized = `cks_${"A".repeat(3000)}.${SECRET}`;

    const result = await handler(authorizerEvent(`Bearer ${oversized}`));

    expect(result.isAuthorized).toBe(false);
    expect(dynamoMock.commandCalls(GetCommand)).toHaveLength(0);
  });

  it("denies an expired session whose row TTL has not removed yet", async () => {
    dynamoMock
      .on(GetCommand, { Key: OWNER_SESSION_KEY })
      .resolves({ Item: { expiresAt: Date.now() - 1 } });

    const result = await handler(authorizerEvent(`Bearer ${OWNER_SESSION}`));

    expect(result.isAuthorized).toBe(false);
  });

  it("denies a session that was signed out or never issued", async () => {
    dynamoMock.on(GetCommand).resolves({});

    const result = await handler(authorizerEvent(`Bearer ${OWNER_SESSION}`));

    expect(result.isAuthorized).toBe(false);
  });

  it("denies a token that names another user in its prefix", async () => {
    // The intruder's own live session, with the owner's id swapped into the prefix.
    const forged = `cks_${Buffer.from("owner").toString("base64url")}.${SECRET}`;
    dynamoMock.on(GetCommand).resolves({});
    dynamoMock
      .on(GetCommand, {
        Key: {
          pk: "ACCOUNT#intruder",
          sk: `SESSION#${createHash("sha256").update(`cks_aW50cnVkZXI.${SECRET}`).digest("hex")}`,
        },
      })
      .resolves({ Item: { expiresAt: Date.now() + 60_000 } });

    const result = await handler(authorizerEvent(`Bearer ${forged}`));

    expect(result.isAuthorized).toBe(false);
    expect(dynamoMock.commandCalls(GetCommand)[0].args[0].input.Key).toEqual({
      pk: "ACCOUNT#owner",
      sk: `SESSION#${createHash("sha256").update(forged).digest("hex")}`,
    });
  });
});

describe("extractUserId", () => {
  it("reads the user id the authorizer verified", () => {
    expect(extractUserId(apiEvent())).toEqual({ userId: "owner", folder: "" });
  });

  it("rejects a route reached without the authorizer", () => {
    const event = apiEvent();
    const { response } = extractUserId({
      ...event,
      requestContext: {
        ...event.requestContext,
        authorizer: { lambda: { userId: "" } },
      },
    });

    expect(response?.statusCode).toBe(401);
  });
});

function authorizerEvent(
  authorization: string,
): APIGatewayRequestAuthorizerEventV2 {
  const event = apiEvent();

  return {
    version: "2.0",
    type: "REQUEST",
    routeArn: "arn:aws:execute-api:us-east-1:123456789012:api-id/v1/GET/tags",
    identitySource: [authorization],
    routeKey: "GET /tags",
    rawPath: "/tags",
    rawQueryString: "",
    cookies: [],
    headers: { authorization: authorization },
    requestContext: event.requestContext,
  };
}
