import { Notices, type Notice } from "@/components/Notices";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty";
import {
  addDocuments,
  apiCall,
  getIdentity,
  getUsageSummary,
  handleSignInCallback,
  isActiveStatus,
  mergeDocuments,
  readPendingDocuments,
  SHOO_CALLBACK_PATH,
  SIGNED_IN_KEY,
  startSignIn,
  writePendingDocuments,
} from "@/lib/client";
import { loadPostHog, posthog } from "@/lib/posthog";
import { isListed } from "@/lib/folders";
import type {
  Document,
  FolderSummary,
  Identity,
  UsageSummary,
} from "@/lib/types";
import { LogIn } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

const NOTICE_MS = 6000;
// Documents per page as the table and tree load more; an account holds at most MAX_DOCUMENTS.
const PAGE_SIZE = 100;
const MAX_DOCUMENTS = 1000;
const POLL_MS = 3000;
// A small file is indexed within about two seconds of its upload, so the first polls come sooner.
const FIRST_POLLS_MS = [1000, 2000];
// After QUIET_MS without a change, only every fifth tick polls, so every 15 seconds.
const QUIET_MS = 120_000;
const QUIET_TICKS = 5;
// The most documents one delete call takes. Each call's rows show Deleting as it is sent.
const DELETE_BATCH = 100;

/** A document a delete call could not delete, with what deleting it alone would answer. */
interface DeleteFailure {
  documentId: string;
  error: string;
  status: number;
}

/** Root component: signed-out screen, or the documents workspace with its settings. */
export default function App(): React.JSX.Element {
  // Read up front so a signed-in user never sees the sign-in card first.
  const [identity, setIdentity] = useState<Identity | null>(() =>
    window.location.pathname === SHOO_CALLBACK_PATH ? null : getIdentity(),
  );
  const [documents, setDocuments] = useState<Document[]>([]);
  // Folders made on purpose or by a rename; folders holding documents come from their paths.
  const [folders, setFolders] = useState<string[]>([]);
  const [summaries, setSummaries] = useState<FolderSummary[]>([]);
  // Each listed folder's next page cursor, or null once it has every document.
  const [pages, setPages] = useState<Record<string, string | null>>({});
  const [loadingDocuments, setLoadingDocuments] = useState(false);
  const [selectedDocument, setSelectedDocument] = useState<Document | null>(
    null,
  );
  const [selectedDocumentData, setSelectedDocumentData] = useState<Record<
    string,
    unknown
  > | null>(null);
  const [usage, setUsage] = useState<UsageSummary | null>(null);
  const [notices, setNotices] = useState<Notice[]>([]);
  // Imported once signed in, so signed-out visitors never download the workspace.
  // Not React.lazy: Suspense holds a revealed boundary back by up to 300 ms.
  const [workspace, setWorkspace] = useState<
    typeof import("@/components/Workspace") | null
  >(null);
  // When documents last changed or something other than a poll reloaded them.
  const activeAt = useRef(0);
  const documentsRef = useRef(documents);
  const noticesRef = useRef(notices);
  const documentRequest = useRef(0);
  const documentsRequest = useRef(0);
  const foldersRequest = useRef(0);
  const listedRef = useRef<Document[]>([]);
  const pageRequests = useRef(new Map<string, Promise<boolean>>());
  const pagesRef = useRef(pages);
  const summariesRef = useRef(summaries);
  const usageRequest = useRef(0);
  const hadInflight = useRef(false);
  const hasInflight = documents.some(
    (document) =>
      document.inFlight ||
      typeof document.movingTo === "string" ||
      isActiveStatus(document.status) ||
      (document.status === "DELETING" && !document.lastError),
  );
  const loadingDocument =
    selectedDocument !== null && selectedDocumentData === null;

  useEffect(() => {
    documentsRef.current = documents;
    activeAt.current = Date.now();
  }, [documents]);

  useEffect(() => {
    noticesRef.current = notices;
  }, [notices]);

  const dismissNotice = useCallback((id: string): void => {
    setNotices((current) => current.filter((notice) => notice.id !== id));
  }, []);

  // Shows an error at the top of the screen. A repeat replaces the one shown
  // with a fresh timer, and a notice with a retry stays until used or closed.
  const notify = useCallback(
    (title: string, message: string, retry?: () => void): void => {
      const id = crypto.randomUUID();
      // Polls repeat a failure every few seconds; count it once while it is shown.
      const shown = noticesRef.current.some(
        (notice) => notice.title === title && notice.message === message,
      );
      if (!shown) posthog.capture("error_shown", { title: title });
      setNotices((current) => [
        ...current.filter(
          (notice) => notice.title !== title || notice.message !== message,
        ),
        { id: id, message: message, retry: retry, title: title },
      ]);
      if (!retry) window.setTimeout(() => dismissNotice(id), NOTICE_MS);
    },
    [dismissNotice],
  );

  const request = useCallback(
    (
      method: string,
      path: string,
      body?: Record<string, unknown>,
    ): Promise<Record<string, unknown>> =>
      apiCall(identity?.token ?? "", method, path, body),
    [identity?.token],
  );

  // Loads usage on sign-in and after uploads and deletes.
  const refreshUsage = useCallback(
    async function refresh(): Promise<void> {
      if (!identity?.token) return;
      const requestId = usageRequest.current + 1;
      usageRequest.current = requestId;
      try {
        const data = await getUsageSummary(identity.token);
        if (requestId !== usageRequest.current) return;
        setUsage(data);
      } catch (error) {
        if (requestId !== usageRequest.current) return;
        notify("Couldn't load usage", (error as Error).message, refresh);
      }
    },
    [identity?.token, notify],
  );

  // A quiet poll keeps the same arrays, so nothing that reads them renders again.
  const applySummaries = useCallback((next: FolderSummary[]): void => {
    const listed = keepEqual(summariesRef.current, next);
    summariesRef.current = listed;
    setSummaries(listed);
    setFolders((current) => {
      const paths = listed.map((summary) => summary.path).filter(Boolean);
      return current.join("\n") === paths.join("\n") ? current : paths;
    });
  }, []);

  // The folder tree and its counts; polls and reloads overlap, so only the newest applies.
  const loadFolders = useCallback(
    async function load(): Promise<void> {
      if (!identity?.token) return;
      const requestId = foldersRequest.current + 1;
      foldersRequest.current = requestId;
      try {
        const data = await request("GET", "/folders");
        if (requestId !== foldersRequest.current) return;
        if (Array.isArray(data.folders)) {
          applySummaries(data.folders as FolderSummary[]);
        }
      } catch (error) {
        if (requestId !== foldersRequest.current) return;
        notify("Couldn't load folders", (error as Error).message, () => load());
      }
    },
    [applySummaries, identity?.token, notify, request],
  );

  // Refreshes every loaded document: all created since the oldest one, or the first page when
  // none are loaded yet. Polls and reloads can overlap; only the newest response is applied.
  const loadList = useCallback(
    async function load(showLoading = false): Promise<void> {
      if (!identity?.token) return;
      const requestId = documentsRequest.current + 1;
      documentsRequest.current = requestId;
      if (showLoading) setLoadingDocuments(true);
      const since = oldestLoaded(documentsRef.current, pagesRef.current);
      try {
        const data = await request(
          "GET",
          since
            ? `/documents?since=${encodeURIComponent(since)}`
            : `/documents?limit=${PAGE_SIZE}`,
        );
        if (requestId !== documentsRequest.current) return;
        const listed = keepEqual(
          listedRef.current,
          (data.documents as Document[]) || [],
        );
        listedRef.current = listed;
        const cursor = typeof data.cursor === "string" ? data.cursor : null;
        // A first page covers what is newer than its last document, or everything when it ends.
        const from =
          since ?? (cursor ? listed[listed.length - 1]?.createdAt : undefined);
        setDocuments((current) =>
          mergeDocuments(current, listed, (document) =>
            from ? (document.createdAt ?? "") >= from : true,
          ),
        );
        if (Array.isArray(data.summaries)) {
          applySummaries(data.summaries as FolderSummary[]);
        }
        if (!since) {
          pagesRef.current = { "": cursor };
          setPages(pagesRef.current);
        }
      } catch (error) {
        if (requestId !== documentsRequest.current) return;
        notify("Couldn't load documents", (error as Error).message, () =>
          load(true),
        );
      } finally {
        if (requestId === documentsRequest.current) setLoadingDocuments(false);
      }
    },
    [applySummaries, identity?.token, notify, request],
  );

  // A refresh gets the folder counts with its documents. The first load asks for the tree and
  // the first page side by side, so each shows as soon as it lands.
  const loadDocuments = useCallback(
    async (showLoading = false, polled = false): Promise<void> => {
      if (!polled) activeAt.current = Date.now();
      if (oldestLoaded(documentsRef.current, pagesRef.current)) {
        await loadList(showLoading);
        return;
      }
      await Promise.all([loadFolders(), loadList(showLoading)]);
    },
    [loadFolders, loadList],
  );

  /** Loads a folder's next page, once at a time per folder, and says whether it worked. Used
   * as the table nears its last row, by the tree's "more" row, and for the rest of a folder. */
  const loadMore = useCallback(
    function more(folder: string, limit = PAGE_SIZE): Promise<boolean> {
      const running = pageRequests.current.get(folder);
      if (running) return running;
      if (isListed(pagesRef.current, folder)) return Promise.resolve(true);
      const cursor = pagesRef.current[folder];
      const query = new URLSearchParams({ limit: String(limit) });
      if (folder) query.set("folder", folder);
      if (cursor) query.set("cursor", cursor);
      const run = request("GET", `/documents?${query}`)
        .then((data) => {
          const page = (data.documents as Document[]) || [];
          setDocuments((current) => addDocuments(current, page));
          pagesRef.current = {
            ...pagesRef.current,
            [folder]: typeof data.cursor === "string" ? data.cursor : null,
          };
          setPages(pagesRef.current);
          return true;
        })
        .catch((error: Error) => {
          notify("Couldn't load more documents", error.message, () => {
            void more(folder, limit);
          });
          return false;
        })
        .finally(() => pageRequests.current.delete(folder));
      pageRequests.current.set(folder, run);

      return run;
    },
    [notify, request],
  );

  /** Forgets that the folders above a path have every document, once a folder that may not
   * moves in under them. */
  const unlist = useCallback((path: string): void => {
    const kept = Object.entries(pagesRef.current).filter(
      ([folder, cursor]) =>
        !(folder && cursor === null && path.startsWith(folder)),
    );
    if (kept.length === Object.keys(pagesRef.current).length) return;
    pagesRef.current = Object.fromEntries(kept);
    setPages(pagesRef.current);
  }, []);

  /** Loads the rest of a folder in one request, so search, sort and filters see all of it. */
  const loadAll = useCallback(
    async (folder: string): Promise<void> => {
      while (!isListed(pagesRef.current, folder)) {
        if (!(await loadMore(folder, MAX_DOCUMENTS))) return;
      }
    },
    [loadMore],
  );

  useEffect(() => {
    /** Finishes a sign-in redirect if present, then restores the stored session. */
    async function initialize(): Promise<void> {
      if (!import.meta.env.VITE_API_URL) {
        notify("App is not configured", "The API URL is missing.");
        return;
      }
      try {
        if (await handleSignInCallback()) return;
      } catch (error) {
        notify("Sign-in failed", (error as Error).message);
      }
      const currentIdentity = getIdentity();
      setIdentity(currentIdentity);
      if (currentIdentity) {
        posthog.identify(currentIdentity.userId, {
          email: currentIdentity.profile.email,
          name: currentIdentity.profile.name,
        });
        if (sessionStorage.getItem(SIGNED_IN_KEY)) {
          sessionStorage.removeItem(SIGNED_IN_KEY);
          posthog.capture("user_signed_in");
        }
        setDocuments(readPendingDocuments());
      }
    }
    initialize();
  }, [notify]);

  useEffect(() => {
    if (!identity?.token) return;
    import("@/components/Workspace")
      .then(setWorkspace)
      .catch((error: Error) => {
        // Neither screen mounts now, so analytics is released here to report this error.
        loadPostHog();
        notify("Couldn't load the app", error.message);
      });
  }, [identity?.token, notify]);

  useEffect(() => {
    if (identity?.token) loadDocuments(true);
  }, [identity?.token, loadDocuments]);

  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- loads usage from the API when the session changes
    refreshUsage();
  }, [refreshUsage]);

  // Polls while anything is in flight, skipping hidden tabs. One poll runs at a time, since a
  // newer request discards the older response and slow ones would never show.
  useEffect(() => {
    if (!hasInflight) return;
    let running = false;
    let ticks = 0;
    function poll(): void {
      ticks += 1;
      const quiet = Date.now() - activeAt.current >= QUIET_MS;
      if (running || window.document.hidden) return;
      if (quiet && ticks < QUIET_TICKS) return;
      ticks = 0;
      running = true;
      loadDocuments(false, true).finally(() => {
        running = false;
      });
    }
    const timer = window.setInterval(poll, POLL_MS);
    const first = FIRST_POLLS_MS.map((ms) => window.setTimeout(poll, ms));
    return () => {
      window.clearInterval(timer);
      for (const id of first) window.clearTimeout(id);
    };
  }, [hasInflight, loadDocuments]);

  // Storage is counted after S3 receives the file, so usage reloads once processing settles.
  useEffect(() => {
    if (hadInflight.current && !hasInflight) refreshUsage();
    hadInflight.current = hasInflight;
  }, [hasInflight, refreshUsage]);

  // Catches up when the tab is shown again, including documents an agent added over MCP.
  useEffect(() => {
    function catchUp(): void {
      if (window.document.hidden) return;
      loadDocuments(false);
      refreshUsage();
    }
    window.document.addEventListener("visibilitychange", catchUp);
    return () =>
      window.document.removeEventListener("visibilitychange", catchUp);
  }, [loadDocuments, refreshUsage]);

  /** Clears the detail dialog; a request still in flight is ignored. */
  const closeDocument = useCallback((): void => {
    documentRequest.current += 1;
    setSelectedDocument(null);
    setSelectedDocumentData(null);
  }, []);

  async function deleteAllData(): Promise<void> {
    try {
      await request("DELETE", "/account/data");
      posthog.capture("account_data_deleted");
      await loadDocuments();
      refreshUsage();
    } catch (error) {
      notify("Couldn't delete your data", (error as Error).message);
      // Rethrown so the settings dialog stays open on failure.
      throw error;
    }
  }

  /**
   * Marks a document as deleting and deletes it; on failure it restores the row.
   * Returns false instead of throwing, so bulk deletes can collect failures.
   */
  const deleteDocument = useCallback(
    async (documentId: string, refresh = true): Promise<boolean> => {
      const now = new Date().toISOString();
      const deletedSnapshot = documentsRef.current.find(
        (document) => document.documentId === documentId,
      );
      setDocuments((current) =>
        current.map((document) => {
          return document.documentId === documentId
            ? {
                ...document,
                lastError: null,
                status: "DELETING",
                updatedAt: now,
              }
            : document;
        }),
      );
      try {
        await request("DELETE", `/documents/${encodeURIComponent(documentId)}`);
        posthog.capture("document_deleted", {
          mime_type: deletedSnapshot?.mimeType,
          status: deletedSnapshot?.status,
        });
        if (refresh) {
          await loadDocuments();
          refreshUsage();
        }
        return true;
      } catch (error) {
        const { message, status } = error as Error & { status?: number };
        // Built from the newest rows, so deletes finishing together keep each other's changes.
        setDocuments((current) => {
          let restored = current;
          if (
            deletedSnapshot &&
            current.some((document) => document.documentId === documentId)
          ) {
            restored = current.map((document) => {
              return document.documentId === documentId
                ? deletedSnapshot
                : document;
            });
          } else if (deletedSnapshot) {
            restored = [deletedSnapshot, ...current];
          }
          writePendingDocuments(restored);

          return restored;
        });
        // A delete that stops partway answers 500 without a message.
        notify(
          "Delete failed",
          status === 500 ? "It did not finish. Please try again." : message,
        );
        if (refresh) await loadDocuments();
        return false;
      }
    },
    [loadDocuments, notify, refreshUsage, request],
  );

  /** Deletes up to DELETE_BATCH documents in one call and returns the ids that failed, whose
   * rows it puts back. Returns null when the call itself failed, so nothing more is sent. */
  async function deleteBatch(documentIds: string[]): Promise<string[] | null> {
    const now = new Date().toISOString();
    const before = new Map(
      documentsRef.current
        .filter((document) => documentIds.includes(document.documentId))
        .map((document) => [document.documentId, document]),
    );
    const send = (): Promise<Record<string, unknown>> =>
      request("DELETE", "/folders", { documentIds: documentIds });
    const restore = (failedIds: string[]): void =>
      setDocuments((current) => {
        const restored = current.map((document) =>
          failedIds.includes(document.documentId)
            ? (before.get(document.documentId) ?? document)
            : document,
        );
        writePendingDocuments(restored);

        return restored;
      });
    setDocuments((current) =>
      current.map((document) =>
        before.has(document.documentId)
          ? { ...document, lastError: null, status: "DELETING", updatedAt: now }
          : document,
      ),
    );
    let data: Record<string, unknown>;
    try {
      // Sent again once when no clear answer came: a repeat finishes what a cut-off call began.
      data = await send().catch((error: Error & { status?: number }) => {
        if (error.status && error.status < 500) throw error;
        return send();
      });
    } catch (error) {
      const { message, status } = error as Error & { status?: number };
      restore(documentIds);
      // A server error has no message of its own to show.
      notify(
        "Delete failed",
        status && status >= 500
          ? "It did not finish. Please try again."
          : message,
      );
      return null;
    }
    // A document that is already gone (404) is what was asked for, so its row leaves too.
    const failed = (data.failed as DeleteFailure[]).filter(
      (failure) => failure.status !== 404,
    );
    const failedIds = failed.map((failure) => failure.documentId);
    if (failed.length) restore(failedIds);
    for (const error of new Set(failed.map((failure) => failure.error))) {
      notify("Delete failed", error);
    }
    for (const [documentId, document] of before) {
      if (failedIds.includes(documentId)) continue;
      posthog.capture("document_deleted", {
        mime_type: document.mimeType,
        status: document.status,
      });
    }

    return failedIds;
  }

  /** Deletes documents a batch at a time and returns the ids that failed, in the order given.
   * A single one waits for its delete to finish, as deleting it from its row does. */
  async function deleteDocuments(documentIds: string[]): Promise<string[]> {
    const failed: string[] = [];
    if (documentIds.length === 1) {
      const [documentId] = documentIds;
      if (!(await deleteDocument(documentId, false))) failed.push(documentId);
    } else {
      for (let sent = 0; sent < documentIds.length; sent += DELETE_BATCH) {
        const batch = documentIds.slice(sent, sent + DELETE_BATCH);
        const failedIds = await deleteBatch(batch);
        if (!failedIds) {
          failed.push(...documentIds.slice(sent));
          break;
        }
        failed.push(...failedIds);
      }
    }
    await loadDocuments();
    if (failed.length < documentIds.length) refreshUsage();

    return failed;
  }

  /** Queues a document for reindexing and restores its row on failure. */
  const reindexDocument = useCallback(
    async (documentId: string): Promise<void> => {
      const previous = documentsRef.current.find(
        (document) => document.documentId === documentId,
      );
      const queued: Document = {
        ...previous,
        documentId: documentId,
        inFlight: true,
        lastError: null,
        status: "QUEUED",
      };
      setDocuments((current) =>
        current.map((document) => {
          return document.documentId === documentId ? queued : document;
        }),
      );
      try {
        await request(
          "POST",
          `/documents/${encodeURIComponent(documentId)}/reindex`,
        );
        posthog.capture("document_reindexed");
        await loadDocuments();
      } catch (error) {
        // A poll may have added rows or refreshed this one since; both are kept.
        setDocuments((current) =>
          current.map((document) => {
            return document === queued && previous ? previous : document;
          }),
        );
        notify("Reindex failed", (error as Error).message);
      }
    },
    [loadDocuments, notify, request],
  );

  /** Opens the detail dialog for a document and loads its full record. Used by row and
   * citation clicks; a newer call wins over an older one still in flight. */
  const showDocument = useCallback(
    async (documentId: string): Promise<void> => {
      const requestId = documentRequest.current + 1;
      documentRequest.current = requestId;
      const document = documentsRef.current.find(
        (current) => current.documentId === documentId,
      );
      setSelectedDocument(
        document || { documentId: documentId, status: "", title: documentId },
      );
      setSelectedDocumentData(null);
      try {
        const data = await request(
          "GET",
          // file=1 adds the signed link the sheet previews the file from; chunks=0 leaves out
          // the chunk rows, since the sheet shows only their count.
          `/documents/${encodeURIComponent(documentId)}?file=1&chunks=0`,
        );
        if (requestId === documentRequest.current) {
          setSelectedDocumentData(data);
        }
      } catch (error) {
        if (requestId === documentRequest.current) {
          closeDocument();
          notify("Couldn't load document details", (error as Error).message);
        }
      }
    },
    [closeDocument, notify, request],
  );

  async function signIn(): Promise<void> {
    // Handed to PostHog before the redirect, which would drop a queued event.
    await posthog.captureNow("sign_in_started", undefined, {
      send_instantly: true,
      transport: "sendBeacon",
    });
    try {
      await startSignIn();
    } catch {
      notify("Sign-in failed", "Could not start sign-in. Please try again.");
    }
  }

  if (!identity?.token) {
    return (
      <>
        <Notices notices={notices} onDismiss={dismissNotice} />
        <Guest onSignIn={signIn} />
      </>
    );
  }

  // Until the workspace chunk arrives only notices show. They render outside #root,
  // so it stays empty and the boot shell keeps its frame on screen.
  if (!workspace) {
    return createPortal(
      <Notices notices={notices} onDismiss={dismissNotice} />,
      document.body,
    );
  }

  const { default: Workspace } = workspace;

  return (
    <Workspace
      closeDocument={closeDocument}
      deleteAllData={deleteAllData}
      deleteDocument={deleteDocument}
      deleteDocuments={deleteDocuments}
      dismissNotice={dismissNotice}
      documents={documents}
      folders={folders}
      identity={identity}
      loadAll={loadAll}
      loadDocuments={loadDocuments}
      loadMore={loadMore}
      loadingDocument={loadingDocument}
      loadingDocuments={loadingDocuments}
      notices={notices}
      notify={notify}
      pages={pages}
      refreshUsage={refreshUsage}
      reindexDocument={reindexDocument}
      selectedDocument={selectedDocument}
      selectedDocumentData={selectedDocumentData}
      setDocuments={setDocuments}
      setFolders={setFolders}
      showDocument={showDocument}
      summaries={summaries}
      unlist={unlist}
      usage={usage}
    />
  );
}

/** The current list when the next equals it. React keeps a poll that changes nothing until the
 * next render, so equal answers share one list instead of piling up in an idle tab. */
function keepEqual<T>(current: T[], next: T[]): T[] {
  return JSON.stringify(current) === JSON.stringify(next) ? current : next;
}

/** The time a refresh covers from: the oldest loaded document's upload, or the start once all are
 * loaded. Undefined before the first list lands or when nothing is loaded. */
function oldestLoaded(
  documents: Document[],
  pages: Record<string, string | null>,
): string | undefined {
  if (!("" in pages)) return undefined;
  let oldest: string | undefined;
  for (const { createdAt } of documents) {
    if (createdAt && (!oldest || createdAt < oldest)) oldest = createdAt;
  }

  // A new upload's row has this browser's time, often later than the server's, so asking since
  // then would miss it. With every document loaded, asking for all of them costs no more.
  return oldest && pages[""] === null ? new Date(0).toISOString() : oldest;
}

/** Signed-out screen with the Google sign-in button, shown until a token exists.
 * It keeps the workspace card's frame, which the boot shell in index.html paints first. */
function Guest({ onSignIn }: { onSignIn: () => void }): React.JSX.Element {
  useEffect(loadPostHog, []);

  return (
    <main className="flex min-h-dvh flex-col px-3 pt-3">
      <Card className="flex-1" size="sm" variant="page">
        <CardHeader>
          <div className="flex h-9 items-center gap-2">
            <img alt="" className="size-6" src="/icon.svg" />
            <p className="font-semibold">cheapkb</p>
          </div>
        </CardHeader>
        <CardContent className="flex flex-1">
          <Empty>
            <EmptyHeader>
              <EmptyTitle>Sign in</EmptyTitle>
              <EmptyDescription>
                Continue to your private knowledge base.
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button className="cursor-pointer" onClick={onSignIn}>
                <LogIn data-icon="inline-start" /> Continue with Google
              </Button>
            </EmptyContent>
          </Empty>
        </CardContent>
      </Card>
    </main>
  );
}
