import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import { DeleteCommand, PutCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import type {
  APIGatewayProxyEventV2WithLambdaAuthorizer,
  APIGatewayProxyStructuredResultV2,
} from "aws-lambda";
import { randomBytes } from "node:crypto";
import {
  DEFAULT_MCP_PERMISSIONS,
  MCP_PERMISSIONS,
  type McpKey,
  type McpPermission,
} from "../types";
import {
  dynamo,
  extractUserId,
  hashMcpKey,
  parseFolder,
  readMcpPermissions,
} from "../utils";

const AccountsTableName = process.env.ACCOUNTS_TABLE_NAME!;
// The one key an account had before named keys keeps its row and answers to this id.
const DEFAULT_KEY_ID = "default";
const KEY_ID = /^[0-9a-f]{64}$/;
const MAX_KEYS = 20;
const MAX_NAME_LENGTH = 60;

/** GET, POST and DELETE /account/mcp-keys: lists, creates or revokes the caller's MCP keys.
 * The web app and an admin MCP key call it. A new key never gets more than its caller has. */
export async function handler(
  event: APIGatewayProxyEventV2WithLambdaAuthorizer<{
    userId: string;
    folder?: string;
    permissions?: McpPermission[];
  }>,
): Promise<APIGatewayProxyStructuredResultV2> {
  const { userId, folder: scope, response: authError } = extractUserId(event);
  if (authError) return authError;
  if (scope) {
    return json(403, { error: "A key limited to a folder cannot manage keys" });
  }
  // Only the MCP server sets permissions; the web app's user holds them all.
  const callerPermissions: readonly McpPermission[] =
    event.requestContext.authorizer?.lambda?.permissions ?? MCP_PERMISSIONS;
  const { method } = event.requestContext.http;

  if (method === "DELETE") {
    return revokeKey(userId, event.pathParameters?.id ?? "");
  }
  if (method === "POST") {
    return createKey(userId, event.body, callerPermissions);
  }

  return json(200, { keys: await listKeys(userId) });
}

/** Creates a named key limited to a folder ("" for all) with the permissions asked for.
 * The key is returned once; only its SHA-256 hash is stored, as the row's sort key. */
async function createKey(
  userId: string,
  rawBody: string | undefined,
  callerPermissions: readonly McpPermission[],
): Promise<APIGatewayProxyStructuredResultV2> {
  let body: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(rawBody || "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      body = parsed as Record<string, unknown>;
    }
  } catch (err) {
    return json(400, { error: `Invalid JSON: ${(err as Error).message}` });
  }
  const name = readName(body.name);
  if ("error" in name) return json(400, { error: name.error });
  const scope = parseFolder(body.folder);
  if ("error" in scope) return json(400, { error: scope.error });
  const permissions = readPermissions(body.permissions, callerPermissions);
  if ("error" in permissions) return json(400, { error: permissions.error });
  if (permissions.permissions.includes("admin") && scope.folder) {
    return json(400, {
      error: "An admin key reaches the whole account, so it has no folder",
    });
  }
  if (
    !permissions.permissions.every((permission) =>
      callerPermissions.includes(permission),
    )
  ) {
    return json(403, {
      error: "A key cannot get a permission the caller does not have",
    });
  }
  if ((await listKeys(userId)).length >= MAX_KEYS) {
    return json(409, {
      error: `An account holds at most ${MAX_KEYS} keys. Revoke one first.`,
      code: "KEY_LIMIT",
    });
  }

  const apiKey = `ckb_${Buffer.from(userId).toString("base64url")}.${randomBytes(32).toString("base64url")}`;
  const id = hashMcpKey(apiKey);
  const createdAt = new Date().toISOString();
  await dynamo.send(
    new PutCommand({
      TableName: AccountsTableName,
      Item: {
        pk: `ACCOUNT#${userId}`,
        sk: `MCP_KEY#${id}`,
        name: name.name,
        folder: scope.folder,
        permissions: permissions.permissions,
        createdAt: createdAt,
      },
    }),
  );

  return json(201, {
    id: id,
    apiKey: apiKey,
    name: name.name,
    folder: scope.folder,
    permissions: permissions.permissions,
    createdAt: createdAt,
  });
}

/** The caller's keys, oldest first, read strongly so a create sees the one just made. */
async function listKeys(userId: string): Promise<McpKey[]> {
  const result = await dynamo.send(
    new QueryCommand({
      TableName: AccountsTableName,
      KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
      ExpressionAttributeValues: {
        ":pk": `ACCOUNT#${userId}`,
        ":prefix": "MCP_KEY",
      },
      ConsistentRead: true,
    }),
  );

  return (result.Items ?? [])
    .map((item) => {
      const isDefault = item.sk === "MCP_KEY";
      return {
        id: isDefault ? DEFAULT_KEY_ID : String(item.sk).slice(8),
        name: isDefault ? "Default key" : String(item.name ?? ""),
        folder: String(item.folder ?? ""),
        permissions: isDefault
          ? [...DEFAULT_MCP_PERMISSIONS]
          : readMcpPermissions(item.permissions),
        createdAt: String(item.createdAt ?? ""),
      };
    })
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** Deletes one key; the next request with it gets 401, since verification reads strongly. */
async function revokeKey(
  userId: string,
  id: string,
): Promise<APIGatewayProxyStructuredResultV2> {
  if (id !== DEFAULT_KEY_ID && !KEY_ID.test(id)) {
    return json(400, { error: "Key id is invalid" });
  }
  try {
    await dynamo.send(
      new DeleteCommand({
        TableName: AccountsTableName,
        Key: {
          pk: `ACCOUNT#${userId}`,
          sk: id === DEFAULT_KEY_ID ? "MCP_KEY" : `MCP_KEY#${id}`,
        },
        ConditionExpression: "attribute_exists(pk)",
      }),
    );
  } catch (error) {
    if (error instanceof ConditionalCheckFailedException) {
      return json(404, { error: "Key not found" });
    }
    throw error;
  }

  return { statusCode: 204 };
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

function readName(value: unknown): { name: string } | { error: string } {
  if (value === undefined || value === null || value === "") {
    return { name: "Agent key" };
  }
  if (typeof value !== "string") return { error: "Name must be a string" };
  const name = value.trim();
  if (!name || name.length > MAX_NAME_LENGTH || /\p{Cc}/u.test(name)) {
    return {
      error: `Name must be 1 to ${MAX_NAME_LENGTH} characters without control characters`,
    };
  }

  return { name: name };
}

/** Reads the permissions asked for, in their fixed order; every key can read. */
function readPermissions(
  value: unknown,
  callerPermissions: readonly McpPermission[],
): { permissions: McpPermission[] } | { error: string } {
  // Left out, a key gets the default as far as its caller holds it, so a narrower admin still succeeds.
  if (value === undefined || value === null) {
    return {
      permissions: DEFAULT_MCP_PERMISSIONS.filter((permission) =>
        callerPermissions.includes(permission),
      ),
    };
  }
  if (
    !Array.isArray(value) ||
    !value.every((permission) =>
      MCP_PERMISSIONS.includes(permission as McpPermission),
    )
  ) {
    return {
      error: `Permissions must be a list of ${MCP_PERMISSIONS.join(", ")}`,
    };
  }

  return {
    permissions: MCP_PERMISSIONS.filter(
      (permission) => permission === "read" || value.includes(permission),
    ),
  };
}
