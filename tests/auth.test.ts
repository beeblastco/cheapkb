import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import type { APIGatewayRequestAuthorizerEventV2 } from "aws-lambda";
import { mockClient } from "aws-sdk-client-mock";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { apiEvent } from "./helpers/events";
import { callRust, rustHandler } from "./helpers/rust";

const handler = rustHandler("authorizer");

const dynamoMock = mockClient(DynamoDBDocumentClient);
const SECRET = "a".repeat(43);
const KEYS_URL = "https://shoo.dev/.well-known/jwks.json";
const OWNER_SESSION = `cks_${Buffer.from("owner").toString("base64url")}.${SECRET}`;
const OWNER_SESSION_KEY = {
  pk: "ACCOUNT#owner",
  sk: `SESSION#${createHash("sha256").update(OWNER_SESSION).digest("hex")}`,
};

const APP_AUDIENCE = "origin:https://app.example.com";
const LOCAL_AUDIENCE = "origin:http://localhost:5173";
const shoo = await generateKeyPair("ES256");
const stranger = await generateKeyPair("ES256");
const jwks = {
  keys: [
    {
      ...(await exportJWK(shoo.publicKey)),
      alg: "ES256",
      kid: "k",
      use: "sig",
    },
  ],
};
const fetchMock = vi.fn(async () => Response.json(jwks));

describe("Shoo tokens", () => {
  beforeEach(() => {
    process.env.APP_ORIGIN = "https://app.example.com";
    process.env.DEPLOYMENT_STAGE = "production";
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    delete process.env.APP_ORIGIN;
    delete process.env.DEPLOYMENT_STAGE;
    vi.unstubAllGlobals();
  });

  // Runs first, while no keys are cached.
  it("fails without caching a deny when shoo.dev is unreachable", async () => {
    fetchMock.mockRejectedValueOnce(new Error("unreachable"));

    const token = await shooToken({});

    await expect(handler(authorizerEvent(`Bearer ${token}`))).rejects.toThrow();
  });

  it.each(["Bearer", "bearer"])(
    "passes the verified user id to the route with the %s scheme",
    async (scheme) => {
      const token = await shooToken({});

      expect(await handler(authorizerEvent(`${scheme} ${token}`))).toEqual({
        isAuthorized: true,
        context: { userId: "owner" },
      });
      // The first token fetches the keys and later ones reuse them.
      expect(fetchMock.mock.calls).toEqual(
        scheme === "Bearer" ? [[KEYS_URL, expect.anything()]] : [],
      );
    },
  );

  it.each([
    ["dev", LOCAL_AUDIENCE, true],
    ["dev", APP_AUDIENCE, true],
    ["production", LOCAL_AUDIENCE, false],
    ["production", APP_AUDIENCE, true],
    ["production", "origin:https://evil.example.com", false],
  ])("on stage %s answers a token for %s with %s", async (stage, aud, ok) => {
    process.env.DEPLOYMENT_STAGE = stage;

    const token = await shooToken({ aud: aud });

    const result = await handler(authorizerEvent(`Bearer ${token}`));
    expect(result.isAuthorized).toBe(ok);
  });

  it.each([
    ["an expired one", { exp: 1 }],
    ["one not valid yet", { nbf: 9_999_999_999 }],
    ["another issuer's", { iss: "https://evil.example.com" }],
    ["one without a user id", { pairwise_sub: undefined }],
  ])("denies %s", async (_name, claims) => {
    const token = await shooToken(claims);

    const result = await handler(authorizerEvent(`Bearer ${token}`));

    expect(result.isAuthorized).toBe(false);
  });

  it("denies a token another key signed, an edited one and one without a signature", async () => {
    const forged = await shooToken({}, stranger.privateKey);
    const [header, , signature] = (await shooToken({})).split(".");
    const claims = { aud: APP_AUDIENCE, iss: "https://shoo.dev" };
    const payload = encode({ ...claims, pairwise_sub: "victim" });

    const tokens = [
      forged,
      `${header}.${payload}.${signature}`,
      `${encode({ alg: "none" })}.${payload}.`,
      "token",
    ];
    for (const token of tokens) {
      const result = await handler(authorizerEvent(`Bearer ${token}`));
      expect(result.isAuthorized).toBe(false);
    }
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
    vi.stubGlobal("fetch", fetchMock.mockClear());

    const result = await handler(authorizerEvent(`Bearer ${OWNER_SESSION}`));

    expect(result).toEqual({
      isAuthorized: true,
      context: { userId: "owner" },
    });
    expect(fetchMock).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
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

  it("denies a token that names another user in its prefix", async () => {
    // An intruder's own session secret, with the owner's id swapped into the prefix.
    const forged = `cks_${Buffer.from("owner").toString("base64url")}.${"b".repeat(43)}`;
    dynamoMock.on(GetCommand).resolves({});

    const result = await handler(authorizerEvent(`Bearer ${forged}`));

    expect(result.isAuthorized).toBe(false);
    expect(dynamoMock.commandCalls(GetCommand)[0].args[0].input.Key).toEqual({
      pk: "ACCOUNT#owner",
      sk: `SESSION#${createHash("sha256").update(forged).digest("hex")}`,
    });
  });
});

describe("a route reached without the authorizer", () => {
  it("answers 401 without reading anything", async () => {
    dynamoMock.reset();
    const event = apiEvent();

    const response = await callRust("admin-list", {
      ...event,
      requestContext: {
        ...event.requestContext,
        authorizer: { lambda: { userId: "" } },
      },
    });

    expect(response.statusCode).toBe(401);
    expect(dynamoMock.calls()).toHaveLength(0);
  });
});

/** Signs a token as Shoo does, with these claims changed. */
async function shooToken(
  claims: Record<string, unknown>,
  key = shoo.privateKey,
): Promise<string> {
  return new SignJWT({
    aud: APP_AUDIENCE,
    exp: Math.floor(Date.now() / 1000) + 60,
    iss: "https://shoo.dev",
    pairwise_sub: "owner",
    ...claims,
  })
    .setProtectedHeader({ alg: "ES256", kid: "k" })
    .sign(key);
}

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

function encode(part: unknown): string {
  return Buffer.from(JSON.stringify(part)).toString("base64url");
}
