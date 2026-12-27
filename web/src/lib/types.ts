export const DEFAULT_TAG_COLOR = "gray";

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

type DocumentStatus =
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

/** An MCP key as the key route lists it; the key itself is only returned when it is made. */
export interface McpKey {
  id: string;
  name: string;
  folder: string;
  permissions: McpPermission[];
  createdAt: string;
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

export interface Identity {
  expiresAt: number;
  token: string;
  userId: string;
  profile: UserProfile;
}

export interface UserProfile {
  email: string;
  initials: string;
  name: string;
  picture: string;
}

export interface UploadQueueItem {
  authors: string;
  error: string;
  file: File;
  // Where it uploads to, "a/b/" like a document's folder; "" is the top level.
  folder: string;
  id: string;
  progress: string;
  state: "EXTRACTING" | "READY" | "SYNCING" | "FAILED";
  tags: string[];
  title: string;
  year: string;
}
