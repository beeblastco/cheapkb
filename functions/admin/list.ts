import { QueryCommand } from "@aws-sdk/lib-dynamodb";
import type {
  APIGatewayProxyEventV2WithLambdaAuthorizer,
  APIGatewayProxyStructuredResultV2,
} from "aws-lambda";
import { gzipSync } from "node:zlib";
import type { Document, DocumentRow, FolderSummary } from "../types";
import {
  docId,
  dynamo,
  extractUserId,
  getDocumentsById,
  isDocumentInFlight,
  isOwnedInScope,
  parseFolder,
} from "../utils";

const TableName = process.env.TABLE_NAME!;
// An account holds at most 1,000 documents, so one page never needs more.
const MAX_PAGE = 1000;
const GZIP_MIN_BYTES = 2048;
// MCP calls this handler as "ANY /mcp" and reads the body as JSON, so only these compress.
const GZIP_ROUTES = ["GET /documents", "GET /folders"];
// Every row field this file and isDocumentInFlight read; a field left out here reads as missing.
const ROW_FIELDS =
  "pk, gsi2sk, userId, folder, movingTo, filename, title, #status, lastError, retryCount, failedStep, mimeType, tags, authors, #year, createdAt, updatedAt, replacementExpiresAt, countedBytes, chunkCount";

/** GET /documents lists documents newest first (?folder=, ?limit= with ?cursor=, ?since= adding
 * folder counts); GET /folders gives the counts alone, so the tree draws before the list. */
export async function handler(
  event: APIGatewayProxyEventV2WithLambdaAuthorizer<{
    userId: string;
    folder?: string;
  }>,
): Promise<APIGatewayProxyStructuredResultV2> {
  const { userId, folder: scope, response: authError } = extractUserId(event);
  if (authError) return authError;

  const query = event.queryStringParameters ?? {};
  const parsed = parseFolder(query.folder);
  if ("error" in parsed) return badRequest(parsed.error);
  const { folder } = parsed;
  if (!folder.startsWith(scope)) {
    return {
      statusCode: 403,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        error: "This key cannot list outside its folder",
      }),
    };
  }

  if (event.routeKey === "GET /folders") {
    const [items, markers] = await Promise.all([
      listDocuments(userId, folder, scope),
      listMarkers(userId, folder),
    ]);
    return ok(event, { folders: summarize(items, markers, folder) });
  }

  const limit = parseLimit(query.limit);
  if (limit === null) return badRequest(`limit must be 1 to ${MAX_PAGE}`);
  const cursor = parseCursor(query.cursor);
  if (cursor === null) return badRequest("cursor is not valid");
  const since = parseSince(query.since);
  if (since === null) return badRequest("since must be an ISO time");

  const nowMs = Date.now();
  if (limit) {
    const page = await pageDocuments(userId, folder, scope, limit, cursor);
    const documents = page.items.map((doc) => toDocument(doc, nowMs));
    return ok(event, {
      count: documents.length,
      cursor: page.cursor,
      documents: documents,
    });
  }

  const [items, folders] = await Promise.all([
    listDocuments(userId, folder, scope),
    listMarkers(userId, folder),
  ]);
  if (since) {
    // A refresh also gets the folder counts from the same read, so a poll is one request.
    const documents = items
      .filter((doc) => (doc.gsi2sk ?? doc.createdAt ?? "") >= since)
      .map((doc) => toDocument(doc, nowMs));
    return ok(event, {
      count: documents.length,
      documents: documents,
      folders: folders,
      summaries: summarize(items, folders, folder),
    });
  }
  const documents = items.map((doc) => toDocument(doc, nowMs));

  return ok(event, {
    count: documents.length,
    documents: documents,
    folders: folders,
  });
}

/** Keeps rows a folder key may see, rechecked against the table in the index's order. */
async function checkScope(
  rows: DocumentRow[],
  userId: string,
  folder: string,
  scope: string,
): Promise<DocumentRow[]> {
  if (!scope) return rows;
  const checked = await getDocumentsById(
    rows.map((doc) => docId(doc.pk)),
    TableName,
  );

  return rows
    .map((doc) => checked.get(docId(doc.pk)))
    .filter((doc) => isOwnedInScope(doc, userId, scope))
    .filter((doc) => (doc.folder ?? "").startsWith(folder));
}

/** Every document under the folder, newest first. The index lags a move, so a folder key
 * checks each row it would show against the table. */
async function listDocuments(
  userId: string,
  folder: string,
  scope: string,
): Promise<DocumentRow[]> {
  const rows: DocumentRow[] = [];
  let lastKey: Record<string, unknown> | undefined;
  do {
    const page = await dynamo.send(
      new QueryCommand({
        TableName: TableName,
        IndexName: "GSI2",
        KeyConditionExpression: "gsi2pk = :pk",
        ExpressionAttributeNames: { "#status": "status", "#year": "year" },
        ExpressionAttributeValues: { ":pk": `USER#${userId}` },
        ProjectionExpression: ROW_FIELDS,
        ScanIndexForward: false,
        ExclusiveStartKey: lastKey,
      }),
    );
    rows.push(...((page.Items as DocumentRow[] | undefined) ?? []));
    lastKey = page.LastEvaluatedKey;
  } while (lastKey);

  return checkScope(
    rows.filter((doc) => (doc.folder ?? "").startsWith(folder)),
    userId,
    folder,
    scope,
  );
}

/** The empty-folder markers POST /folders made, at or under the prefix. */
async function listMarkers(userId: string, folder: string): Promise<string[]> {
  const markers: string[] = [];
  let lastKey: Record<string, unknown> | undefined;
  do {
    const page = await dynamo.send(
      new QueryCommand({
        TableName: TableName,
        KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
        ExpressionAttributeValues: {
          ":pk": `USER#${userId}`,
          ":prefix": `FOLDER#${folder}`,
        },
        ProjectionExpression: "sk",
        ExclusiveStartKey: lastKey,
      }),
    );
    markers.push(...(page.Items ?? []).map((item) => String(item.sk).slice(7)));
    lastKey = page.LastEvaluatedKey;
  } while (lastKey);

  return markers;
}

/** Up to limit documents under the folder, newest first, after the cursor. A full page returns
 * a cursor to the next one; it is built from the last document, so new uploads never shift it. */
async function pageDocuments(
  userId: string,
  folder: string,
  scope: string,
  limit: number,
  cursor: { at: string; id: string } | undefined,
): Promise<{ cursor: string | null; items: DocumentRow[] }> {
  const rows: DocumentRow[] = [];
  let lastKey: Record<string, unknown> | undefined = cursor
    ? {
        gsi2pk: `USER#${userId}`,
        gsi2sk: cursor.at,
        pk: `DOC#${cursor.id}`,
        sk: "META",
      }
    : undefined;
  do {
    // A folder filters after reading, so it reads whole pages instead of limit rows.
    const page = await dynamo.send(
      new QueryCommand({
        TableName: TableName,
        IndexName: "GSI2",
        KeyConditionExpression: "gsi2pk = :pk",
        ExpressionAttributeNames: { "#status": "status", "#year": "year" },
        ExpressionAttributeValues: { ":pk": `USER#${userId}` },
        ProjectionExpression: ROW_FIELDS,
        ScanIndexForward: false,
        ExclusiveStartKey: lastKey,
        Limit: folder ? undefined : limit - rows.length,
      }),
    );
    const items = (page.Items as DocumentRow[] | undefined) ?? [];
    lastKey = page.LastEvaluatedKey;
    for (const item of items) {
      if (rows.length === limit) break;
      if ((item.folder ?? "").startsWith(folder)) rows.push(item);
    }
  } while (lastKey && rows.length < limit);
  const last = rows.at(-1);

  return {
    cursor:
      rows.length === limit && last
        ? Buffer.from(
            JSON.stringify({
              at: last.gsi2sk ?? last.createdAt,
              id: docId(last.pk),
            }),
          ).toString("base64url")
        : null,
    items: await checkScope(rows, userId, folder, scope),
  };
}

/** Whether the client takes gzip; gzip;q=0 refuses it. */
function acceptsGzip(acceptEncoding = ""): boolean {
  return acceptEncoding.split(",").some((coding) => {
    const [name, quality = ""] = coding
      .split(";")
      .map((part) => part.trim().toLowerCase());
    return name === "gzip" && !/^q=0(\.0*)?$/.test(quality);
  });
}

function badRequest(error: string): APIGatewayProxyStructuredResultV2 {
  return {
    statusCode: 400,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ error: error }),
  };
}

/** A JSON response, gzipped when large because API Gateway HTTP APIs never compress. */
function ok(
  event: Pick<
    APIGatewayProxyEventV2WithLambdaAuthorizer<unknown>,
    "headers" | "routeKey"
  >,
  body: Record<string, unknown>,
): APIGatewayProxyStructuredResultV2 {
  const json = JSON.stringify(body);
  if (
    GZIP_ROUTES.includes(event.routeKey) &&
    acceptsGzip(event.headers["accept-encoding"]) &&
    Buffer.byteLength(json) > GZIP_MIN_BYTES
  ) {
    return {
      statusCode: 200,
      headers: {
        "Content-Type": "application/json",
        "Content-Encoding": "gzip",
        Vary: "Accept-Encoding",
      },
      // Level 1: higher levels cost more Lambda time than the smaller body saves.
      body: gzipSync(json, { level: 1 }).toString("base64"),
      isBase64Encoded: true,
    };
  }

  return {
    statusCode: 200,
    headers: { "Content-Type": "application/json" },
    body: json,
  };
}

/** The cursor a page returned, undefined when absent, or null when it is not one. */
function parseCursor(
  value: string | undefined,
): { at: string; id: string } | undefined | null {
  if (value === undefined) return undefined;
  try {
    const cursor: unknown = JSON.parse(
      Buffer.from(value, "base64url").toString(),
    );
    const { at, id } = (cursor ?? {}) as Record<string, unknown>;
    return typeof at === "string" &&
      typeof id === "string" &&
      at.length <= 64 &&
      /^[\w-]{1,128}$/.test(id)
      ? { at: at, id: id }
      : null;
  } catch {
    return null;
  }
}

/** The page size, 0 when absent, or null when it is not 1 to MAX_PAGE. */
function parseLimit(value: string | undefined): number | null {
  if (value === undefined) return 0;
  const limit = Number(value);

  return /^\d+$/.test(value) && limit >= 1 && limit <= MAX_PAGE ? limit : null;
}

/** The since time, undefined when absent, or null when it is not an ISO time. */
function parseSince(value: string | undefined): string | undefined | null {
  if (value === undefined) return undefined;

  return value.length <= 64 && !Number.isNaN(Date.parse(value)) ? value : null;
}

/** Every folder at or under the prefix with what sits in it and under it, the prefix included.
 * A document being deleted counts nowhere, and a running move counts as done, as the app shows. */
function summarize(
  rows: DocumentRow[],
  markers: string[],
  folder: string,
): FolderSummary[] {
  const byPath = new Map<string, FolderSummary>();
  const entry = (path: string): FolderSummary => {
    const found = byPath.get(path);
    if (found) return found;
    const created = { count: 0, failed: 0, files: 0, indexed: 0, path: path };
    byPath.set(path, created);
    return created;
  };
  entry(folder);
  for (const marker of markers) {
    for (const path of withAncestors(marker, folder)) entry(path);
  }
  for (const doc of rows) {
    const placed = doc.movingTo ?? doc.folder ?? "";
    if (doc.status === "DELETING" || !placed.startsWith(folder)) continue;
    entry(placed).files += 1;
    for (const path of withAncestors(placed, folder)) {
      const summary = entry(path);
      summary.count += 1;
      if (doc.status === "EMBEDDED") summary.indexed += 1;
      if (doc.status === "FAILED") summary.failed += 1;
    }
  }

  return [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
}

function toDocument(doc: DocumentRow, nowMs: number): Document {
  return {
    documentId: docId(doc.pk),
    filename: doc.filename,
    folder: doc.folder ?? "",
    movingTo: doc.movingTo ?? null,
    title: doc.title,
    status: doc.status,
    userId: doc.userId,
    lastError: doc.lastError ?? null,
    retryCount: doc.retryCount ?? 0,
    failedStep: doc.failedStep ?? null,
    mimeType: doc.mimeType,
    tags: doc.tags ?? null,
    authors: doc.authors ?? null,
    year: doc.year ?? null,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    inFlight: isDocumentInFlight(doc, nowMs),
    sizeBytes: doc.countedBytes ?? null,
    chunkCount: doc.chunkCount ?? null,
  };
}

/** A path and every folder above it down to the prefix: "a/", "a/b/" for "a/b/" under "". */
function withAncestors(path: string, prefix: string): string[] {
  const names = path.split("/").slice(0, -1);

  return [
    prefix,
    ...names
      .map((_, index) => `${names.slice(0, index + 1).join("/")}/`)
      .filter((ancestor) => ancestor.startsWith(prefix) && ancestor !== prefix),
  ];
}
