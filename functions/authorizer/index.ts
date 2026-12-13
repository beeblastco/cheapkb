import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import type {
  APIGatewayRequestAuthorizerEventV2,
  APIGatewaySimpleAuthorizerWithContextResult,
} from "aws-lambda";
import { createRemoteJWKSet, errors, jwtVerify } from "jose";
import { createHash } from "node:crypto";

const SESSION_PREFIX = "cks_";
const SHOO_BASE_URL = "https://shoo.dev";
const SHOO_ISSUER = "https://shoo.dev";
const jwks = createRemoteJWKSet(
  new URL("/.well-known/jwks.json", SHOO_BASE_URL),
);

const dynamo = DynamoDBDocumentClient.from(new DynamoDBClient({}));

/** API Gateway runs this before every API route and caches the verdict per token.
 * Accepts a cheapkb session token or a Shoo ID token; kind tells the route which. */
export async function handler(
  event: APIGatewayRequestAuthorizerEventV2,
): Promise<
  APIGatewaySimpleAuthorizerWithContextResult<{ userId: string; kind: string }>
> {
  const authHeader = event.headers?.authorization ?? "";
  const token = /^bearer /i.test(authHeader) ? authHeader.slice(7) : "";
  if (token.startsWith(SESSION_PREFIX)) {
    const userId = await verifySessionToken(token);
    return {
      isAuthorized: Boolean(userId),
      context: { userId: userId, kind: "session" },
    };
  }
  const appOrigin = process.env.APP_ORIGIN ?? "http://localhost:5173";
  try {
    const userId = await verifyShooToken(token, appOrigin);
    return { isAuthorized: true, context: { userId: userId, kind: "shoo" } };
  } catch (error) {
    // A deny is cached for 5 minutes, so an unreachable shoo.dev fails with a 500 instead.
    if (isJwksOutage(error)) throw error;
    return { isAuthorized: false, context: { userId: "", kind: "shoo" } };
  }
}

/** Returns the owner of a live session token, or "" when it is unknown, revoked or expired.
 * The row is keyed by the full token's hash, so a forged user id in the prefix finds nothing. */
export async function verifySessionToken(token: string): Promise<string> {
  const match = /^cks_([A-Za-z0-9_-]{1,200})\.[A-Za-z0-9_-]{43}$/.exec(token);
  if (!match) return "";
  const userId = Buffer.from(match[1], "base64url").toString();
  const result = await dynamo.send(
    new GetCommand({
      TableName: process.env.ACCOUNTS_TABLE_NAME,
      Key: {
        pk: `ACCOUNT#${userId}`,
        sk: `SESSION#${createHash("sha256").update(token).digest("hex")}`,
      },
      // A session is read right after it is written, and a stale deny is cached for 5 minutes.
      ConsistentRead: true,
    }),
  );

  return Number(result.Item?.expiresAt ?? 0) > Date.now() ? userId : "";
}

/** Verifies a Shoo ID token for the app origin and returns its pairwise user id.
 * API Gateway's built-in JWT authorizer only accepts RSA keys and Shoo signs with ES256. */
export async function verifyShooToken(
  idToken: string,
  appOrigin: string,
): Promise<string> {
  // Tokens minted for the local dev server are only accepted outside production.
  const audiences = [
    `origin:${new URL(appOrigin).origin}`,
    ...(process.env.DEPLOYMENT_STAGE === "production"
      ? []
      : ["origin:http://localhost:5173"]),
  ];
  const { payload } = await jwtVerify(idToken, jwks, {
    issuer: SHOO_ISSUER,
    audience: audiences,
  });
  if (typeof payload.pairwise_sub !== "string") {
    throw new Error("Shoo token missing pairwise_sub");
  }

  return payload.pairwise_sub;
}

function isJwksOutage(error: unknown): boolean {
  if (error instanceof errors.JWKSTimeout) return true;
  if (error instanceof errors.JOSEError)
    return error.code === "ERR_JOSE_GENERIC";

  return error instanceof TypeError;
}
