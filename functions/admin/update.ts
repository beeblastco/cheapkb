import {
  ConditionalCheckFailedException,
  TransactionCanceledException,
} from "@aws-sdk/client-dynamodb";
import {
  DeleteVectorsCommand,
  S3VectorsClient,
} from "@aws-sdk/client-s3vectors";
import {
  GetCommand,
  TransactWriteCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import type {
  APIGatewayProxyEventV2WithLambdaAuthorizer,
  APIGatewayProxyStructuredResultV2,
} from "aws-lambda";
import type { ChunkItem, DocumentRow } from "../types";
import {
  checkRateLimit,
  checkUsageLimit,
  chunkId,
  createDedupeKey,
  docId,
  dynamo,
  extractUserId,
  isOwnedInScope,
  getDocument,
  isShortStringArray,
  listDocumentChunkItems,
  MAX_METADATA_BYTES,
  MAX_TITLE_LENGTH,
  metadataBytes,
  normalizeTags,
  parseFolder,
  rewriteDocumentVectors,
} from "../utils";

const vectors = new S3VectorsClient({});
const TableName = process.env.TABLE_NAME!;
const AccountsTableName = process.env.ACCOUNTS_TABLE_NAME!;
const RateLimitsTableName = process.env.RATE_LIMITS_TABLE_NAME!;
const VectorBucketName = process.env.VECTOR_BUCKET_NAME!;
const VectorIndexName = process.env.VECTOR_INDEX_NAME!;

// A running pipeline copies tags into vectors itself and overwrites the lease
// status, so only settled documents can be retagged.
const EDITABLE_STATUSES = new Set(["EMBEDDED", "FAILED"]);
const UPDATING_STATUS = "UPDATING";
// A handler killed mid-propagation cannot release its lease, so an abandoned one must
// expire or the document stays uneditable. PATCH times out at 60s, the move worker at 300s.
const LEASE_TTL_MS = 5 * 60 * 1000;
// Matches the ingest adapter's grace for a POST that started just before its form
// expired, so no edit can race a replacement that may still land.
const REPLACEMENT_GRACE_MS = 15 * 60 * 1000;
// DeleteVectors accepts up to 500 keys per call.
const VECTOR_DELETE_BATCH = 500;

interface Lease {
  restoreTo: string;
  heldSince: string;
}

interface Edit {
  folder: string;
  tags: string[] | null;
  title: string | null;
}

/** PATCH /documents/{id}: renames an owned document, replaces its tags, moves it to another
 * folder, or any of these at once, in META and its vectors. */
export async function handler(
  event: APIGatewayProxyEventV2WithLambdaAuthorizer<{
    userId: string;
    folder?: string;
  }>,
): Promise<APIGatewayProxyStructuredResultV2> {
  const { userId, folder: scope, response: authError } = extractUserId(event);
  if (authError) return authError;

  // Each edit rewrites every vector, so edits are rate limited.
  const { allowed } = await checkRateLimit(
    userId,
    RateLimitsTableName,
    "UPDATE",
    20,
    20,
  );
  if (!allowed) {
    return json(429, { error: "Rate limit exceeded. Try again later." });
  }

  const { allowed: usageAllowed } = await checkUsageLimit(
    userId,
    AccountsTableName,
  );
  if (!usageAllowed) {
    return json(429, {
      error: "Monthly usage allowance reached. Upgrade to continue.",
    });
  }

  const documentId = event.pathParameters?.id;
  if (!documentId) return json(400, { error: "Document ID is required" });

  if (!event.body) return json(400, { error: "Request body is required" });
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(event.body) as Record<string, unknown>;
  } catch (err) {
    return json(400, { error: `Invalid JSON: ${(err as Error).message}` });
  }

  const validationError = validateBody(body);
  if (validationError) return json(400, { error: validationError });

  // The lease is taken on this read's revision, so a move after it makes the edit fail.
  const document = await getDocument(documentId, dynamo, TableName);
  if (!isOwnedInScope(document, userId, scope)) {
    return json(404, { error: "Document not found" });
  }

  // The queued move would land after this one and undo it.
  if (body.folder !== undefined && document.movingTo !== undefined) {
    return json(409, {
      error: "This document is moving; try again when it finishes",
    });
  }
  const edit = requestedEdit(body, document);
  const { folder, tags, title } = edit;
  if (!folder.startsWith(scope)) {
    return json(403, {
      error: "This key cannot move documents out of its folder",
    });
  }
  // Only an edit that grows the metadata is held to the budget, so documents
  // stored before it can still be retagged or cleared.
  const nextBytes = metadataBytes(title, tags, document.authors);
  if (
    nextBytes > MAX_METADATA_BYTES &&
    nextBytes > metadataBytes(document.title, document.tags, document.authors)
  ) {
    return json(400, {
      error: `Title, tags and authors together must be ${MAX_METADATA_BYTES} bytes or fewer`,
    });
  }

  // A repeated rename or retag must not spend an edit rewriting every vector.
  if (JSON.stringify(edit) === JSON.stringify(storedEdit(document))) {
    return json(200, {
      documentId: documentId,
      title: title,
      tags: tags,
      folder: folder,
      updatedVectors: 0,
      updatedAt: document.updatedAt,
    });
  }

  return editDocument(document, edit);
}

/** Sets a document's title, tags and folder in META, its file-name row and every vector,
 * under the edit lease; a field left out keeps the row's value. The PATCH handler and the
 * folder move worker share it; a 409 with code NAME_TAKEN means the folder already holds a
 * file with this name and type. */
export async function editDocument(
  document: DocumentRow,
  changes: Partial<Edit>,
  movingTo?: string,
): Promise<APIGatewayProxyStructuredResultV2> {
  const edit: Edit = { ...storedEdit(document), ...changes };
  const { folder, tags, title } = edit;
  const documentId = docId(document.pk);
  if (!EDITABLE_STATUSES.has(document.status) && !isLeaseExpired(document)) {
    return json(409, {
      error: `Cannot edit metadata while the document is ${document.status}`,
    });
  }

  if (
    Date.parse(document.replacementExpiresAt ?? "") + REPLACEMENT_GRACE_MS >
    Date.now()
  ) {
    return json(409, {
      error: "A replacement upload is pending; try again once it finishes",
    });
  }

  const move = moveKeys(document, folder);
  if (move && !document.filename) {
    return json(409, {
      error: "Upload this document again to move it",
      code: "NOT_MOVABLE",
    });
  }
  // Checked before the lease, so a taken name costs no vector writes; the move's transaction
  // checks it again. An expired lease skips it, so the refusal puts back a dead edit's vectors.
  if (
    move &&
    document.status !== UPDATING_STATUS &&
    (await isNameTaken(document, move.to))
  ) {
    return nameTaken(document, folder);
  }
  // Held across propagation to serialize edits: a revision check alone lets one
  // that read mid-propagation pass and split chunks between two edits' tags.
  const lease = await acquireLease(document, document.userId);
  if (!lease) {
    return json(409, { error: "Document changed while updating; retry" });
  }

  let chunkItems: ChunkItem[] = [];
  try {
    // Title, tags and folder live in the META row a re-embed reads and the vector metadata
    // search returns. Both must agree or a reindex undoes this.
    chunkItems = await listDocumentChunkItems(documentId, dynamo, TableName);
    const updatedVectors = await rewriteDocumentVectors(
      chunkItems,
      documentFields(document, edit),
      vectors,
      VectorBucketName,
      VectorIndexName,
    );

    const updatedAt = move
      ? await finalizeMove(document, lease, edit, move, movingTo)
      : await finalizeLease(document, lease, edit);
    if (!updatedAt) {
      // Another upload took the name mid-move, so the vectors go back where META says.
      await restoreVectors(document, lease, chunkItems);
      await releaseLease(document, lease);
      // After the release, so a failure here must not reach the catch below, which rewrites.
      try {
        await removeWritesAfterDelete(documentId, chunkItems);
      } catch (cleanupError) {
        console.error("[update] cleanup after delete:", cleanupError);
      }
      return nameTaken(document, folder);
    }
    return json(200, {
      documentId: documentId,
      title: title,
      tags: tags,
      folder: folder,
      updatedVectors: updatedVectors,
      updatedAt: updatedAt,
    });
  } catch (error) {
    // The META row still holds the old tags and folder, so releasing the lease
    // reports the edit as not applied. Retrying re-propagates and converges.
    console.error("[update]", error);
    // Some batches may hold the new folder or tags; putting them back keeps search on META's.
    try {
      await restoreVectors(document, lease, chunkItems);
    } catch (restoreError) {
      console.error("[update] restore vectors:", restoreError);
    }
    await releaseLease(document, lease);
    try {
      await removeWritesAfterDelete(documentId, chunkItems);
    } catch (cleanupError) {
      console.error("[update] cleanup after delete:", cleanupError);
    }
    return json(500, { error: "Failed to update document" });
  }
}

/** Returns the lease, or null if it was not taken. updatedAt doubles as the
 * revision token and the lease timestamp. */
async function acquireLease(
  document: DocumentRow,
  userId: string,
): Promise<Lease | null> {
  // Taking over an expired lease must not restore UPDATING as a real status;
  // the dead handler recorded what it displaced.
  const restoreTo =
    document.status === UPDATING_STATUS
      ? (document.previousStatus ?? "EMBEDDED")
      : document.status;
  const revisionMatches = document.updatedAt
    ? "updatedAt = :revision"
    : "attribute_not_exists(updatedAt)";
  const heldSince = new Date().toISOString();

  try {
    await dynamo.send(
      new UpdateCommand({
        TableName: TableName,
        Key: { pk: document.pk, sk: document.sk },
        UpdateExpression:
          "SET #s = :updating, previousStatus = :restoreTo, updatedAt = :now",
        // A pending replacement deletes chunks and vectors when it lands, so it
        // must not run under an edit; reserveReplacement refuses UPDATING likewise.
        ConditionExpression: `userId = :userId AND #s = :expected AND ${revisionMatches} AND (attribute_not_exists(replacementToken) OR attribute_not_exists(replacementExpiresAt) OR replacementExpiresAt < :replacementCutoff)`,
        ExpressionAttributeNames: { "#s": "status" },
        ExpressionAttributeValues: {
          ":updating": UPDATING_STATUS,
          ":restoreTo": restoreTo,
          ":now": heldSince,
          ":replacementCutoff": new Date(
            Date.now() - REPLACEMENT_GRACE_MS,
          ).toISOString(),
          ":userId": userId,
          ":expected": document.status,
          ...(document.updatedAt ? { ":revision": document.updatedAt } : {}),
        },
      }),
    );
    return { restoreTo: restoreTo, heldSince: heldSince };
  } catch (error) {
    if (error instanceof ConditionalCheckFailedException) return null;
    throw error;
  }
}

/** Title and tags land only once every store agreed, so a failure leaves the row reporting
 * the edit as not applied rather than advertising values the vectors lack. */
async function finalizeLease(
  document: DocumentRow,
  lease: Lease,
  { tags, title }: Edit,
): Promise<string> {
  const now = new Date().toISOString();
  await releaseWith(
    document,
    lease,
    "SET tags = :tags, title = :title, #s = :restoreTo, updatedAt = :now REMOVE previousStatus",
    { ":tags": tags, ":title": title, ":now": now },
  );

  return now;
}

/** Moves META and the file-name row to the new folder in one transaction, so the name
 * is never held by two documents. Returns null when another document took the name. A queued
 * move passes its movingTo, so a newer move recorded meanwhile makes this one fail. */
async function finalizeMove(
  document: DocumentRow,
  lease: Lease,
  { folder, tags, title }: Edit,
  move: { from: string; to: string },
  movingTo: string | undefined,
): Promise<string | null> {
  const now = new Date().toISOString();
  const documentId = docId(document.pk);
  try {
    await dynamo.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Update: {
              TableName: TableName,
              Key: { pk: document.pk, sk: document.sk },
              // A queued move's movingTo is done once this lands.
              UpdateExpression: `SET tags = :tags, title = :title, folder = :folder, dedupeKey = :key, #s = :restoreTo, updatedAt = :now REMOVE previousStatus${movingTo === undefined ? "" : ", movingTo"}`,
              ConditionExpression: `#s = :updating AND updatedAt = :heldSince${movingTo === undefined ? "" : " AND movingTo = :movingTo"}`,
              ExpressionAttributeNames: { "#s": "status" },
              ExpressionAttributeValues: {
                ...(movingTo === undefined ? {} : { ":movingTo": movingTo }),
                ":tags": tags,
                ":title": title,
                ":folder": folder,
                ":key": move.to,
                ":now": now,
                ":restoreTo": lease.restoreTo,
                ":updating": UPDATING_STATUS,
                ":heldSince": lease.heldSince,
              },
            },
          },
          {
            Put: {
              TableName: TableName,
              Item: {
                pk: `USER#${document.userId}`,
                sk: `DOCUMENT#${move.to}`,
                documentId: documentId,
                createdAt: now,
              },
              ConditionExpression:
                "attribute_not_exists(pk) OR documentId = :documentId",
              ExpressionAttributeValues: { ":documentId": documentId },
            },
          },
          {
            Delete: {
              TableName: TableName,
              Key: {
                pk: `USER#${document.userId}`,
                sk: `DOCUMENT#${move.from}`,
              },
              ConditionExpression:
                "attribute_not_exists(pk) OR documentId = :documentId",
              ExpressionAttributeValues: { ":documentId": documentId },
            },
          },
        ],
      }),
    );
    return now;
  } catch (error) {
    const reasons =
      error instanceof TransactionCanceledException
        ? (error.CancellationReasons ?? [])
        : [];
    // Only a lost name with the lease still held is a name conflict; a lost lease throws.
    if (
      reasons[0]?.Code === "None" &&
      reasons[1]?.Code === "ConditionalCheckFailed"
    ) {
      return null;
    }
    throw error;
  }
}

/** Whether another document already holds this folder, file name and type. */
async function isNameTaken(
  document: DocumentRow,
  dedupeKey: string,
): Promise<boolean> {
  const mapping = await dynamo.send(
    new GetCommand({
      TableName: TableName,
      Key: { pk: `USER#${document.userId}`, sk: `DOCUMENT#${dedupeKey}` },
      ConsistentRead: true,
    }),
  );

  return Boolean(
    mapping.Item && mapping.Item.documentId !== docId(document.pk),
  );
}

/** Restores the pre-edit status after a failed edit, keeping the old tags. */
async function releaseLease(
  document: DocumentRow,
  lease: Lease,
): Promise<void> {
  try {
    await releaseWith(
      document,
      lease,
      "SET #s = :restoreTo, updatedAt = :now REMOVE previousStatus",
      { ":now": new Date().toISOString() },
    );
  } catch {
    // The original failure is the one worth reporting; an unreleased lease
    // expires on its own.
  }
}

/** Conditioned on the lease still being ours: a successor that took over an
 * expired lease is also UPDATING, so status alone would let us clobber it. */
async function releaseWith(
  document: DocumentRow,
  lease: Lease,
  updateExpression: string,
  values: Record<string, unknown>,
): Promise<void> {
  await dynamo.send(
    new UpdateCommand({
      TableName: TableName,
      Key: { pk: document.pk, sk: document.sk },
      UpdateExpression: updateExpression,
      ConditionExpression: "#s = :updating AND updatedAt = :heldSince",
      ExpressionAttributeNames: { "#s": "status" },
      ExpressionAttributeValues: {
        ...values,
        ":restoreTo": lease.restoreTo,
        ":updating": UPDATING_STATUS,
        ":heldSince": lease.heldSince,
      },
    }),
  );
}

/** Deleting or resetting a document does not wait for an edit lease, so a cleanup can
 * run mid-edit; the vectors this edit rewrote after it are removed here. */
async function removeWritesAfterDelete(
  documentId: string,
  chunkItems: ChunkItem[],
): Promise<void> {
  const current = await getDocument(documentId, dynamo, TableName);
  if (current && current.status !== "DELETING") return;

  const vectorKeys = chunkItems.map((item) => chunkId(item.sk)).filter(Boolean);
  for (let i = 0; i < vectorKeys.length; i += VECTOR_DELETE_BATCH) {
    await vectors.send(
      new DeleteVectorsCommand({
        vectorBucketName: VectorBucketName,
        indexName: VectorIndexName,
        keys: vectorKeys.slice(i, i + VECTOR_DELETE_BATCH),
      }),
    );
  }
}

/** Puts every vector back to META's folder and tags, only while this edit still holds the
 * lease: once it expired, a newer edit owns the vectors. */
async function restoreVectors(
  document: DocumentRow,
  lease: Lease,
  chunkItems: ChunkItem[],
): Promise<void> {
  const current = await getDocument(docId(document.pk), dynamo, TableName);
  if (
    current?.status !== UPDATING_STATUS ||
    current.updatedAt !== lease.heldSince
  ) {
    return;
  }
  await rewriteDocumentVectors(
    chunkItems,
    documentFields(document, storedEdit(document)),
    vectors,
    VectorBucketName,
    VectorIndexName,
  );
}

/** The row fields every rewritten vector carries; authors and file link come back from the
 * row in case an earlier rewrite trimmed them. */
function documentFields(
  document: DocumentRow,
  edit: Edit,
): Parameters<typeof rewriteDocumentVectors>[1] {
  return {
    ...edit,
    authors: document.authors,
    sourceKey: document.sourceKey,
  };
}

/** An UPDATING row whose lease has outlived the function's own timeout belongs to
 * a handler that died before releasing it, so it is safe to take over. */
function isLeaseExpired(document: DocumentRow): boolean {
  if (document.status !== UPDATING_STATUS) return false;
  const heldSince = Date.parse(document.updatedAt ?? "");

  return !Number.isFinite(heldSince) || Date.now() - heldSince > LEASE_TTL_MS;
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

/** The old and new file-name row keys of a move, or null when the folder stays. */
function moveKeys(
  document: DocumentRow,
  folder: string,
): { from: string; to: string } | null {
  const previousFolder = document.folder ?? "";
  if (folder === previousFolder) return null;
  const key = (path: string): string =>
    createDedupeKey(
      document.userId,
      path,
      document.filename ?? "",
      document.mimeType ?? "",
    );

  return { from: document.dedupeKey ?? key(previousFolder), to: key(folder) };
}

function nameTaken(
  document: DocumentRow,
  folder: string,
): APIGatewayProxyStructuredResultV2 {
  return json(409, {
    error: `"${document.filename}" already exists ${folder ? `in folder "${folder.slice(0, -1)}"` : "at the top level"}`,
    code: "NAME_TAKEN",
  });
}

/** The folder, tags and title a validated PATCH body asks for, keeping the row's value for
 * any field it leaves out. */
function requestedEdit(
  body: Record<string, unknown>,
  document: DocumentRow,
): Edit {
  const parsed = parseFolder(body.folder);

  return {
    folder:
      body.folder === undefined || !("folder" in parsed)
        ? (document.folder ?? "")
        : parsed.folder,
    tags:
      body.tags === undefined
        ? (document.tags ?? null)
        : normalizeTags(body.tags),
    title:
      typeof body.title === "string"
        ? body.title.trim()
        : (document.title ?? null),
  };
}

/** The document's current folder, tags and title, which an edit starts from. */
function storedEdit(document: DocumentRow): Edit {
  return {
    folder: document.folder ?? "",
    tags: document.tags ?? null,
    title: document.title ?? null,
  };
}

/** Returns a validation message for a bad edit body, or null when it is valid. */
function validateBody(body: unknown): string | null {
  // JSON.parse("null") and "[]" both succeed, so reading body.tags off the
  // result would throw and surface as a 500 instead of a validation error.
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return "Request body must be an object";
  }
  const fields = body as Record<string, unknown>;
  if (
    fields.tags === undefined &&
    fields.folder === undefined &&
    fields.title === undefined
  ) {
    return "Title, tags or folder is required";
  }
  const title = typeof fields.title === "string" ? fields.title.trim() : "";
  if (
    fields.title !== undefined &&
    (!title || title.length > MAX_TITLE_LENGTH)
  ) {
    return `Title must be a non-empty string of ${MAX_TITLE_LENGTH} characters or fewer`;
  }
  if (
    fields.tags !== undefined &&
    fields.tags !== null &&
    !isShortStringArray(fields.tags)
  ) {
    return "Tags must be an array of at most 20 strings, each 100 characters or fewer";
  }
  const folder = parseFolder(fields.folder);
  if ("error" in folder) return folder.error;

  return null;
}
