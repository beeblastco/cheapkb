export const DEFAULT_TAG_COLOR = "gray";

// Keys made before permissions existed, or made without picking any, get these.
export const DEFAULT_MCP_PERMISSIONS = ["read", "write", "delete"] as const;

export const MCP_PERMISSIONS = ["read", "write", "delete", "admin"] as const;

export const TAG_COLORS = [
  "gray",
  "brown",
  "orange",
  "yellow",
  "green",
  "blue",
  "purple",
  "pink",
  "red",
] as const;

export type DocumentStatus =
  | "UPLOADED"
  | "QUEUED"
  | "PARSING"
  | "PARSED"
  | "CHUNKING"
  | "CHUNKED"
  | "EMBEDDING"
  | "EMBEDDED"
  | "UPDATING"
  | "DELETING"
  | "FAILED";

export type McpPermission = (typeof MCP_PERMISSIONS)[number];

export type TagColor = (typeof TAG_COLORS)[number];

export type UsageCategory =
  "query" | "queryResult" | "upload" | "ingest" | "embed";

export interface Account {
  planId: string;
  priceMonthlyCents: number;
  monthlyAllowanceCents: number;
  storageBytes: number;
  storageCostCycleStart?: string;
  storageCostNano?: number;
  storageCostUpdatedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface AccountRow extends Account {
  pk: string;
  sk: string;
}

export interface ChunkItem {
  pk: string;
  sk: string;
  pageStart?: number;
  pageEnd?: number;
  tokenCount?: number;
  status?: string;
  text?: string;
}

export interface Document {
  documentId: string;
  title?: string | null;
  status: DocumentStatus | string;
  lastError?: string | null;
  retryCount?: number;
  failedStep?: string | null;
  mimeType?: string | null;
  tags?: string[] | null;
  authors?: string[] | null;
  year?: number | null;
  createdAt?: string;
  updatedAt?: string;
  userId?: string;
  dedupeKey?: string;
  filename?: string;
  // "a/b/" like an S3 key prefix, "" at the top level.
  folder?: string;
  // The folder a queued move is taking it to, or null.
  movingTo?: string | null;
  // Set by GET /documents: the upload cap counts this document as processing.
  inFlight?: boolean;
  // Set by GET /documents: stored file size and chunk count, null before ingest and chunking.
  sizeBytes?: number | null;
  chunkCount?: number | null;
}

// GET /folders: one folder with the documents in it and under it, and how many sit directly in it.
export interface FolderSummary {
  count: number;
  failed: number;
  files: number;
  indexed: number;
  path: string;
}

export interface DocumentRow {
  pk: string;
  sk: string;
  status: DocumentStatus | string;
  userId: string;
  sourceKey?: string;
  mimeType?: string | null;
  dedupeKey?: string;
  // "a/b/" like an S3 key prefix; missing or "" at the top level.
  folder?: string;
  // Set while a queued move has yet to land; the move worker clears it.
  movingTo?: string;
  title?: string | null;
  lastError?: string | null;
  retryCount?: number;
  failedStep?: string | null;
  tags?: string[] | null;
  authors?: string[] | null;
  year?: number | null;
  createdAt?: string;
  updatedAt?: string;
  // The GSI2 sort key, the createdAt the document was uploaded with.
  gsi2sk?: string;
  previousStatus?: string;
  replacementToken?: string;
  replacementExpiresAt?: string;
  replacementPreviousStatus?: string;
  pendingFilename?: string;
  pendingTitle?: string;
  pendingTags?: string[] | null;
  pendingAuthors?: string[] | null;
  pendingYear?: number | null;
  // SHA-256 of the stored file, when the upload gave one; uploads refuse the same bytes twice.
  contentSha256?: string | null;
  pendingContentSha256?: string | null;
  filename?: string;
  chunkCount?: number;
  embeddedCount?: number;
  // Set by reindex: chunks created before it are no longer counted as embedded.
  reindexedAt?: string;
  countedBytes?: number;
  dispatchEventId?: string;
  dispatchLeaseUntil?: string;
  dispatchState?: "CLAIMED" | "SENT";
}

// The chunk stage carries each chunk inline, so embedding reads no chunk object.
export interface EmbedMessage {
  stage: "embed";
  documentId: string;
  chunkId: string;
  // The chunk row's createdAt; a message from an earlier chunking no longer matches it.
  createdAt: string;
  modality: "image" | "text";
  text?: string;
  tokenCount?: number;
  pageStart: number;
  pageEnd: number;
}

// A folder or document move sends one per document; the worker moves it to the row's
// movingTo under the edit lease. attempt counts waits for a busy document.
/** An MCP key as the key route lists it; the key itself is only returned when it is made. */
export interface McpKey {
  id: string;
  name: string;
  folder: string;
  permissions: McpPermission[];
  createdAt: string;
}

export interface MoveMessage {
  stage: "move";
  documentId: string;
  userId: string;
  // The folder this message moves the document to; a newer move's message owns any other.
  to: string;
  attempt?: number;
}

export interface Plan {
  planId: string;
  label: string;
  priceMonthlyCents: number;
  monthlyAllowanceCents: number;
}

export interface QueryResult {
  documentId: string;
  chunkId: string;
  score: number;
  folder?: string;
  title?: string;
  modality?: "image" | "text";
  mimeType?: string;
  pageStart?: number;
  pageEnd?: number;
  text?: string;
  source?: { bucket: string; key: string };
}

export interface Tag {
  name: string;
  color: TagColor;
  createdAt?: string;
}

export interface UsageSummary {
  planId: string;
  planLabel: string;
  priceMonthlyUsd: number;
  allowanceUsd: number;
  spentUsd: number;
  storageUsd: number;
  pctUsed: number;
  paused: boolean;
  resetAt: string;
  storageBytes: number;
}
