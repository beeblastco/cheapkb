import { DeleteCommand, PutCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import type {
  APIGatewayProxyEventV2WithLambdaAuthorizer,
  APIGatewayProxyStructuredResultV2,
} from "aws-lambda";
import { decodeJwt } from "jose";
import { createHash, randomBytes } from "node:crypto";
import { checkRateLimit, dynamo, extractUserId } from "../utils";

const AccountsTableName = process.env.ACCOUNTS_TABLE_NAME!;
const RateLimitsTableName = process.env.RATE_LIMITS_TABLE_NAME!;
const SESSION_DAYS = 30;
const SESSION_PREFIX = "cks_";
const SHOO_BASE_URL = "https://shoo.dev";

/** POST /session trades a verified Shoo token for a 30-day cheapkb session token.
 * DELETE /session ends the caller's own session; DELETE /sessions ends every session. */
export async function handler(
  event: APIGatewayProxyEventV2WithLambdaAuthorizer<{
    userId: string;
    kind?: string;
  }>,
): Promise<APIGatewayProxyStructuredResultV2> {
  const { userId, response: authError } = extractUserId(event);
  if (authError) return authError;
  const token = readBearer(event.headers?.authorization);
  const { method, path } = event.requestContext.http;

  if (method === "DELETE" && path.endsWith("/sessions")) {
    await deleteAllSessions(userId);
    return { statusCode: 204 };
  }
  if (method === "DELETE") {
    if (token.startsWith(SESSION_PREFIX)) await deleteSession(userId, token);
    return { statusCode: 204 };
  }

  // A session token cannot mint another one, so a session ends 30 days after Shoo sign-in.
  if (event.requestContext.authorizer?.lambda?.kind !== "shoo") {
    return json(403, { error: "Sign in with Shoo to start a session" });
  }
  const { allowed } = await checkRateLimit(
    userId,
    RateLimitsTableName,
    "SESSION",
    20,
    20,
  );
  if (!allowed) {
    return json(429, { error: "Rate limit exceeded. Try again later." });
  }
  const check = await checkShooSession(token);
  if (check === "unavailable") {
    return json(503, { error: "Shoo is unavailable. Try again later." });
  }
  if (check === "denied") {
    return json(401, { error: "Shoo sign-in is no longer approved" });
  }

  return json(201, await createSession(userId));
}

/** Asks Shoo whether the app is still approved for this token, so a disconnected
 * account cannot start a session. Sends the token's own app origin, as Shoo requires. */
async function checkShooSession(
  token: string,
): Promise<"active" | "denied" | "unavailable"> {
  let origin = "";
  try {
    const audience = decodeJwt(token).aud;
    origin = String(Array.isArray(audience) ? audience[0] : audience).replace(
      /^origin:/,
      "",
    );
  } catch {
    return "denied";
  }
  try {
    const response = await fetch(new URL("/session/check", SHOO_BASE_URL), {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, Origin: origin },
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    if (response.status === 200) return "active";
    if (response.status === 401) return "denied";

    return "unavailable";
  } catch {
    return "unavailable";
  }
}

/** Stores only the token's SHA-256 hash; DynamoDB's TTL removes the row after expiry. */
async function createSession(
  userId: string,
): Promise<{ token: string; expiresAt: number }> {
  const token = `${SESSION_PREFIX}${Buffer.from(userId).toString("base64url")}.${randomBytes(32).toString("base64url")}`;
  const expiresAt = Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000;
  await dynamo.send(
    new PutCommand({
      TableName: AccountsTableName,
      Item: {
        pk: `ACCOUNT#${userId}`,
        sk: `SESSION#${hashToken(token)}`,
        createdAt: new Date().toISOString(),
        expiresAt: expiresAt,
        ttl: Math.ceil(expiresAt / 1000),
      },
    }),
  );

  return { token: token, expiresAt: expiresAt };
}

async function deleteAllSessions(userId: string): Promise<void> {
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await dynamo.send(
      new QueryCommand({
        TableName: AccountsTableName,
        KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
        ExpressionAttributeValues: {
          ":pk": `ACCOUNT#${userId}`,
          ":prefix": "SESSION#",
        },
        ProjectionExpression: "pk, sk",
        ExclusiveStartKey: startKey,
        // A session started a moment ago must not survive Log out everywhere.
        ConsistentRead: true,
      }),
    );
    await Promise.all(
      (page.Items ?? []).map((item) =>
        dynamo.send(
          new DeleteCommand({
            TableName: AccountsTableName,
            Key: { pk: item.pk, sk: item.sk },
          }),
        ),
      ),
    );
    startKey = page.LastEvaluatedKey;
  } while (startKey);
}

async function deleteSession(userId: string, token: string): Promise<void> {
  await dynamo.send(
    new DeleteCommand({
      TableName: AccountsTableName,
      Key: { pk: `ACCOUNT#${userId}`, sk: `SESSION#${hashToken(token)}` },
    }),
  );
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function json(
  statusCode: number,
  body: unknown,
): APIGatewayProxyStructuredResultV2 {
  return {
    statusCode: statusCode,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}

function readBearer(header: string | undefined): string {
  return /^bearer /i.test(header ?? "") ? (header ?? "").slice(7) : "";
}
