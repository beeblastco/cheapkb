import { GetCommand } from "@aws-sdk/lib-dynamodb";
import {
  type CallToolResult,
  createMcpHandler,
  McpServer,
} from "@modelcontextprotocol/server";
import type {
  APIGatewayProxyEventV2,
  APIGatewayProxyStructuredResultV2,
} from "aws-lambda";
import { createHash } from "node:crypto";
import { z } from "zod";
import { handler as accountHandler } from "../admin/account";
import { handler as deleteHandler } from "../admin/delete";
import { handler as foldersHandler } from "../admin/folders";
import { handler as getHandler } from "../admin/get";
import { handler as listHandler } from "../admin/list";
import { handler as reindexHandler } from "../admin/reindex";
import { handler as resetHandler } from "../admin/reset";
import { handler as updateHandler } from "../admin/update";
import { handler as uploadHandler } from "../admin/upload";
import { handler as usageHandler } from "../admin/usage";
import { handler as queryHandler } from "../query/index";
import { handler as createTagHandler } from "../tags/create";
import { handler as deleteTagHandler } from "../tags/delete";
import { handler as listTagsHandler } from "../tags/list";
import { handler as updateTagHandler } from "../tags/update";
import {
  DEFAULT_MCP_PERMISSIONS,
  MCP_PERMISSIONS,
  type McpPermission,
  TAG_COLORS,
} from "../types";
import {
  dynamo,
  hashMcpKey,
  MAX_IMAGE_UPLOAD_BYTES,
  MAX_TITLE_LENGTH,
  MAX_UPLOAD_BYTES,
  parseFolder,
  readMcpPermissions,
} from "../utils";
import { handler as keyHandler } from "./key";

const AccountsTableName = process.env.ACCOUNTS_TABLE_NAME!;
const BASE64 = /^[A-Za-z0-9+/\s]+={0,2}\s*$/;
const MIME_TYPES = [
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
  "text/markdown",
  "text/plain",
] as const;
const DESTRUCTIVE = {
  readOnlyHint: false,
  destructiveHint: true,
  openWorldHint: false,
};
const READ_ONLY = { readOnlyHint: true, openWorldHint: false };
const WRITE = {
  readOnlyHint: false,
  destructiveHint: false,
  openWorldHint: false,
};
const DOCUMENT_FIELDS = {
  filename: z.string().describe('File name with extension, e.g. "notes.md"'),
  mimeType: z.enum(MIME_TYPES),
  folder: z
    .string()
    .optional()
    .describe(
      'Folder path such as "projects/acme"; the top level, or the key\'s folder, by default',
    ),
  title: z.string().optional(),
  tags: z.array(z.string()).optional(),
  authors: z.array(z.string().max(100)).max(20).optional(),
  year: z
    .number()
    .int()
    .min(1000)
    .max(9999)
    .optional()
    .describe("Publication year"),
};

// The user, folder ("" for all) and permissions of the MCP key a request carries.
type Caller = {
  userId: string;
  folder: string;
  permissions: McpPermission[];
};

// Built once per container; each request gets a fresh server for the key in its authInfo.
const mcp = createMcpHandler(
  ({ authInfo }) => {
    const event = authInfo?.extra?.event as APIGatewayProxyEventV2 | undefined;
    const caller = authInfo?.extra?.caller as Caller | undefined;
    if (!event || !caller) throw new Error("MCP request without a user");

    return createServer(event, caller);
  },
  // Only MCP 2026-07-28: stateless by design, so there is no 2025 session fallback.
  { legacy: "reject", responseMode: "json" },
);

/** ANY /mcp: stateless MCP 2026-07-28, authenticated by the caller's MCP key.
 * Tools run the matching API handler, so every limit, ownership check and charge still applies. */
export async function handler(
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyStructuredResultV2> {
  const authorization = event.headers.authorization ?? "";
  const caller = await verifyMcpKey(
    /^bearer /i.test(authorization) ? authorization.slice(7).trim() : "",
  );
  if (!caller) {
    return {
      statusCode: 401,
      headers: {
        "Content-Type": "application/json",
        "WWW-Authenticate": 'Bearer error="invalid_token"',
      },
      body: JSON.stringify({ error: "Invalid or missing MCP key" }),
    };
  }
  // A listen stream never ends, and a buffered Lambda would hold it until timeout.
  if (event.headers["mcp-method"] === "subscriptions/listen") {
    return {
      statusCode: 405,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ error: "subscriptions/listen is not supported" }),
    };
  }

  const response = await mcp.fetch(
    new Request(`https://${event.requestContext.domainName}${event.rawPath}`, {
      method: event.requestContext.http.method,
      headers: Object.entries(event.headers).flatMap(([name, value]) =>
        value === undefined ? [] : [[name, value]],
      ),
      body:
        event.body === undefined
          ? undefined
          : Buffer.from(event.body, event.isBase64Encoded ? "base64" : "utf8"),
    }),
    {
      authInfo: {
        token: "",
        clientId: caller.userId,
        scopes: caller.permissions,
        extra: {
          caller: caller,
          event: {
            ...event,
            headers: { ...event.headers, authorization: undefined },
          },
        },
      },
    },
  );
  const body = await response.text();

  return {
    statusCode: response.status,
    headers: Object.fromEntries(response.headers),
    body: body,
  };
}

/** Checks the bytes, then creates the document through the upload handler, so caps, rate limit
 * and usage apply, and posts them to its S3 form; the S3 event starts indexing as for the web app. */
async function addDocument(
  event: APIGatewayProxyEventV2,
  caller: Caller,
  args: {
    filename: string;
    mimeType: string;
    content: string;
    folder: string;
    title?: string;
    tags?: string[];
    authors?: string[];
    year?: number;
  },
): Promise<APIGatewayProxyStructuredResultV2> {
  const { content, ...metadata } = args;
  const isText = args.mimeType.startsWith("text/");
  const bytes = Buffer.from(content, isText ? "utf8" : "base64");
  const maxBytes = args.mimeType.startsWith("image/")
    ? MAX_IMAGE_UPLOAD_BYTES
    : MAX_UPLOAD_BYTES;
  // Checked before the upload handler reserves the name, which a rejected file would block.
  if (bytes.length === 0 || (!isText && !BASE64.test(content))) {
    return {
      statusCode: 400,
      body: JSON.stringify({
        error: isText ? "content is empty" : "content must be base64",
      }),
    };
  }
  if (bytes.length > maxBytes) {
    return {
      statusCode: 413,
      body: JSON.stringify({
        error: `File is over the ${maxBytes} byte limit`,
      }),
    };
  }
  // The hash lets the upload handler refuse bytes the user already stored.
  const created = await createUpload(event, caller, {
    ...metadata,
    contentSha256: createHash("sha256").update(bytes).digest("hex"),
  });
  if ((created.statusCode ?? 500) >= 400) return created;
  const { documentId, uploadUrl, uploadFields } = JSON.parse(
    created.body ?? "{}",
  ) as {
    documentId: string;
    uploadUrl: string;
    uploadFields: Record<string, string>;
  };
  const form = new FormData();
  for (const [key, value] of Object.entries(uploadFields)) {
    form.append(key, value);
  }
  form.append("file", new Blob([bytes], { type: args.mimeType }));
  const stored = await fetch(uploadUrl, { method: "POST", body: form });
  if (!stored.ok) {
    return {
      statusCode: 502,
      body: JSON.stringify({
        error:
          "Storage rejected the file. Delete this document before adding it again.",
        documentId: documentId,
      }),
    };
  }

  return {
    statusCode: 202,
    body: JSON.stringify({ documentId: documentId, status: "UPLOADED" }),
  };
}

/** Creates the document and its S3 upload form through the upload handler. A folder key learns
 * only that refused bytes are stored, never where or as what. */
async function createUpload(
  event: APIGatewayProxyEventV2,
  caller: Caller,
  body: Record<string, unknown>,
): Promise<APIGatewayProxyStructuredResultV2> {
  const created = await uploadHandler(
    withUser(event, caller, { body: JSON.stringify(body) }),
  );
  const refused = JSON.parse(created.body ?? "{}") as {
    code?: string;
    folder?: string;
  };
  if (
    refused.code === "DUPLICATE_CONTENT" &&
    !(refused.folder ?? "").startsWith(caller.folder)
  ) {
    return {
      statusCode: 409,
      body: JSON.stringify({
        error: "This file is already stored outside this key's folder",
        code: "DUPLICATE_CONTENT",
      }),
    };
  }

  return created;
}

/** Returns the user, folder ("" for all) and permissions of a well-formed, current MCP key, or
 * null. A key is ckb_<base64url user id>.<secret>; a revoked key no longer has its row. */
async function verifyMcpKey(apiKey: string): Promise<Caller | null> {
  const match = /^ckb_([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]{43}$/.exec(apiKey);
  if (!match) return null;
  const userId = Buffer.from(match[1], "base64url").toString();
  const keyHash = hashMcpKey(apiKey);
  // A revoke must apply to the very next call, so both reads are strong.
  const named = await dynamo.send(
    new GetCommand({
      TableName: AccountsTableName,
      Key: { pk: `ACCOUNT#${userId}`, sk: `MCP_KEY#${keyHash}` },
      ConsistentRead: true,
    }),
  );
  if (named.Item) {
    return {
      userId: userId,
      folder: String(named.Item.folder ?? ""),
      permissions: readMcpPermissions(named.Item.permissions),
    };
  }
  // A key made before named keys sits in the account's single MCP_KEY row.
  const legacy = await dynamo.send(
    new GetCommand({
      TableName: AccountsTableName,
      Key: { pk: `ACCOUNT#${userId}`, sk: "MCP_KEY" },
      ConsistentRead: true,
    }),
  );

  return legacy.Item?.keyHash === keyHash
    ? {
        userId: userId,
        folder: String(legacy.Item.folder ?? ""),
        permissions: [...DEFAULT_MCP_PERMISSIONS],
      }
    : null;
}

/** Builds the per-request server for the key: the tools its permissions allow. Tags, usage,
 * account, keys and deleting all data span the whole account, so a folder key gets none. */
function createServer(
  event: APIGatewayProxyEventV2,
  caller: Caller,
): McpServer {
  const server = new McpServer({ name: "cheapkb", version: "1.0.0" });
  const can = (permission: McpPermission): boolean =>
    caller.permissions.includes(permission);
  const wholeAccount = !caller.folder;
  registerReadTools(server, event, caller);
  if (can("write")) registerWriteTools(server, event, caller);
  if (can("delete")) registerDeleteTools(server, event, caller);
  if (wholeAccount) registerAccountTools(server, event, caller);
  if (wholeAccount && can("admin")) registerAdminTools(server, event, caller);

  return server;
}

/** Tags, usage and account details, for a key that reaches the whole account. */
function registerAccountTools(
  server: McpServer,
  event: APIGatewayProxyEventV2,
  caller: Caller,
): void {
  server.registerTool(
    "list_tags",
    {
      title: "List tags",
      description: "List the user's tags with their colors.",
      inputSchema: z.object({}),
      annotations: READ_ONLY,
    },
    async () =>
      toToolResult(await listTagsHandler(withUser(event, caller, {}))),
  );
  server.registerTool(
    "get_usage",
    {
      title: "Get usage",
      description:
        "This month's usage: spend against the plan allowance, storage, and the reset date.",
      inputSchema: z.object({}),
      annotations: READ_ONLY,
    },
    async () => toToolResult(await usageHandler(withUser(event, caller, {}))),
  );
  server.registerTool(
    "get_account",
    {
      title: "Get account",
      description: "The account's plan, monthly allowance and stored bytes.",
      inputSchema: z.object({}),
      annotations: READ_ONLY,
    },
    async () => toToolResult(await accountHandler(withUser(event, caller, {}))),
  );
  if (caller.permissions.includes("write")) {
    server.registerTool(
      "create_tag",
      {
        title: "Create tag",
        description:
          "Create a tag, or return the existing one with that name. Tags on documents are set with update_document.",
        inputSchema: z.object({
          name: z.string(),
          color: z.enum(TAG_COLORS).optional(),
        }),
        annotations: WRITE,
      },
      async (args) =>
        toToolResult(
          await createTagHandler(
            withUser(event, caller, { body: JSON.stringify(args) }),
          ),
        ),
    );
    server.registerTool(
      "update_tag",
      {
        title: "Update tag color",
        description: "Change a tag's color.",
        inputSchema: z.object({
          name: z.string(),
          color: z.enum(TAG_COLORS),
        }),
        annotations: WRITE,
      },
      async ({ name, color }) =>
        toToolResult(
          await updateTagHandler(
            withUser(event, caller, {
              pathParameters: { name: encodeURIComponent(name) },
              body: JSON.stringify({ color: color }),
            }),
          ),
        ),
    );
  }
  if (caller.permissions.includes("delete")) {
    server.registerTool(
      "delete_tag",
      {
        title: "Delete tag",
        description:
          "Delete a tag from the user's tag list. Documents keep their tags until retagged.",
        inputSchema: z.object({ name: z.string() }),
        annotations: DESTRUCTIVE,
      },
      async ({ name }) =>
        toToolResult(
          await deleteTagHandler(
            withUser(event, caller, {
              pathParameters: { name: encodeURIComponent(name) },
            }),
          ),
        ),
    );
  }
}

/** Keys, for an admin key, which always reaches the whole account, and deleting all data when
 * it also has delete. */
function registerAdminTools(
  server: McpServer,
  event: APIGatewayProxyEventV2,
  caller: Caller,
): void {
  server.registerTool(
    "list_keys",
    {
      title: "List MCP keys",
      description:
        "List the account's MCP keys with their id, name, folder, permissions and creation date. The keys themselves are never shown again.",
      inputSchema: z.object({}),
      annotations: READ_ONLY,
    },
    async () =>
      toToolResult(
        await keyHandler(withUser(event, caller, { method: "GET" })),
      ),
  );
  server.registerTool(
    "create_key",
    {
      title: "Create MCP key",
      description:
        "Create an MCP key for another agent. The key is returned once. It can never get a permission this key lacks, and an admin key cannot be limited to a folder. At most 20 keys per account.",
      inputSchema: z.object({
        name: z
          .string()
          .max(60)
          .optional()
          .describe("Label, e.g. the agent's name"),
        folder: z
          .string()
          .optional()
          .describe(
            'Limit the key to this folder and below, e.g. "projects/acme"; every folder by default',
          ),
        permissions: z
          .array(z.enum(MCP_PERMISSIONS))
          .optional()
          .describe(
            "What the key may do; read, write and delete by default, as far as this key has them. Every key can read",
          ),
      }),
      annotations: WRITE,
    },
    async (args) =>
      toToolResult(
        await keyHandler(
          withUser(event, caller, {
            method: "POST",
            body: JSON.stringify(args),
          }),
        ),
      ),
  );
  server.registerTool(
    "revoke_key",
    {
      title: "Revoke MCP key",
      description:
        "Revoke an MCP key by its id from list_keys. Agents using it get 401 from the next call, including this one if it revokes itself.",
      inputSchema: z.object({
        id: z.string().describe("Key id from list_keys"),
      }),
      annotations: DESTRUCTIVE,
    },
    async ({ id }) =>
      toToolResult(
        await keyHandler(
          withUser(event, caller, {
            method: "DELETE",
            pathParameters: { id: id },
          }),
        ),
      ),
  );
  // Admin alone manages keys; wiping the account also takes the delete permission.
  if (!caller.permissions.includes("delete")) return;
  server.registerTool(
    "delete_all_data",
    {
      title: "Delete all data",
      description:
        'Permanently delete every document, image, folder and tag in the account and reset storage to 0. MCP keys and usage already spent stay. Cannot be undone. Pass confirm: "delete all data".',
      inputSchema: z.object({ confirm: z.literal("delete all data") }),
      annotations: DESTRUCTIVE,
    },
    async () =>
      toToolResult(
        await resetHandler(withUser(event, caller, { method: "DELETE" })),
      ),
  );
}

/** Deleting documents and folders, for a key with the delete permission. */
function registerDeleteTools(
  server: McpServer,
  event: APIGatewayProxyEventV2,
  caller: Caller,
): void {
  server.registerTool(
    "delete_document",
    {
      title: "Delete document",
      description:
        "Permanently delete a document with its file, search data and vectors.",
      inputSchema: z.object({
        documentId: z.string().describe("Document id"),
      }),
      annotations: DESTRUCTIVE,
    },
    async ({ documentId }) =>
      toToolResult(
        await deleteHandler(
          withUser(event, caller, { pathParameters: { id: documentId } }),
        ),
      ),
  );
  server.registerTool(
    "delete_folder",
    {
      title: "Delete folder",
      description:
        "Permanently delete a folder with every document and subfolder in it. Deletion finishes in the background. A key limited to a folder cannot delete that folder itself.",
      inputSchema: z.object({
        path: z.string().describe('Folder path, e.g. "projects/acme"'),
      }),
      annotations: DESTRUCTIVE,
    },
    async ({ path }) =>
      toToolResult(
        await foldersHandler(
          withUser(event, caller, {
            method: "DELETE",
            queryStringParameters: { path: path },
          }),
        ),
      ),
  );
}

/** Search, list and read, which every key has. */
function registerReadTools(
  server: McpServer,
  event: APIGatewayProxyEventV2,
  caller: Caller,
): void {
  server.registerTool(
    "search",
    {
      title: "Search documents",
      description:
        "Semantic search over the user's cheapkb documents and images by text, by an image, or by both together. Returns ranked chunks with their text, document id and title.",
      inputSchema: z.object({
        query: z
          .string()
          .optional()
          .describe("Natural-language search text; required without an image"),
        image: z
          .string()
          .optional()
          .describe(
            'Image to search with, as a data URI such as "data:image/png;base64,...". JPEG, PNG, WebP or GIF, up to about 4 MB',
          ),
        topK: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("Number of results, 10 by default"),
        filters: z
          .record(z.string(), z.unknown())
          .optional()
          .describe(
            'Metadata filters on authors, documentId, folder, mimeType, modality, tags, title or year, e.g. {"tags": {"$in": ["work"]}}. {"folder": {"$startsWith": "projects/acme/"}} searches one folder and its subfolders. {"modality": "image"} returns only images and {"modality": "text"} only document text',
          ),
      }),
      annotations: READ_ONLY,
    },
    async (args) =>
      toToolResult(
        await queryHandler(
          withUser(event, caller, { body: JSON.stringify(args) }),
        ),
      ),
  );
  server.registerTool(
    "list_documents",
    {
      title: "List documents",
      description:
        "List every document in the user's cheapkb with its id, folder, title, status, tags and dates, and the empty folders.",
      inputSchema: z.object({
        folder: z
          .string()
          .optional()
          .describe(
            'Only this folder and its subfolders, e.g. "projects/acme"',
          ),
      }),
      annotations: READ_ONLY,
    },
    async (args) => {
      const folder = resolveFolder(args.folder, caller.folder);
      if ("error" in folder) return toolError(folder.error);
      return toToolResult(
        await listHandler(
          withUser(event, caller, {
            queryStringParameters: { folder: folder.folder },
          }),
        ),
      );
    },
  );
  server.registerTool(
    "get_document",
    {
      title: "Get document",
      description:
        "Get one cheapkb document's metadata and the status of its chunks.",
      inputSchema: z.object({
        documentId: z.string().describe("Document id"),
      }),
      annotations: READ_ONLY,
    },
    async ({ documentId }) =>
      toToolResult(
        await getHandler(
          withUser(event, caller, { pathParameters: { id: documentId } }),
        ),
      ),
  );
  server.registerTool(
    "get_document_text",
    {
      title: "Get document text",
      description:
        'Get one document\'s extracted text in slices. format "formatted" (the default) is the Markdown or page text CheapKB indexed: Word files keep their headings, lists, tables, comments and color marks. format "raw" is the same words as plain text, with that Markdown structure removed for Word and Markdown documents; other types already store plain text. Images have no text. Page through a long document with offsetChars and limitChars (default 100000, at most 1000000); the result carries totalChars and nextOffsetChars, null at the end.',
      inputSchema: z.object({
        documentId: z.string().describe("Document id"),
        format: z
          .enum(["formatted", "raw"])
          .optional()
          .describe(
            'Text to return: "formatted" Markdown as indexed, or "raw" plain text',
          ),
        offsetChars: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Character offset to start at, 0 by default"),
        limitChars: z
          .number()
          .int()
          .min(1)
          .max(1000000)
          .optional()
          .describe("Maximum characters to return, 100000 by default"),
      }),
      annotations: READ_ONLY,
    },
    async ({ documentId, format, offsetChars, limitChars }) =>
      toToolResult(
        await getHandler(
          withUser(event, caller, {
            pathParameters: { id: documentId },
            queryStringParameters: {
              text: format ?? "formatted",
              ...(offsetChars === undefined
                ? {}
                : { offset: String(offsetChars) }),
              ...(limitChars === undefined
                ? {}
                : { limit: String(limitChars) }),
            },
          }),
        ),
      ),
  );
}

/** Adding, editing and moving documents and folders, for a key with the write permission. */
function registerWriteTools(
  server: McpServer,
  event: APIGatewayProxyEventV2,
  caller: Caller,
): void {
  server.registerTool(
    "add_document",
    {
      title: "Add document",
      description:
        "Add a file to the user's cheapkb. Text and Markdown go in as-is; PDF, Word (.docx) and images as base64. Up to about 4 MB per file; use create_upload for larger files. A file with the same name and type in the same folder replaces the old one; the same content anywhere else is refused with the id and folder of the document that already holds it. Indexing runs in the background; check it with get_document.",
      inputSchema: z.object({
        ...DOCUMENT_FIELDS,
        content: z
          .string()
          .describe("UTF-8 text for text/*, base64 for PDF, Word and images"),
      }),
      // A file with the same name and type in the same folder replaces the old one.
      annotations: DESTRUCTIVE,
    },
    async (args) => {
      const folder = resolveFolder(args.folder, caller.folder);
      if ("error" in folder) return toolError(folder.error);
      return toToolResult(
        await addDocument(event, caller, { ...args, folder: folder.folder }),
      );
    },
  );
  server.registerTool(
    "create_upload",
    {
      title: "Create upload",
      description:
        'Start adding a file of any size the web app takes, for an agent that can send HTTP requests. Returns documentId, uploadUrl and uploadFields: POST multipart/form-data to uploadUrl with every uploadFields entry, then the file as the last field named "file", within 15 minutes. Replacing and duplicate rules are those of add_document. Indexing starts when the file lands; check it with get_document.',
      inputSchema: z.object({
        ...DOCUMENT_FIELDS,
        contentSha256: z
          .string()
          .regex(/^[0-9a-f]{64}$/)
          .optional()
          .describe(
            "Hex SHA-256 of the file. Refuses content already stored, and storage then rejects any other bytes",
          ),
      }),
      annotations: DESTRUCTIVE,
    },
    async (args) => {
      const folder = resolveFolder(args.folder, caller.folder);
      if ("error" in folder) return toolError(folder.error);
      return toToolResult(
        await createUpload(event, caller, { ...args, folder: folder.folder }),
      );
    },
  );
  server.registerTool(
    "update_document",
    {
      title: "Update document",
      description:
        "Replace a document's tags, move it to another folder, or both. Pass the full tag list; an empty list clears them. To move many documents at once use move_documents.",
      inputSchema: z.object({
        documentId: z.string().describe("Document id"),
        tags: z.array(z.string()).optional(),
        folder: z
          .string()
          .optional()
          .describe(
            'Folder to move it to, e.g. "projects/acme"; "" is the top level',
          ),
      }),
      annotations: DESTRUCTIVE,
    },
    async ({ documentId, tags, folder }) =>
      toToolResult(
        await updateHandler(
          withUser(event, caller, {
            pathParameters: { id: documentId },
            body: JSON.stringify({ tags: tags, folder: folder }),
          }),
        ),
      ),
  );
  server.registerTool(
    "rename_document",
    {
      title: "Rename document",
      description:
        "Change a document's title, which search results show. The file name stays the same.",
      inputSchema: z.object({
        documentId: z.string().describe("Document id"),
        title: z.string().trim().min(1).max(MAX_TITLE_LENGTH),
      }),
      annotations: WRITE,
    },
    async ({ documentId, title }) =>
      toToolResult(
        await updateHandler(
          withUser(event, caller, {
            pathParameters: { id: documentId },
            body: JSON.stringify({ title: title }),
          }),
        ),
      ),
  );
  server.registerTool(
    "reindex_document",
    {
      title: "Reindex document",
      description:
        "Restart indexing for a failed or stuck document from its last good step.",
      inputSchema: z.object({
        documentId: z.string().describe("Document id"),
      }),
      annotations: WRITE,
    },
    async ({ documentId }) =>
      toToolResult(
        await reindexHandler(
          withUser(event, caller, { pathParameters: { id: documentId } }),
        ),
      ),
  );
  server.registerTool(
    "create_folder",
    {
      title: "Create folder",
      description:
        "Create an empty folder. Folders are paths like S3 prefixes, so adding or moving a document into a path also creates it.",
      inputSchema: z.object({
        path: z.string().describe('Folder path, e.g. "projects/acme"'),
      }),
      annotations: WRITE,
    },
    async ({ path }) =>
      toToolResult(
        await foldersHandler(
          withUser(event, caller, {
            method: "POST",
            body: JSON.stringify({ path: path }),
          }),
        ),
      ),
  );
  server.registerTool(
    "move_documents",
    {
      title: "Move documents",
      description:
        "Move up to 1000 documents into one folder, keeping their embeddings. The whole move is refused when the folder already holds a file with the same name and type. Moves finish in the background; list_documents shows movingTo until each lands. Documents the key cannot reach are skipped.",
      inputSchema: z.object({
        documentIds: z.array(z.string()).min(1).max(1000),
        to: z
          .string()
          .describe('Folder path, e.g. "projects/acme"; "" is the top level'),
      }),
      annotations: WRITE,
    },
    async ({ documentIds, to }) =>
      toToolResult(
        await foldersHandler(
          withUser(event, caller, {
            method: "PATCH",
            body: JSON.stringify({ documentIds: documentIds, to: to }),
          }),
        ),
      ),
  );
  server.registerTool(
    "move_folder",
    {
      title: "Move or rename folder",
      description:
        'Move or rename a folder with everything under it, keeping embeddings: from "projects/acme" to "clients/acme". Moves finish in the background. A key limited to a folder cannot move that folder itself.',
      inputSchema: z.object({
        from: z.string().describe("Current folder path"),
        to: z.string().describe("New folder path"),
      }),
      annotations: WRITE,
    },
    async ({ from, to }) =>
      toToolResult(
        await foldersHandler(
          withUser(event, caller, {
            method: "PATCH",
            body: JSON.stringify({ from: from, to: to }),
          }),
        ),
      ),
  );
}

/** Picks the folder a tool works in: the one asked for, else the key's own. A folder outside
 * the key's is refused. */
function resolveFolder(
  requested: string | undefined,
  scope: string,
): { folder: string } | { error: string } {
  const parsed =
    requested === undefined ? { folder: scope } : parseFolder(requested);
  if ("error" in parsed) return parsed;
  if (!parsed.folder.startsWith(scope)) {
    return { error: `This key only reaches folder "${scope.slice(0, -1)}"` };
  }

  return parsed;
}

function toolError(message: string): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify({ error: message }) }],
    isError: true,
  };
}

/** Wraps an API handler response as an MCP tool result, an error for 4xx and 5xx. */
function toToolResult(
  response: APIGatewayProxyStructuredResultV2,
): CallToolResult {
  return {
    // A 204 has no body, so the status stands in for it.
    content: [
      {
        type: "text",
        text: response.body || JSON.stringify({ status: response.statusCode }),
      },
    ],
    isError: (response.statusCode ?? 200) >= 400,
  };
}

/** The incoming event as the API handlers see it behind the Shoo authorizer, with the HTTP
 * method of the route the tool stands for. */
function withUser(
  event: APIGatewayProxyEventV2,
  caller: Caller,
  input: Pick<
    APIGatewayProxyEventV2,
    "body" | "pathParameters" | "queryStringParameters"
  > & { method?: string },
): Parameters<typeof keyHandler>[0] {
  const { method, ...request } = input;
  // The /mcp request's own query string never reaches a handler.
  return {
    ...event,
    pathParameters: {},
    queryStringParameters: {},
    ...request,
    requestContext: {
      ...event.requestContext,
      http: {
        ...event.requestContext.http,
        method: method ?? event.requestContext.http.method,
      },
      // Each handler holds a folder key to its folder on the same read it acts on.
      authorizer: {
        lambda: {
          userId: caller.userId,
          folder: caller.folder,
          permissions: caller.permissions,
        },
      },
    },
  };
}
