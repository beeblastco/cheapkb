import type { Badge } from "@/components/ui/badge";
import { createShooAuth, type ShooAuthClient } from "@shoojs/auth";
import type { PDFDocumentProxy, PDFWorker } from "pdfjs-dist";
import type React from "react";
import { posthog } from "./posthog";
import {
  DEFAULT_TAG_COLOR,
  TAG_COLORS,
  type Document,
  type McpKey,
  type McpPermission,
  type Identity,
  type Tag,
  type TagColor,
  type UsageSummary,
  type UserProfile,
} from "./types";

export const SHOO_CALLBACK_PATH = "/shoo/callback";
// Set by the sign-in callback, which loads no analytics, so the next load reports it.
export const SIGNED_IN_KEY = "cheapkb_signed_in";
const SHOO_PKCE_KEY = "shoo_pkce";
const SHOO_PKCE_BACKUP_KEY = "shoo_pkce_backup";
const SHOO_PKCE_MAX_AGE_MS = 10 * 60 * 1000;
// The 30-day cheapkb session the API issues for a Shoo sign-in, with the profile it came with.
const SESSION_KEY = "cheapkb_session";
const PENDING_DOCUMENTS_KEY = "cheapkb_pending_documents";
const PENDING_DOCUMENT_MAX_AGE_MS = 30 * 60 * 1000;
const FAILED_DOCUMENT_MAX_AGE_MS = 5 * 60 * 1000;
const API_TIMEOUT_MS = 20000;
// The API takes 50 requests a second from everyone together, so a refused one waits its turn.
const BUSY_RETRY_DELAYS_MS = [500, 1000, 2000, 4000];
// Chromium cancels requests when the device's network changes, so a read waits and retries.
const READ_RETRY_DELAYS_MS = [500, 1500];
const UPLOAD_TIMEOUT_MS = 120000;
const MAX_IMAGE_UPLOAD_BYTES = 5 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const MAX_METADATA_BYTES = 1200;
// A PDF that pdf.js cannot finish in this time keeps its file name as the title.
const PDF_READ_TIMEOUT_MS = 20000;
// Mirrors the upload handler's per-account cap on documents in flight.
export const MAX_PROCESSING_DOCUMENTS = 10;
// Built once: toLocaleString with options builds a new formatter on every call.
const DATE_FORMAT = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });
const SHORT_DATE_FORMAT = new Intl.DateTimeFormat(undefined, {
  day: "numeric",
  month: "short",
});
const DATE_TIME_FORMAT = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});
const ACTIVE_STATUSES = [
  "UPLOADED",
  "QUEUED",
  "PARSING",
  "PARSED",
  "CHUNKING",
  "CHUNKED",
  "EMBEDDING",
] as const;

interface PkceBackup {
  state: string;
  verifier: string;
  createdAt: number;
}

interface UploadMetadata {
  createdAt?: string;
  documentId: string;
  uploadUrl: string;
  uploadFields: Record<string, string>;
  maxUploadBytes: number;
  sourceKey: string;
  reused: boolean;
}

// Each worker reads one PDF at a time, so a PDF that hangs one never blocks another file.
let idlePdfWorkers: PDFWorker[] = [];
let shooClient: ShooAuthClient | undefined;
let signingOut = false;

/**
 * Sends an authenticated JSON request to the API and returns the parsed body.
 * A 401 or the authorizer's 403 signs the user out; other failures throw with the
 * server's message and code. A GET whose connection drops is tried again twice, and any
 * request the busy gateway turned away is sent again a few times.
 */
export async function apiCall(
  token: string,
  method: string,
  path: string,
  body?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (!token) throw new Error("Not signed in");
  const options: RequestInit = {
    method: method,
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
  };
  if (body) options.body = JSON.stringify(body);

  let response: Response;
  for (let attempt = 0; ; attempt += 1) {
    try {
      response = await fetch(`${apiUrl()}${path}`, options);
      // API Gateway refused it before any handler ran, so sending it again repeats nothing.
      // The API's own limits answer with an error text and are final.
      if (
        response.status !== 429 ||
        attempt >= BUSY_RETRY_DELAYS_MS.length ||
        (await response.clone().text()).includes('"error"')
      ) {
        break;
      }
      await delay(BUSY_RETRY_DELAYS_MS[attempt] * (0.5 + Math.random()));
      continue;
    } catch (error) {
      if (error instanceof DOMException && error.name === "TimeoutError") {
        throw new Error("The server took too long to respond. Please retry.");
      }
      if (method !== "GET" || attempt >= READ_RETRY_DELAYS_MS.length) {
        throw new Error("Network error. Please check your connection.");
      }
      await delay(READ_RETRY_DELAYS_MS[attempt]);
    }
  }

  const data: Record<string, unknown> = await response.json().catch(() => {
    // Only a 204 or a gateway error may lack JSON. A cut-off success read as
    // empty would clear what the page shows.
    if (!response.ok || response.status === 204) return {};
    throw new Error("The server's response was cut off. Please retry.");
  });
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) signOut();
    // The code lets callers branch on a failure without matching its text.
    throw Object.assign(
      new Error(String(data.error || `HTTP ${response.status}`)),
      {
        code: typeof data.code === "string" ? data.code : undefined,
        status: response.status,
      },
    );
  }

  return data;
}

/** Creates an empty folder; a folder with documents needs no call. */
export async function createFolder(token: string, path: string): Promise<void> {
  await apiCall(token, "POST", "/folders", { path: path });
}

/** Creates a named MCP key limited to a folder ("" for every folder) with these permissions.
 * Other keys keep working. The key itself is only returned here. */
export async function createMcpKey(
  token: string,
  input: { name: string; folder: string; permissions: McpPermission[] },
): Promise<McpKey & { apiKey: string }> {
  const data = await apiCall(token, "POST", "/account/mcp-keys", input);

  return data as unknown as McpKey & { apiKey: string };
}

export async function createTag(
  token: string,
  name: string,
  color: TagColor = DEFAULT_TAG_COLOR,
): Promise<Tag> {
  const data = await apiCall(token, "POST", "/tags", {
    name: name,
    color: color,
  });

  return normalizeTag(data.tag as Tag);
}

/** Deletes a folder with every document in it or under it. */
export async function deleteFolder(token: string, path: string): Promise<void> {
  await apiCall(token, "DELETE", `/folders?path=${encodeURIComponent(path)}`);
}

export async function deleteTag(token: string, name: string): Promise<void> {
  await apiCall(token, "DELETE", `/tags/${encodeURIComponent(name)}`);
}

/** Guesses a file's title, year and authors, falling back to its name. */
export async function extractMetadata(
  file: File,
): Promise<{ title: string; year: number | null; authors: string[] }> {
  const fallback = {
    title: file.name.replace(/\.[^/.]+$/, ""),
    year: null as number | null,
    authors: [] as string[],
  };
  try {
    const mimeType = getFileMimeType(file);
    if (mimeType === "application/pdf") {
      return await extractPdfMetadata(file, fallback);
    }
    // Images and Word files are binary, so only text is read for a title.
    if (!mimeType.startsWith("text/")) return fallback;
    return parseMetadata(await file.text(), fallback);
  } catch {
    return fallback;
  }
}

export async function getUsageSummary(token: string): Promise<UsageSummary> {
  const data = await apiCall(token, "GET", "/account/usage");

  return data as unknown as UsageSummary;
}

/** Completes sign-in on the callback path; returns true when it handled it. */
export async function handleSignInCallback(): Promise<boolean> {
  if (window.location.pathname !== SHOO_CALLBACK_PATH) return false;
  const params = new URLSearchParams(window.location.search);
  if (!params.has("code") || !params.has("state")) return false;

  restorePkceVerifier(params.get("state"));
  // finishSignIn, unlike handleCallback, does not leave the page before the session is stored.
  const tokens = await shoo()
    .finishSignIn()
    .catch(() => null);
  localStorage.removeItem(SHOO_PKCE_BACKUP_KEY);
  if (!tokens) {
    sessionStorage.removeItem(SHOO_PKCE_KEY);
    window.history.replaceState(null, "", "/");
    throw new Error("Sign-in expired. Please sign in again.");
  }
  try {
    await startSession(tokens.id_token, tokens.pairwise_sub);
  } catch (error) {
    window.history.replaceState(null, "", "/");
    throw error;
  } finally {
    // The Shoo token lasts minutes; only the session it was traded for is kept.
    shoo().clearIdentity();
  }
  sessionStorage.setItem(SIGNED_IN_KEY, "1");
  window.location.replace("/");
  return true;
}

/** The caller's MCP keys, oldest first. */
export async function listMcpKeys(token: string): Promise<McpKey[]> {
  const data = await apiCall(token, "GET", "/account/mcp-keys");

  return Array.isArray(data.keys) ? (data.keys as McpKey[]) : [];
}

export async function listTags(token: string): Promise<Tag[]> {
  const data = await apiCall(token, "GET", "/tags");

  return Array.isArray(data.tags) ? (data.tags as Tag[]).map(normalizeTag) : [];
}

/** Moves the chosen documents, or a folder with everything under it, into a folder. Moves run
 * in the background; each document shows movingTo until it lands. */
export async function moveToFolder(
  token: string,
  what: { documentIds: string[] } | { from: string },
  to: string,
): Promise<void> {
  await apiCall(token, "PATCH", "/folders", { ...what, to: to });
}

/** Changes a document's title and returns the title and time the server saved. */
export async function renameDocument(
  token: string,
  documentId: string,
  title: string,
): Promise<{ title: string; updatedAt?: string }> {
  const data = await apiCall(
    token,
    "PATCH",
    `/documents/${encodeURIComponent(documentId)}`,
    { title: title },
  );

  return {
    title: typeof data.title === "string" ? data.title : title,
    updatedAt: typeof data.updatedAt === "string" ? data.updatedAt : undefined,
  };
}

export async function revokeMcpKey(token: string, id: string): Promise<void> {
  await apiCall(token, "DELETE", `/account/mcp-keys/${encodeURIComponent(id)}`);
}

/** Ends every session of the account, on every device, then signs this browser out. */
export async function signOutEverywhere(token: string): Promise<void> {
  await apiCall(token, "DELETE", "/sessions");
  // Already ended on the server, so signOut has no session left to delete.
  localStorage.removeItem(SESSION_KEY);
  signOut();
}

/**
 * The verifier is also kept in localStorage, since some browsers drop
 * sessionStorage on the way back from the sign-in page.
 */
export async function startSignIn(): Promise<void> {
  const bundle = await shoo().createPkceBundle();
  const pkce = JSON.stringify({
    state: bundle.state,
    verifier: bundle.verifier,
    createdAt: Date.now(),
  });
  localStorage.setItem(SHOO_PKCE_BACKUP_KEY, pkce);
  sessionStorage.setItem(SHOO_PKCE_KEY, pkce);
  window.location.assign(
    shoo().createSignInUrl({
      state: bundle.state,
      codeChallenge: bundle.challenge,
    }),
  );
}

/** Replaces a document's tags and returns the tags the server saved. */
export async function updateDocumentTags(
  token: string,
  documentId: string,
  tags: string[],
): Promise<{ tags: string[]; updatedAt?: string }> {
  const data = await apiCall(
    token,
    "PATCH",
    `/documents/${encodeURIComponent(documentId)}`,
    { tags: tags },
  );

  return {
    tags: Array.isArray(data.tags) ? (data.tags as string[]) : [],
    updatedAt: typeof data.updatedAt === "string" ? data.updatedAt : undefined,
  };
}

/** Changes a tag's color and returns the updated tag. */
export async function updateTagColor(
  token: string,
  name: string,
  color: TagColor,
): Promise<Tag> {
  const data = await apiCall(
    token,
    "PATCH",
    `/tags/${encodeURIComponent(name)}`,
    { color: color },
  );

  return normalizeTag(data.tag as Tag);
}

/**
 * Uploads a file to S3 and starts indexing, reporting steps via onProgress.
 * Returns the document's id and its first upload's time, which a replacement keeps.
 * If the S3 upload fails it deletes the new document and attaches its id to the error.
 */
export async function uploadDocument(
  token: string,
  file: File,
  values: { title: string; tags?: string[]; year?: number; authors?: string[] },
  folder: string,
  onProgress: (status: string) => void,
): Promise<{ createdAt?: string; documentId: string }> {
  const fileError = validateUploadFile(file);
  if (fileError) throw new Error(fileError);
  const metadata: UploadMetadata = (await apiCall(token, "POST", "/upload", {
    filename: file.name,
    folder: folder,
    mimeType: getFileMimeType(file),
    // The API refuses bytes already stored under another name, and S3 checks the hash.
    contentSha256: await sha256Hex(file),
    ...limitUploadValues(values),
  })) as unknown as UploadMetadata;
  try {
    if (file.size > metadata.maxUploadBytes) {
      throw new Error(
        `File exceeds the ${Math.floor(metadata.maxUploadBytes / 1024 / 1024)} MB limit`,
      );
    }
    onProgress("Uploading file…");
    const body = new FormData();
    for (const [key, value] of Object.entries(metadata.uploadFields)) {
      body.append(key, value);
    }
    body.append("file", file);
    const response = await fetch(metadata.uploadUrl, {
      method: "POST",
      body: body,
      signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error("Failed to upload file to S3");
  } catch (error) {
    if (!metadata.reused) {
      try {
        await apiCall(
          token,
          "DELETE",
          `/documents/${encodeURIComponent(metadata.documentId)}`,
        );
      } catch {
        // Best-effort cleanup; the upload error below is the one to report.
      }
    }
    (error as Error & { documentId?: string }).documentId = metadata.documentId;
    throw error;
  }
  // Starts indexing at once. If this fails, S3's own event does it about a second later, so
  // nothing waits for it. A replacement always waits for that event.
  if (!metadata.reused) {
    apiCall(token, "POST", "/ingest", {
      documentId: metadata.documentId,
    }).catch(() => {});
  }

  return { createdAt: metadata.createdAt, documentId: metadata.documentId };
}

/** Adds a page of server documents to the loaded ones, newest first. Nothing else leaves, and a
 * row marked deleting or updated more recently than the page keeps what it has. */
export function addDocuments(
  currentDocuments: Document[],
  page: Document[],
): Document[] {
  const byId = new Map(
    currentDocuments.map((document) => [document.documentId, document]),
  );
  let changed = false;
  for (const document of page) {
    const current = byId.get(document.documentId);
    if (current?.status === "DELETING") continue;
    // A page that left before a newer refresh landed must not put older data back.
    if ((current?.updatedAt ?? "") > (document.updatedAt ?? "")) continue;
    if (current && JSON.stringify(current) === JSON.stringify(document)) {
      continue;
    }
    byId.set(document.documentId, document);
    changed = true;
  }
  if (!changed) return currentDocuments;

  return [...byId.values()].sort((a, b) =>
    (b.createdAt ?? "").localeCompare(a.createdAt ?? ""),
  );
}

/** The configured API base URL without a trailing slash, read at call time. */
export function apiUrl(): string {
  return (import.meta.env.VITE_API_URL ?? "").replace(/\/$/, "");
}

/** Ends the pdf.js workers no file is using, which frees the memory they hold. */
export function closePdfWorkers(): void {
  for (const worker of idlePdfWorkers) worker.destroy();
  idlePdfWorkers = [];
}

/** Counts documents the server marks as in flight, so a bulk sync can wait for
 * room under the upload cap instead of hitting its 429. */
export function countProcessingDocuments(documents: Document[]): number {
  return documents.filter((document) => document.inFlight).length;
}

/** Resolves after ms milliseconds, for polls and retries that wait. */
export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** Settings shows the date only; the document details add the time. */
export function formatDate(
  value: string | undefined,
  withTime = false,
): string {
  if (!value) return "Just now";
  const date = new Date(value);
  // format() throws on an invalid date, where toLocaleString returned this text.
  if (Number.isNaN(date.getTime())) return "Invalid Date";

  return withTime ? DATE_TIME_FORMAT.format(date) : DATE_FORMAT.format(date);
}

/** Short file kind for a MIME type, such as PDF or MD, shown in the Type column. */
export function formatKind(mimeType: string | null | undefined): string {
  const subtype = mimeType?.split("/").pop()?.split("+")[0] ?? "";
  if (subtype === "markdown") return "MD";
  if (subtype === "plain") return "TXT";
  if (subtype === "jpeg") return "JPG";
  if (subtype.endsWith("wordprocessingml.document")) return "DOCX";

  return subtype.toUpperCase();
}

/** Table date: time since for the last week, then the date, with the year only when
 * it is not this year's, or "" when missing. `now` comes from useNowMinute. */
export function formatRelativeDate(
  value: string | undefined,
  now: number,
): string {
  const time = Date.parse(value ?? "");
  if (Number.isNaN(time)) return "";
  const minutes = Math.floor((now - time) / 60_000);
  if (minutes < 1) return "Just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  const date = new Date(time);

  return date.getFullYear() === new Date(now).getFullYear()
    ? SHORT_DATE_FORMAT.format(date)
    : DATE_FORMAT.format(date);
}

/** Returns the file's MIME type, falling back to its extension. */
export function getFileMimeType(file: File): string {
  if (
    [
      "application/pdf",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "image/gif",
      "image/jpeg",
      "image/png",
      "image/webp",
      "text/plain",
      "text/markdown",
    ].includes(file.type)
  ) {
    return file.type;
  }
  const name = file.name.toLowerCase();
  if (name.endsWith(".gif")) return "image/gif";
  if (name.endsWith(".jpeg") || name.endsWith(".jpg")) return "image/jpeg";
  if (name.endsWith(".png")) return "image/png";
  if (name.endsWith(".webp")) return "image/webp";
  if (name.endsWith(".pdf")) return "application/pdf";
  if (name.endsWith(".docx"))
    return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  if (name.endsWith(".txt")) return "text/plain";
  if (name.endsWith(".md")) return "text/markdown";

  return file.type;
}

/**
 * An expired token counts as signed out, so the app never sends a burst of
 * requests that each come back 401 or 403.
 */
export function getIdentity(): Identity | null {
  const session = readSession();
  if (!session) return null;
  if (session.expiresAt <= Date.now()) {
    localStorage.removeItem(SESSION_KEY);
    posthog.reset();
    return null;
  }

  return session;
}

export function getStatusBadgeVariant(
  status: string,
): React.ComponentProps<typeof Badge>["variant"] {
  if (status === "FAILED") return "destructive";
  // A staged file waits on the Sync button, so it shares the primary color.
  if (status === "READY") return "default";
  if (status === "EMBEDDED") return "outline";

  return "secondary";
}

/** Sentence-case label for a document or staged upload status. EMBEDDED reads
 * "Indexed" like its tab; pipeline steps keep their own name, such as "Parsing". */
export function getStatusLabel(status: string): string {
  if (status === "EMBEDDED") return "Indexed";
  if (status === "EXTRACTING") return "Reading";

  return status.charAt(0) + status.slice(1).toLowerCase();
}

/** Reads the header profile (name, initials, email, picture) from a Shoo token's claims;
 * the session keeps it, since its own token carries none. */
export function getUserProfile(shooToken: string): UserProfile {
  const fallback = "Account";
  try {
    const [, payload] = shooToken.split(".");
    const normalized = payload.replace(/-/g, "+").replace(/_/g, "/");
    const decoded = atob(
      normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "="),
    );
    const bytes = Uint8Array.from(decoded, (character) =>
      character.charCodeAt(0),
    );
    const claims: Record<string, unknown> = JSON.parse(
      new TextDecoder().decode(bytes),
    );
    const email = String(claims.email || "");
    const name = String(
      claims.name ||
        [claims.given_name, claims.family_name].filter(Boolean).join(" ") ||
        email ||
        fallback,
    );
    return {
      email: email,
      initials: name
        .split(/\s+/)
        .map((part: string) => part[0])
        .join("")
        .slice(0, 2)
        .toUpperCase(),
      name: name,
      picture: String(claims.picture || ""),
    };
  } catch {
    return {
      email: "",
      initials: "A",
      name: fallback,
      picture: "",
    };
  }
}

export function isActiveStatus(status: string): boolean {
  return (ACTIVE_STATUSES as readonly string[]).includes(status);
}

/**
 * Merges the server list with local documents still queued, failed or being
 * deleted, and saves the pending ones. Returns currentDocuments when nothing changed.
 */
export function mergeDocuments(
  currentDocuments: Document[],
  serverDocuments: Document[],
  // Whether the server list covers a document; one it does not cover stays as it is.
  covers: (document: Document) => boolean = () => true,
): Document[] {
  const merged: Document[] = [];
  const currentById = new Map<string, Document>();
  const serverById = new Map<string, Document>();

  for (const document of currentDocuments) {
    currentById.set(document.documentId, document);
  }
  for (const document of serverDocuments) {
    serverById.set(document.documentId, document);
  }

  for (const document of currentById.values()) {
    const serverDocument = serverById.get(document.documentId);
    const localUpdatedAt =
      Date.parse(document.updatedAt ?? document.createdAt ?? "") || 0;
    if (serverDocument) {
      serverById.delete(document.documentId);
      if (document.status === "DELETING") {
        const isRecent =
          Date.now() - localUpdatedAt < FAILED_DOCUMENT_MAX_AGE_MS;
        merged.push(isRecent ? document : serverDocument);
        continue;
      }
      const serverUpdatedAt =
        Date.parse(
          serverDocument.updatedAt ?? serverDocument.createdAt ?? "",
        ) || 0;
      const keepLocalFailure =
        document.status === "FAILED" && localUpdatedAt > serverUpdatedAt;
      merged.push(
        keepLocalFailure ? { ...serverDocument, ...document } : serverDocument,
      );
      continue;
    }
    if (keepsLocal(document, covers(document), localUpdatedAt)) {
      merged.push(document);
    }
  }

  merged.push(...serverById.values());
  // Every field counts: a refused replacement sets lastError without a new updatedAt.
  // An unchanged row keeps its object, so memoized rows and open editors keep state.
  const documents = merged
    .map((document) => {
      const current = currentById.get(document.documentId);
      return current && JSON.stringify(current) === JSON.stringify(document)
        ? current
        : document;
    })
    .sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""));
  writePendingDocuments(documents, serverDocuments);
  // Polls usually change nothing; keeping the old array skips the re-render.
  const unchanged =
    documents.length === currentDocuments.length &&
    documents.every((document, index) => document === currentDocuments[index]);

  return unchanged ? currentDocuments : documents;
}

/** Loads pending documents saved by an earlier page load, minus expired ones. */
export function readPendingDocuments(): Document[] {
  try {
    const documents: unknown = JSON.parse(
      localStorage.getItem(PENDING_DOCUMENTS_KEY) ?? "[]",
    );
    if (!Array.isArray(documents)) return [];
    return (documents as Document[]).filter((document) => {
      const updatedAt =
        Date.parse(document.updatedAt ?? document.createdAt ?? "") || 0;
      const maxAge =
        document.status === "FAILED"
          ? FAILED_DOCUMENT_MAX_AGE_MS
          : PENDING_DOCUMENT_MAX_AGE_MS;
      return Date.now() - updatedAt < maxAge;
    });
  } catch {
    localStorage.removeItem(PENDING_DOCUMENTS_KEY);
    return [];
  }
}

// Several requests can fail with 401 or 403 at once; only the first one reloads.
// Ends this browser's session on the server too; other devices stay signed in.
export function signOut(): void {
  if (signingOut) return;
  signingOut = true;
  const token = readSession()?.token;
  localStorage.removeItem(SESSION_KEY);
  shoo().clearIdentity();
  localStorage.removeItem(SHOO_PKCE_BACKUP_KEY);
  posthog.reset();
  if (!token) {
    window.location.reload();
    return;
  }
  // Waits briefly for the server delete, since a reload can cancel a request in flight.
  fetch(`${apiUrl()}/session`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(3000),
  })
    .catch(() => undefined)
    .finally(() => window.location.reload());
}

export function validateUploadFile(file: File): string | undefined {
  if (
    getFileMimeType(file).startsWith("image/") &&
    file.size > MAX_IMAGE_UPLOAD_BYTES
  ) {
    return "Image exceeds the 5 MB limit";
  }
  if (file.size > MAX_UPLOAD_BYTES) return "File exceeds the 50 MB limit";

  return undefined;
}

/** Saves documents the server doesn't list yet, so a reload still shows them. */
export function writePendingDocuments(
  documents: Document[],
  serverDocuments: Document[] = [],
): void {
  const serverIds = new Set(
    serverDocuments.map((document) => document.documentId),
  );
  const pending = documents.filter(
    (document) =>
      !serverIds.has(document.documentId) &&
      ["QUEUED", "FAILED"].includes(document.status),
  );
  if (pending.length) {
    localStorage.setItem(PENDING_DOCUMENTS_KEY, JSON.stringify(pending));
  } else {
    localStorage.removeItem(PENDING_DOCUMENTS_KEY);
  }
}

/** Reads a PDF's metadata on an idle pdf.js worker, or a new one. The document is always
 * destroyed, and a worker that hangs is ended instead of being used again. */
async function extractPdfMetadata(
  file: File,
  fallback: { title: string; year: number | null; authors: string[] },
): Promise<{ title: string; year: number | null; authors: string[] }> {
  // Lazy, so pdf.js and the header reader only load when a PDF is added.
  const [pdfjs, header] = await Promise.all([
    import("pdfjs-dist"),
    import("./pdf-header"),
  ]);
  pdfjs.GlobalWorkerOptions.workerSrc = new URL(
    "pdfjs-dist/build/pdf.worker.mjs",
    import.meta.url,
  ).href;
  const data = await file.arrayBuffer();
  const worker = idlePdfWorkers.pop() ?? new pdfjs.PDFWorker();
  // The time limit starts once the worker runs, so a slow download never uses it up.
  await worker.promise;
  const task = pdfjs.getDocument({ data: data, worker: worker });
  const read = task.promise
    .then((pdf) => readPdfMetadata(pdf, header, fallback))
    .finally(() => task.destroy());
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), PDF_READ_TIMEOUT_MS);
  });
  const outcome = await Promise.race([read.catch(() => fallback), timeout]);
  clearTimeout(timer);
  if (outcome === "timeout") {
    void task.destroy().catch(() => {});
    worker.destroy();
    return fallback;
  }
  idlePdfWorkers.push(worker);

  return outcome;
}

/** Reads a PDF's Info, then its first 3 pages if the title or authors are missing. */
async function readPdfMetadata(
  pdf: PDFDocumentProxy,
  { isName, readPaperHeader }: typeof import("./pdf-header"),
  fallback: { title: string; year: number | null; authors: string[] },
): Promise<{ title: string; year: number | null; authors: string[] }> {
  const metadata = await pdf.getMetadata().catch(() => ({}));
  const info = (metadata as { info?: Record<string, string> }).info ?? {};
  let title = info.Title || info.title;
  // Word and LaTeX often save a placeholder or the file name as the title.
  if (
    /^(untitled|microsoft \w+ - )|\.(docx?|pdf|tex|dvi)$/i.test(title ?? "")
  ) {
    title = "";
  }
  let authors = info.Author || info.author;
  let year = info.CreationDate?.match(/D:(\d{4})/)?.[1];

  if (!title || !authors) {
    const pages = await Promise.all(
      Array.from({ length: Math.min(3, pdf.numPages) }, async (_, index) => {
        const page = await pdf.getPage(index + 1);
        const content = await page.getTextContent();
        return content.items.filter((item) => "str" in item);
      }),
    );
    // Most papers leave the PDF's Info empty, so the first page's layout names them.
    const header = readPaperHeader(pages[0] ?? []);
    title ||= header.title;
    authors ||= header.authors.join(", ");
    const parsed = parseMetadata(
      // Keeps the line ends, or the text after "Authors: Jane Doe" would count as authors too.
      pages
        .map((items) =>
          items.map((item) => item.str + (item.hasEOL ? "\n" : " ")).join(""),
        )
        .join("\n")
        .replace(/ +/g, " "),
      fallback,
    );
    title ||= parsed.title;
    // Ordinary text can also start a line with "by", so only names count.
    authors ||= parsed.authors.filter(isName).join(", ");
    year ||= parsed.year?.toString();
  }

  return {
    title: cleanTitle(title || fallback.title),
    authors: normalizeAuthors(authors),
    year: year ? Number(year) : null,
  };
}

/** The file's SHA-256 as lowercase hex, which POST /upload takes as contentSha256. */
async function sha256Hex(file: File): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    await file.arrayBuffer(),
  );

  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

/** Trades the Shoo token from the callback for a 30-day cheapkb session. */
async function startSession(shooToken: string, userId: string): Promise<void> {
  const response = await fetch(`${apiUrl()}/session`, {
    method: "POST",
    headers: { Authorization: `Bearer ${shooToken}` },
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  });
  const data: Record<string, unknown> = await response.json().catch(() => ({}));
  if (!response.ok || typeof data.token !== "string") {
    throw new Error(String(data.error || `HTTP ${response.status}`));
  }
  const session: Identity = {
    token: data.token,
    userId: userId,
    expiresAt: Number(data.expiresAt),
    profile: getUserProfile(shooToken),
  };
  localStorage.setItem(SESSION_KEY, JSON.stringify(session));
}

function cleanTitle(title: string | undefined): string {
  return title?.trim().replace(/\s+/g, " ").slice(0, 200) ?? "";
}

/** Whether a local document the server did not list stays: one outside what the list covers,
 * or a recent upload or failure the list has yet to show. */
function keepsLocal(
  document: Document,
  covered: boolean,
  updatedAt: number,
): boolean {
  if (!covered) return true;
  // The API gives every listed row a chunkCount, so this one was listed and is now deleted.
  if (document.chunkCount !== undefined) return false;
  const maxAge =
    document.status === "FAILED"
      ? FAILED_DOCUMENT_MAX_AGE_MS
      : PENDING_DOCUMENT_MAX_AGE_MS;

  return (
    Date.now() - updatedAt < maxAge &&
    (document.status === "FAILED" || isActiveStatus(document.status))
  );
}

/** Trims upload metadata to the upload handler's limits, so long PDF metadata
 * or file names still sync instead of failing validation. */
function limitUploadValues(
  values: Parameters<typeof uploadDocument>[2],
): Parameters<typeof uploadDocument>[2] {
  const authors = values.authors
    ?.map((author) => author.trim().slice(0, 100))
    .filter(Boolean)
    .slice(0, 20);
  const tags = values.tags
    ?.map((tag) => tag.trim().slice(0, 100))
    .filter(Boolean)
    .slice(0, 20);
  const { year } = values;
  const title = values.title.trim().slice(0, 200);
  // The upload handler caps title, tags and authors at 1,200 UTF-8 bytes together;
  // drop authors, then tags, from the end until they fit.
  while (metadataBytes(title, tags, authors) > MAX_METADATA_BYTES) {
    if (authors?.length) authors.pop();
    else if (tags?.length) tags.pop();
    else break;
  }

  return {
    authors: authors?.length ? authors : undefined,
    tags: tags?.length ? tags : undefined,
    title: title,
    year:
      year && Number.isInteger(year) && year >= 1000 && year <= 9999
        ? year
        : undefined,
  };
}

function metadataBytes(
  title: string,
  tags: string[] | undefined,
  authors: string[] | undefined,
): number {
  return new TextEncoder().encode(
    JSON.stringify([title, tags ?? [], authors ?? []]),
  ).length;
}

function normalizeAuthors(authors: string | string[] | undefined): string[] {
  if (!authors) return [];
  if (Array.isArray(authors)) {
    return authors.map((author) => author.trim()).filter(Boolean);
  }

  return authors
    .split(/[,;]|\band\b|\//i)
    .map((author) => author.trim())
    .filter(Boolean);
}

// Tags stored before colors existed come back without one.
function normalizeTag(tag: Tag): Tag {
  return {
    ...tag,
    color: TAG_COLORS.includes(tag.color) ? tag.color : DEFAULT_TAG_COLOR,
  };
}

/** Picks a title, year and authors out of text, falling back to the defaults. */
function parseMetadata(
  text: string,
  fallback: { title: string; year: number | null; authors: string[] },
): { title: string; year: number | null; authors: string[] } {
  const heading = text.match(/^#\s+(.+)$/m)?.[1];
  const title = text.match(/(?:title|subject)\s*[:-]\s*(.+)/i)?.[1];
  const author =
    text.match(/(?:author|authors)\s*[:-]\s*(.+)/i)?.[1] ??
    text.match(/(?:^|\n)[^\S\n]*by\s+([^\n]{2,80})(?:\n|$)/i)?.[1];
  const year = text.match(/(?:^|\D)(19\d{2}|20\d{2})(?:\D|$)/)?.[1];

  return {
    title: cleanTitle(title || heading || fallback.title),
    authors: normalizeAuthors(author),
    year: year ? Number(year) : null,
  };
}

function readSession(): Identity | null {
  try {
    const session = JSON.parse(localStorage.getItem(SESSION_KEY) ?? "null");
    return session && typeof session.token === "string"
      ? (session as Identity)
      : null;
  } catch {
    return null;
  }
}

/** Restores the PKCE verifier from its localStorage backup if it matches. */
function restorePkceVerifier(callbackState: string | null): void {
  if (sessionStorage.getItem(SHOO_PKCE_KEY)) return;
  const rawBackup = localStorage.getItem(SHOO_PKCE_BACKUP_KEY);
  if (!rawBackup) return;

  try {
    const backup: PkceBackup = JSON.parse(rawBackup);
    const isValid =
      backup.state === callbackState &&
      typeof backup.verifier === "string" &&
      typeof backup.createdAt === "number" &&
      Date.now() - backup.createdAt <= SHOO_PKCE_MAX_AGE_MS;
    if (isValid) sessionStorage.setItem(SHOO_PKCE_KEY, rawBackup);
    else localStorage.removeItem(SHOO_PKCE_BACKUP_KEY);
  } catch {
    localStorage.removeItem(SHOO_PKCE_BACKUP_KEY);
  }
}

// Created on first use, because the client reads window.location.
function shoo(): ShooAuthClient {
  shooClient ??= createShooAuth({
    callbackPath: SHOO_CALLBACK_PATH,
    requestPii: true,
  });

  return shooClient;
}
