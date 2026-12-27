import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

import { JSDOM, VirtualConsole } from "jsdom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  addDocuments,
  apiCall,
  closePdfWorkers,
  countProcessingDocuments,
  extractMetadata,
  formatRelativeDate,
  getIdentity,
  getFileMimeType,
  getUserProfile,
  mergeDocuments,
  readPendingDocuments,
  updateDocumentTags,
  uploadDocument,
  validateUploadFile,
} from "../web/src/lib/client";

import {
  folderCounts,
  folderPaths,
  isValidFolderPath,
  parentOf,
  validateFolderName,
} from "../web/src/lib/folders";
import { readPaperHeader } from "../web/src/lib/pdf-header";
import type { Document } from "../web/src/lib/types";
import { formatPercent } from "../web/src/lib/utils";

const API_URL = "https://api.cheapkb.test/v1";
const PENDING_DOCUMENTS_KEY = "cheapkb_pending_documents";
const POSTHOG_KEY = "phc_test";
// Stands in for the lazily imported PostHog chunk and records what reaches it.
const fakePostHog = vi.hoisted(() => {
  const calls: string[] = [];
  return {
    calls: calls,
    client: {
      capture: (event: string): void => {
        calls.push(`capture ${event}`);
      },
      identify: (id: string): void => {
        calls.push(`identify ${id}`);
      },
      init: (key: string): void => {
        calls.push(`init ${key}`);
      },
      reset: (): void => {
        calls.push("reset");
      },
    },
  };
});

vi.mock("../web/node_modules/posthog-js/dist/module.no-external.js", () => ({
  default: fakePostHog.client,
}));

// The app without its workspace UI: shows each document's status as plain text.
const fakeWorkspace = vi.hoisted(() => ({
  deleteDocument: async (_documentId: string): Promise<boolean> => true,
  deleteDocuments: async (_documentIds: string[]): Promise<string[]> => [],
  notices: [] as string[],
  reindexDocument: async (_documentId: string): Promise<void> => {},
  setDocuments: (_documents: Document[]): void => {},
}));
vi.mock("../web/src/components/Workspace", () => ({
  default: (props: {
    deleteDocument: (documentId: string) => Promise<boolean>;
    deleteDocuments: (documentIds: string[]) => Promise<string[]>;
    documents: Document[];
    notices: Array<{ message: string }>;
    reindexDocument: (documentId: string) => Promise<void>;
    setDocuments: (documents: Document[]) => void;
  }): string => {
    fakeWorkspace.deleteDocument = props.deleteDocument;
    fakeWorkspace.notices = props.notices.map((notice) => notice.message);
    fakeWorkspace.deleteDocuments = props.deleteDocuments;
    fakeWorkspace.reindexDocument = props.reindexDocument;
    fakeWorkspace.setDocuments = props.setDocuments;
    return props.documents.map((document) => document.status).join();
  },
}));
// Stands in for the lazily imported pdf.js: a file's text says whether it reads, fails or hangs.
const fakePdf = vi.hoisted(() => {
  const calls: string[] = [];
  class PDFWorker {
    static created = 0;
    id = (PDFWorker.created += 1);
    promise = Promise.resolve();
    destroy(): void {
      calls.push(`end worker ${this.id}`);
    }
  }
  return {
    calls: calls,
    module: {
      GlobalWorkerOptions: {},
      PDFWorker: PDFWorker,
      getDocument: (source: { data: ArrayBuffer; worker: PDFWorker }) => {
        const kind = new TextDecoder().decode(source.data);
        calls.push(`${kind} on worker ${source.worker.id}`);
        const lines = kind.split("\n").slice(1);
        const info = lines.length
          ? {}
          : { Author: "Ada Lovelace", Title: "Read title" };
        // As pdf.js reports text: each word and space its own item, the last ending the line.
        const items = lines.flatMap((line, row) =>
          line.split(/( )/).map((str, index, words) => ({
            hasEOL: index === words.length - 1,
            str: str,
            transform: [12, 0, 0, 12, 72 + index * 60, 700 - row * 20],
            width: 50,
          })),
        );
        const pdf = {
          getMetadata: async () => ({ info: info }),
          getPage: async () => ({
            getTextContent: async () => ({ items: items }),
          }),
          numPages: 1,
        };
        return {
          destroy: async () => void calls.push(`destroy ${kind}`),
          promise:
            kind === "hangs"
              ? new Promise(() => {})
              : kind === "corrupt"
                ? Promise.reject(new Error("Invalid PDF structure."))
                : Promise.resolve(pdf),
        };
      },
    },
  };
});

vi.mock("../web/node_modules/pdfjs-dist", () => fakePdf.module);

describe("frontend", () => {
  let originalWindow: any;
  let originalDocument: any;
  let originalLocalStorage: any;
  let originalSessionStorage: any;
  let originalFormData: any;
  let originalFetch: any;
  let originalViteApiUrl: string | undefined;

  beforeEach(() => {
    const dom = new JSDOM("", { url: "https://cheapkb.test" });
    originalWindow = globalThis.window;
    originalDocument = globalThis.document;
    originalLocalStorage = globalThis.localStorage;
    originalSessionStorage = globalThis.sessionStorage;
    originalFormData = globalThis.FormData;
    originalFetch = globalThis.fetch;
    originalViteApiUrl =
      (import.meta.env as Record<string, string | undefined>).VITE_API_URL ??
      process.env.VITE_API_URL;

    globalThis.window = dom.window as unknown as Window &
      typeof globalThis.window;
    globalThis.document = dom.window.document as unknown as Document &
      typeof globalThis.document;
    globalThis.localStorage = dom.window.localStorage as unknown as Storage;
    globalThis.sessionStorage = dom.window.sessionStorage as unknown as Storage;
    globalThis.FormData = dom.window.FormData as unknown as typeof FormData;
    process.env.VITE_API_URL = API_URL;
    Object.assign(import.meta.env as Record<string, string | undefined>, {
      VITE_API_URL: API_URL,
    });
  });

  afterEach(() => {
    globalThis.window = originalWindow;
    globalThis.document = originalDocument;
    globalThis.localStorage = originalLocalStorage;
    globalThis.sessionStorage = originalSessionStorage;
    globalThis.FormData = originalFormData;
    globalThis.fetch = originalFetch;
    vi.useRealTimers();
    if (originalViteApiUrl === undefined) {
      delete process.env.VITE_API_URL;
    } else {
      process.env.VITE_API_URL = originalViteApiUrl;
    }
    if (originalViteApiUrl === undefined) {
      delete (import.meta.env as Record<string, string | undefined>)
        .VITE_API_URL;
    } else {
      Object.assign(import.meta.env as Record<string, string | undefined>, {
        VITE_API_URL: originalViteApiUrl,
      });
    }
    vi.restoreAllMocks();
  });

  describe("API client", () => {
    const PROFILE = {
      email: "ada@example.com",
      initials: "AL",
      name: "Ada Lovelace",
      picture: "",
    };

    it("treats an expired session as signed out", () => {
      window.localStorage.setItem(
        "cheapkb_session",
        JSON.stringify({
          token: "cks_user-1.fake",
          userId: "user-1",
          expiresAt: Date.now() - 60_000,
          profile: PROFILE,
        }),
      );

      expect(getIdentity()).toBeNull();
      expect(window.localStorage.getItem("cheapkb_session")).toBeNull();
    });

    it("stores the session before leaving the sign-in callback", async () => {
      const events: string[] = [];
      const virtualConsole = new VirtualConsole();
      // jsdom reports each page change as an unimplemented navigation.
      virtualConsole.on("jsdomError", () => {
        events.push("navigate");
      });
      const dom = new JSDOM("", {
        url: "https://cheapkb.test/shoo/callback?code=c&state=s",
        virtualConsole: virtualConsole,
      });
      globalThis.window = dom.window as unknown as Window &
        typeof globalThis.window;
      globalThis.localStorage = dom.window.localStorage as unknown as Storage;
      globalThis.sessionStorage = dom.window
        .sessionStorage as unknown as Storage;
      sessionStorage.setItem(
        "shoo_pkce",
        JSON.stringify({ state: "s", verifier: "v", createdAt: Date.now() }),
      );
      const claims = Buffer.from('{"email":"ada@example.com"}').toString(
        "base64url",
      );
      globalThis.fetch = vi.fn(async (url: string | URL) => {
        events.push(new URL(url).pathname);
        return new Response(
          JSON.stringify(
            String(url).endsWith("/token")
              ? { id_token: `e30.${claims}.sig`, pairwise_sub: "user-1" }
              : { token: "cks_user-1.fake", expiresAt: Date.now() + 60_000 },
          ),
        );
      }) as typeof fetch;
      const { handleSignInCallback } = await import("../web/src/lib/client");

      await handleSignInCallback();

      expect(events).toEqual(["/token", "/v1/session", "navigate"]);
      expect(getIdentity()?.token).toBe("cks_user-1.fake");
    });

    it("sends authenticated JSON requests to the configured API", async () => {
      const fetchMock = vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ documents: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      globalThis.fetch = fetchMock as unknown as typeof fetch;

      await expect(
        apiCall("token", "POST", "/query", { q: "cheap RAG" }),
      ).resolves.toEqual({
        documents: [],
      });
      expect(fetchMock).toHaveBeenCalledWith(
        `${API_URL}/query`,
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ q: "cheap RAG" }),
          headers: expect.objectContaining({ Authorization: "Bearer token" }),
        }),
      );
    });

    it("saves document tags through the PATCH route", async () => {
      const fetchMock = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            tags: ["research"],
            updatedAt: "2026-11-02T12:00:00.000Z",
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        ),
      );
      globalThis.fetch = fetchMock as unknown as typeof fetch;

      await expect(
        updateDocumentTags("token", "doc 1", ["research"]),
      ).resolves.toEqual({
        tags: ["research"],
        updatedAt: "2026-11-02T12:00:00.000Z",
      });
      expect(fetchMock).toHaveBeenCalledWith(
        // The id is encoded, so an id with a space cannot break the path.
        `${API_URL}/documents/doc%201`,
        expect.objectContaining({
          method: "PATCH",
          body: JSON.stringify({ tags: ["research"] }),
        }),
      );
    });

    it("sends an upload request again when the busy gateway turned it away", async () => {
      vi.useFakeTimers();
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({ message: "Too Many Requests" }, { status: 429 }),
        )
        .mockResolvedValueOnce(Response.json({ documentId: "doc-1" }));
      globalThis.fetch = fetchMock as unknown as typeof fetch;

      const sent = apiCall("token", "POST", "/upload", { filename: "a.txt" });
      await vi.runAllTimersAsync();
      vi.useRealTimers();

      await expect(sent).resolves.toEqual({ documentId: "doc-1" });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("attaches the server's error code to a failed request", async () => {
      globalThis.fetch = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            code: "PROCESSING_LIMIT",
            error: "Too many documents processing. Try again when they finish.",
          }),
          { status: 429, headers: { "Content-Type": "application/json" } },
        ),
      ) as unknown as typeof fetch;

      await expect(apiCall("token", "POST", "/upload")).rejects.toMatchObject({
        code: "PROCESSING_LIMIT",
        message: "Too many documents processing. Try again when they finish.",
        status: 429,
      });
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    });

    it("fails on a cut-off success instead of reading it as empty", async () => {
      globalThis.fetch = vi
        .fn()
        .mockResolvedValueOnce(new Response('{"documents":[{"docu'))
        .mockResolvedValueOnce(new Response(null, { status: 204 }))
        .mockResolvedValueOnce(
          new Response("<h1>Bad Gateway</h1>", { status: 502 }),
        ) as unknown as typeof fetch;

      await expect(apiCall("token", "GET", "/documents")).rejects.toThrow(
        "The server's response was cut off. Please retry.",
      );
      await expect(apiCall("token", "DELETE", "/sessions")).resolves.toEqual(
        {},
      );
      await expect(apiCall("token", "GET", "/documents")).rejects.toThrow(
        "HTTP 502",
      );
    });

    it("retries a read once the network settles, but never a write", async () => {
      vi.useFakeTimers();
      const fetchMock = vi
        .fn()
        .mockRejectedValueOnce(new TypeError("Failed to fetch"))
        .mockResolvedValue(
          new Response(JSON.stringify({ documents: [] }), { status: 200 }),
        );
      globalThis.fetch = fetchMock as unknown as typeof fetch;

      const read = apiCall("token", "GET", "/documents");
      await vi.advanceTimersByTimeAsync(1000);
      await expect(read).resolves.toEqual({ documents: [] });
      expect(fetchMock).toHaveBeenCalledTimes(2);

      fetchMock.mockReset();
      fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
      await expect(apiCall("token", "POST", "/folders")).rejects.toThrow(
        "Network error. Please check your connection.",
      );
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("rejects requests without an identity token", async () => {
      await expect(apiCall("", "GET", "/documents")).rejects.toThrow(
        "Not signed in",
      );
    });

    it("reads the signed profile used by the user menu", () => {
      const payload = Buffer.from(
        JSON.stringify({
          email: "user@example.com",
          name: "Cheap KB",
          picture: "https://example.com/avatar.png",
        }),
      ).toString("base64url");

      expect(getUserProfile(`header.${payload}.signature`)).toEqual({
        email: "user@example.com",
        initials: "CK",
        name: "Cheap KB",
        picture: "https://example.com/avatar.png",
      });
    });
  });

  describe("upload flow", () => {
    it("rejects an oversized image before requesting a presigned form", async () => {
      const fetchMock = vi.fn();
      globalThis.fetch = fetchMock as unknown as typeof fetch;
      const file = {
        name: "large.png",
        size: 5 * 1024 * 1024 + 1,
        type: "image/png",
      } as File;

      expect(validateUploadFile(file)).toBe("Image exceeds the 5 MB limit");
      await expect(
        uploadDocument("token", file, { title: "Large" }, "", vi.fn()),
      ).rejects.toThrow("Image exceeds the 5 MB limit");
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("uploads through the constrained POST form, and succeeds when the early start fails", async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(
          jsonResponse({
            documentId: "doc-1",
            maxUploadBytes: 100,
            uploadUrl: "https://storage.example.com",
            uploadFields: { key: "raw/doc-1/file.txt" },
          }),
        )
        .mockResolvedValueOnce(new Response(null, { status: 204 }))
        .mockRejectedValueOnce(new TypeError("Failed to fetch"));
      globalThis.fetch = fetchMock as unknown as typeof fetch;
      const file = new window.File(["hello"], "file.txt", {
        type: "text/plain",
      });

      await expect(
        uploadDocument(
          "token",
          file,
          { title: "File" },
          "reports/2026/",
          vi.fn(),
        ),
      ).resolves.toMatchObject({ documentId: "doc-1" });
      // The upload request carries the SHA-256 of "hello" for the duplicate check, and the
      // folder the file lands in.
      const body = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(body.contentSha256).toBe(
        "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
      );
      expect(body.folder).toBe("reports/2026/");
      expect(fetchMock).toHaveBeenNthCalledWith(
        2,
        "https://storage.example.com",
        expect.objectContaining({ method: "POST", body: expect.any(FormData) }),
      );
      expect(fetchMock).toHaveBeenNthCalledWith(
        3,
        `${API_URL}/ingest`,
        expect.objectContaining({ body: '{"documentId":"doc-1"}' }),
      );
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it("deletes the document record when storage rejects the upload", async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(
          jsonResponse({
            documentId: "doc-1",
            maxUploadBytes: 100,
            uploadUrl: "https://storage.example.com",
            uploadFields: {},
          }),
        )
        .mockResolvedValueOnce(new Response(null, { status: 500 }))
        .mockResolvedValueOnce(jsonResponse({ deleted: true }));
      globalThis.fetch = fetchMock as unknown as typeof fetch;
      const file = new window.File(["hello"], "file.txt", {
        type: "text/plain",
      });

      await expect(
        uploadDocument("token", file, { title: "File" }, "", vi.fn()),
      ).rejects.toMatchObject({
        message: "Failed to upload file to S3",
        documentId: "doc-1",
      });
      expect(fetchMock).toHaveBeenNthCalledWith(
        3,
        `${API_URL}/documents/doc-1`,
        expect.objectContaining({ method: "DELETE" }),
      );
    });

    it("trims upload metadata to the upload handler's limits", async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(new Response(null, { status: 400 }));
      globalThis.fetch = fetchMock as unknown as typeof fetch;
      const file = new window.File(["hello"], "file.txt", {
        type: "text/plain",
      });

      await expect(
        uploadDocument(
          "token",
          file,
          {
            authors: [" ", "a".repeat(150), ...Array(25).fill("Ada")],
            tags: Array(25).fill("research"),
            title: ` ${"t".repeat(250)} `,
            year: 12,
          },
          "",
          vi.fn(),
        ),
      ).rejects.toThrow();
      const body = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(body.title).toBe("t".repeat(200));
      expect(body.authors).toHaveLength(20);
      expect(body.authors[0]).toBe("a".repeat(100));
      expect(body.tags).toHaveLength(20);
      expect(body).not.toHaveProperty("year");
    });

    it("drops authors from the end to fit the shared metadata budget", async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(new Response(null, { status: 400 }));
      globalThis.fetch = fetchMock as unknown as typeof fetch;
      const file = new window.File(["hello"], "file.txt", {
        type: "text/plain",
      });

      await expect(
        uploadDocument(
          "token",
          file,
          {
            authors: Array.from({ length: 20 }, (_, i) =>
              `${i}`.padEnd(100, "a"),
            ),
            tags: ["research"],
            title: "Title",
          },
          "",
          vi.fn(),
        ),
      ).rejects.toThrow();
      const body = JSON.parse(fetchMock.mock.calls[0][1].body);
      const bytes = new TextEncoder().encode(
        JSON.stringify([body.title, body.tags, body.authors]),
      ).length;
      expect(bytes).toBeLessThanOrEqual(1200);
      expect(body.tags).toEqual(["research"]);
      expect(body.authors[0]).toBe("0".padEnd(100, "a"));
    });

    it("preserves a reused document when storage rejects the replacement", async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(
          jsonResponse({
            documentId: "doc-1",
            maxUploadBytes: 100,
            reused: true,
            uploadUrl: "https://storage.example.com",
            uploadFields: {},
          }),
        )
        .mockResolvedValueOnce(new Response(null, { status: 500 }));
      globalThis.fetch = fetchMock as unknown as typeof fetch;
      const file = new window.File(["hello"], "file.txt", {
        type: "text/plain",
      });

      await expect(
        uploadDocument("token", file, { title: "File" }, "", vi.fn()),
      ).rejects.toThrow("Failed to upload file to S3");
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });

  describe("bulk delete", () => {
    it("deletes two at a time and restores only the rows that failed", async () => {
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      localStorage.setItem(
        "cheapkb_session",
        JSON.stringify({
          token: "cks_test.secret",
          userId: "user_1",
          expiresAt: Date.now() + 86_400_000,
          profile: { email: "", initials: "", name: "", picture: "" },
        }),
      );
      let listed = ["doc-1", "doc-2", "doc-3", "doc-4", "doc-5"];
      let listRequests = 0;
      // Each delete stays open until the test answers it.
      const open = new Map<string, (response: Response) => void>();
      globalThis.fetch = vi.fn(
        async (url: string | URL | Request, init?: RequestInit) => {
          const path = String(url).slice(API_URL.length);
          if (init?.method === "DELETE") {
            return new Promise<Response>((resolve) => {
              open.set(path.slice("/documents/".length), resolve);
            });
          }
          if (!path.startsWith("/documents")) return jsonResponse({});
          listRequests += 1;
          return jsonResponse({
            documents: listed.map((documentId) => ({
              createdAt: "2026-10-01T00:00:00.000Z",
              documentId: documentId,
              status: documentId > "doc-2" ? "INDEXED" : "FAILED",
              updatedAt: new Date().toISOString(),
            })),
          });
        },
      ) as typeof fetch;
      const { act, createElement } =
        await import("../web/node_modules/react/index.js");
      const { createRoot } =
        await import("../web/node_modules/react-dom/client.js");
      const { default: App } = await import("../web/src/App");
      const container = document.body.appendChild(
        document.createElement("div"),
      );
      const root = createRoot(container);
      const answer = (documentId: string, status: number): void => {
        open.get(documentId)?.(new Response("{}", { status: status }));
        open.delete(documentId);
      };

      try {
        await act(async () => root.render(createElement(App)));
        await vi.waitFor(() =>
          act(async () =>
            expect(container.textContent).toBe(
              "FAILED,FAILED,INDEXED,INDEXED,INDEXED",
            ),
          ),
        );
        listRequests = 0;
        let failed: Promise<string[]> = Promise.resolve([]);
        await act(async () => {
          failed = fakeWorkspace.deleteDocuments([...listed]);
        });
        expect([...open.keys()]).toEqual(["doc-1", "doc-2"]);
        expect(container.textContent).toBe(
          "DELETING,DELETING,INDEXED,INDEXED,INDEXED",
        );

        // Both fail in one tick, the later one first, as the next two start.
        await act(async () => {
          answer("doc-2", 500);
          answer("doc-1", 500);
        });
        expect([...open.keys()]).toEqual(["doc-3", "doc-4"]);
        expect(container.textContent).toBe(
          "FAILED,FAILED,DELETING,DELETING,INDEXED",
        );
        expect(
          readPendingDocuments().map((document) => document.documentId),
        ).toEqual(["doc-1", "doc-2"]);

        await act(async () => answer("doc-4", 200));
        expect([...open.keys()]).toEqual(["doc-3", "doc-5"]);
        expect(listRequests).toBe(0);

        listed = ["doc-1", "doc-2"];
        await act(async () => {
          answer("doc-3", 200);
          answer("doc-5", 200);
        });
        expect(await failed).toEqual(["doc-1", "doc-2"]);
        expect(listRequests).toBe(1);
      } finally {
        await act(async () => root.unmount());
        vi.unstubAllGlobals();
      }
    });
  });

  describe("folders", () => {
    it("lists every folder with its parents, each right before its children", () => {
      const documents = [
        { documentId: "1", folder: "projects/team/" },
        { documentId: "2", folder: "b/", movingTo: "" },
        { documentId: "3" },
        { documentId: "4", folder: "projects/", movingTo: "a b/x/" },
        { documentId: "5", folder: "gone/", status: "DELETING" },
      ] as Document[];
      expect(folderPaths(documents, ["projects/clients/acme/", "b/"])).toEqual([
        "a b/",
        "a b/x/",
        "b/",
        "projects/",
        "projects/clients/",
        "projects/clients/acme/",
        "projects/team/",
      ]);
      // A move counts where it is going, so the top level holds documents 2 and 3.
      expect(Object.fromEntries(folderCounts(documents, []))).toEqual({
        "": 4,
        "a b/": 1,
        "a b/x/": 1,
        "projects/": 1,
        "projects/team/": 1,
      });
      // Files staged for Sync count in their folders before they upload.
      expect(
        Object.fromEntries(
          folderCounts(documents, ["projects/papers/", "projects/papers/"]),
        ),
      ).toEqual({
        "": 6,
        "a b/": 1,
        "a b/x/": 1,
        "projects/": 3,
        "projects/papers/": 2,
        "projects/team/": 1,
      });
      expect(parentOf("projects/team/")).toBe("projects/");
      expect(parentOf("projects/")).toBe("");
    });

    it("refuses folder names the API refuses", () => {
      expect(validateFolderName("  ")).toBe("Enter a name.");
      expect(validateFolderName("a/b")).toBe("Names can't contain /.");
      expect(validateFolderName("..")).toBe("Pick another name.");
      expect(validateFolderName("a\tb")).toBe(
        "Names can't contain control characters.",
      );
      expect(validateFolderName("a".repeat(101))).toBe("Up to 100 characters.");
      expect(validateFolderName(` ${"a".repeat(100)} `)).toBe("");
    });

    it("refuses picked or dropped folder paths the API refuses", () => {
      expect(isValidFolderPath("")).toBe(true);
      expect(isValidFolderPath("Large Language Model/BERT-Architecture/")).toBe(
        true,
      );
      expect(isValidFolderPath(`${"a".repeat(100)}/`)).toBe(true);
      expect(isValidFolderPath(`${"a".repeat(101)}/`)).toBe(false);
      expect(isValidFolderPath(`${"a".repeat(100)}/`.repeat(5))).toBe(true);
      expect(isValidFolderPath(`${"a".repeat(100)}/`.repeat(6))).toBe(false);
      expect(isValidFolderPath(" /")).toBe(false);
      // macOS names arrive decomposed; the API counts them composed, as 60 characters.
      expect(isValidFolderPath(`${"e\u0301".repeat(60)}/`)).toBe(true);
    });
  });

  describe("document state", () => {
    it("keeps a newer local failure while the server index catches up", () => {
      const serverTime = "2026-01-01T00:00:00.000Z";
      const localTime = "2026-01-01T00:00:01.000Z";

      const documents = mergeDocuments(
        [
          {
            documentId: "doc-1",
            status: "FAILED",
            lastError: "Upload interrupted",
            updatedAt: localTime,
          },
        ],
        [{ documentId: "doc-1", status: "UPLOADED", updatedAt: serverTime }],
      );

      expect(documents[0]).toMatchObject({
        status: "FAILED",
        lastError: "Upload interrupted",
      });
    });

    it("discards expired pending documents", () => {
      const recent = {
        documentId: "doc-new",
        status: "QUEUED",
        updatedAt: new Date().toISOString(),
      };
      localStorage.setItem(
        PENDING_DOCUMENTS_KEY,
        JSON.stringify([
          recent,
          {
            documentId: "doc-old",
            status: "FAILED",
            updatedAt: "2020-01-01T00:00:00.000Z",
          },
        ]),
      );

      expect(readPendingDocuments()).toEqual([recent]);
    });

    it("removes a stale local failure that no longer exists on the server", () => {
      const documents = mergeDocuments(
        [
          {
            documentId: "doc-deleted",
            status: "FAILED",
            lastError: "Failed to fetch",
            updatedAt: "2020-01-01T00:00:00.000Z",
          },
        ],
        [],
      );

      expect(documents).toEqual([]);
      expect(localStorage.getItem(PENDING_DOCUMENTS_KEY)).toBeNull();
    });

    it("drops a processing row once the server stops listing it, but keeps a new upload", () => {
      const now = new Date().toISOString();
      const listed = {
        chunkCount: null,
        documentId: "doc-deleted",
        status: "QUEUED",
        updatedAt: now,
      };
      const uploaded = {
        documentId: "doc-new",
        status: "QUEUED",
        updatedAt: now,
      };

      expect(mergeDocuments([listed, uploaded], [])).toEqual([uploaded]);
    });

    it("renders one row when polling returns an optimistic document", () => {
      const documents = mergeDocuments(
        [
          { documentId: "doc-1", status: "QUEUED" },
          { documentId: "doc-1", status: "UPLOADED" },
        ],
        [{ documentId: "doc-1", status: "PARSING" }],
      );

      expect(documents).toEqual([
        expect.objectContaining({ documentId: "doc-1", status: "PARSING" }),
      ]);
    });

    it("returns the current list when a poll changes nothing", () => {
      const current: Document[] = [
        {
          documentId: "doc-1",
          inFlight: true,
          status: "PARSING",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ];

      expect(mergeDocuments(current, [{ ...current[0] }])).toBe(current);
      expect(
        mergeDocuments(current, [{ ...current[0], inFlight: false }]),
      ).not.toBe(current); // A refused replacement records why without moving updatedAt.
      expect(
        mergeDocuments(current, [
          { ...current[0], lastError: "Replacement arrived too late" },
        ]),
      ).not.toBe(current);
    });

    it("keeps a newer row when an older page of the same document lands late", () => {
      const newer: Document = {
        createdAt: "2026-01-01T00:00:00.000Z",
        documentId: "doc-1",
        status: "EMBEDDED",
        updatedAt: "2026-01-01T00:05:00.000Z",
      };
      const current = [newer];

      expect(
        addDocuments(current, [
          {
            ...newer,
            status: "PARSING",
            updatedAt: "2026-01-01T00:01:00.000Z",
          },
        ]),
      ).toBe(current);
      expect(
        addDocuments(current, [
          { ...newer, title: "Renamed", updatedAt: "2026-01-01T00:06:00.000Z" },
        ])[0].title,
      ).toBe("Renamed");
    });

    it("keeps the object of every row a poll left unchanged", () => {
      const current: Document[] = [
        {
          createdAt: "2026-01-02T00:00:00.000Z",
          documentId: "doc-1",
          inFlight: true,
          status: "PARSING",
          tags: ["alpha"],
        },
        {
          createdAt: "2026-01-01T00:00:00.000Z",
          documentId: "doc-2",
          status: "EMBEDDED",
          tags: ["beta"],
        },
      ];

      const merged = mergeDocuments(current, [
        { ...current[0], status: "CHUNKING" },
        { ...current[1], tags: ["beta"] },
      ]);

      expect(merged).not.toBe(current);
      expect(merged[0]).not.toBe(current[0]);
      expect(merged[0]).toMatchObject({ status: "CHUNKING" });
      // An open tag editor keys on this object, so an equal row must not replace it.
      expect(merged[1]).toBe(current[1]);
    });
  });

  describe("document polling", () => {
    it("polls one at a time, first after 1 second, then every 3, and every 15 after 2 quiet minutes", async () => {
      vi.useFakeTimers();
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      // jsdom's page is hidden and its window keeps real timers; either would stop the poll.
      Object.defineProperty(document, "hidden", { value: false });
      Object.assign(window, {
        clearInterval: clearInterval,
        clearTimeout: clearTimeout,
        setInterval: setInterval,
        setTimeout: setTimeout,
      });
      localStorage.setItem(
        "cheapkb_session",
        JSON.stringify({
          token: "cks_test.secret",
          userId: "user_1",
          expiresAt: Date.now() + 86_400_000,
          profile: { email: "", initials: "", name: "", picture: "" },
        }),
      );
      let documentRequests = 0;
      let responseMs = 4000;
      let status = "QUEUED";
      // Responses start out taking 4 seconds, longer than the 3 second poll interval.
      globalThis.fetch = vi.fn(async (url: string | URL | Request) => {
        const isList = String(url).startsWith(`${API_URL}/documents`);
        if (isList) documentRequests += 1;
        const body = isList
          ? {
              documents: [
                {
                  createdAt: "2026-10-01T00:00:00.000Z",
                  documentId: "doc-1",
                  inFlight: true,
                  status: status,
                },
              ],
            }
          : {};
        await new Promise((resolve) => {
          setTimeout(resolve, responseMs);
        });
        return jsonResponse(body);
      }) as typeof fetch;
      const { act, createElement } =
        await import("../web/node_modules/react/index.js");
      const { createRoot } =
        await import("../web/node_modules/react-dom/client.js");
      const { default: App } = await import("../web/src/App");
      const root = createRoot(document.body);
      // Small steps, since React applies its updates only as each act ends.
      const wait = async (seconds: number): Promise<void> => {
        for (let step = 0; step < seconds * 10; step += 1) {
          await act(() => vi.advanceTimersByTimeAsync(100));
        }
      };

      try {
        await act(async () => root.render(createElement(App)));
        await wait(4.5);
        expect(document.body.textContent).toBe("QUEUED");
        expect(documentRequests).toBe(1);

        status = "PARSING";
        // Polls start 5, 10 and 16 seconds in; the ticks between them are skipped.
        await wait(7);
        expect(document.body.textContent).toBe("PARSING");
        expect(documentRequests).toBe(3);
        await wait(8);
        expect(documentRequests).toBe(4);

        document.dispatchEvent(new window.Event("visibilitychange"));
        expect(documentRequests).toBe(5);

        /** Waits, then returns how many list requests that time sent. */
        const requestsIn = async (seconds: number): Promise<number> => {
          const before = documentRequests;
          await wait(seconds);
          return documentRequests - before;
        };
        responseMs = 0;
        status = "CHUNKING";
        await wait(3);
        expect(document.body.textContent).toBe("CHUNKING");
        expect(await requestsIn(120)).toBe(40);
        expect(await requestsIn(120)).toBe(8);

        // A quiet document's next step shows within 15 seconds and brings back 3 second polls.
        status = "EMBEDDING";
        await wait(15);
        expect(document.body.textContent).toBe("EMBEDDING");
        expect(await requestsIn(30)).toBe(10);

        await wait(120);
        expect(await requestsIn(30)).toBe(2);
        document.dispatchEvent(new window.Event("visibilitychange"));
        expect(await requestsIn(30)).toBe(10);
      } finally {
        await act(async () => root.unmount());
        vi.unstubAllGlobals();
      }
    });

    it("finishes an empty account's first uploads, whose rows start with the browser's later time", async () => {
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      Object.defineProperty(document, "hidden", { value: false });
      localStorage.setItem(
        "cheapkb_session",
        JSON.stringify({
          token: "cks_test.secret",
          userId: "user_1",
          expiresAt: Date.now() + 86_400_000,
          profile: { email: "", initials: "", name: "", picture: "" },
        }),
      );
      const stored = [
        {
          chunkCount: 2,
          createdAt: "2026-10-01T00:00:01.000Z",
          documentId: "doc-2",
          status: "EMBEDDED",
        },
        {
          chunkCount: 1,
          createdAt: "2026-10-01T00:00:00.000Z",
          documentId: "doc-1",
          status: "EMBEDDED",
        },
      ];
      let listed: typeof stored = [];
      globalThis.fetch = vi.fn(async (url: string | URL | Request) => {
        const { pathname, searchParams } = new URL(String(url));
        const since = searchParams.get("since") ?? "";
        return jsonResponse(
          pathname === "/v1/documents"
            ? { documents: listed.filter((row) => row.createdAt >= since) }
            : {},
        );
      }) as typeof fetch;
      const { act, createElement } =
        await import("../web/node_modules/react/index.js");
      const { createRoot } =
        await import("../web/node_modules/react-dom/client.js");
      const { default: App } = await import("../web/src/App");
      const root = createRoot(
        document.body.appendChild(document.createElement("main")),
      );
      const table = (): string | null | undefined =>
        document.querySelector("main")?.textContent;
      const refresh = (): Promise<void> =>
        act(async () => {
          document.dispatchEvent(new window.Event("visibilitychange"));
        });

      try {
        await act(async () => root.render(createElement(App)));
        await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
        await act(async () =>
          fakeWorkspace.setDocuments(
            stored.map((row, index) => {
              const now = new Date(Date.now() + 5000 - index).toISOString();
              return {
                createdAt: now,
                documentId: row.documentId,
                inFlight: true,
                status: "QUEUED",
                updatedAt: now,
              };
            }),
          ),
        );
        expect(table()).toBe("QUEUED,QUEUED");

        // The index can list the newer upload first; the older one still follows.
        listed = stored.slice(0, 1);
        await refresh();
        listed = stored;
        await refresh();

        expect(table()).toBe("EMBEDDED,EMBEDDED");
      } finally {
        await act(async () => root.unmount());
        vi.unstubAllGlobals();
      }
    });
  });

  describe("document delete", () => {
    it("shows the server's row again when a delete stops partway", async () => {
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      Object.defineProperty(document, "hidden", { value: false });
      localStorage.setItem(
        "cheapkb_session",
        JSON.stringify({
          token: "cks_test.secret",
          userId: "user_1",
          expiresAt: Date.now() + 86_400_000,
          profile: { email: "", initials: "", name: "", picture: "" },
        }),
      );
      let status = "EMBEDDED";
      globalThis.fetch = vi.fn(
        async (url: string | URL | Request, options?: RequestInit) => {
          if (options?.method === "DELETE") {
            status = "DELETING";
            return new Response('{"deleted":false,"warnings":["vectors"]}', {
              status: 500,
            });
          }
          return jsonResponse(
            String(url).startsWith(`${API_URL}/documents`)
              ? {
                  documents: [
                    {
                      createdAt: "2026-10-01T00:00:00.000Z",
                      documentId: "doc-1",
                      status: status,
                    },
                  ],
                }
              : {},
          );
        },
      ) as typeof fetch;
      const { act, createElement } =
        await import("../web/node_modules/react/index.js");
      const { createRoot } =
        await import("../web/node_modules/react-dom/client.js");
      const { default: App } = await import("../web/src/App");
      const root = createRoot(
        document.body.appendChild(document.createElement("main")),
      );
      const table = (): string | null | undefined =>
        document.querySelector("main")?.textContent;

      try {
        await act(async () => root.render(createElement(App)));
        await vi.waitFor(() => expect(table()).toBe("EMBEDDED"));
        await act(async () => {
          await fakeWorkspace.deleteDocument("doc-1");
        });

        expect(table()).toBe("DELETING");
        expect(fakeWorkspace.notices).toEqual([
          "It did not finish. Please try again.",
        ]);
      } finally {
        await act(async () => root.unmount());
        vi.unstubAllGlobals();
      }
    });
  });

  describe("document reindex", () => {
    it("keeps rows that arrived while a refused reindex was pending", async () => {
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      Object.defineProperty(document, "hidden", { value: false });
      localStorage.setItem(
        "cheapkb_session",
        JSON.stringify({
          token: "cks_test.secret",
          userId: "user_1",
          expiresAt: Date.now() + 86_400_000,
          profile: { email: "", initials: "", name: "", picture: "" },
        }),
      );
      const documents = [
        {
          createdAt: "2026-10-01T00:00:00.000Z",
          documentId: "doc-1",
          status: "EMBEDDED",
        },
      ];
      let refuse = (): void => {};
      globalThis.fetch = vi.fn(async (url: string | URL | Request) => {
        if (String(url).endsWith("/reindex")) {
          await new Promise<void>((resolve) => {
            refuse = resolve;
          });
          return new Response('{"error":"Try again"}', { status: 409 });
        }
        return jsonResponse(
          String(url).startsWith(`${API_URL}/documents`)
            ? { documents: documents }
            : {},
        );
      }) as typeof fetch;
      const { act, createElement } =
        await import("../web/node_modules/react/index.js");
      const { createRoot } =
        await import("../web/node_modules/react-dom/client.js");
      const { default: App } = await import("../web/src/App");
      const root = createRoot(
        document.body.appendChild(document.createElement("main")),
      );
      const table = (): string | null | undefined =>
        document.querySelector("main")?.textContent;

      try {
        await act(async () => root.render(createElement(App)));
        await vi.waitFor(() => expect(table()).toBe("EMBEDDED"));
        let reindex = Promise.resolve();
        await act(async () => {
          reindex = fakeWorkspace.reindexDocument("doc-1");
        });
        expect(table()).toBe("QUEUED");

        documents.unshift({
          createdAt: "2026-10-02T00:00:00.000Z",
          documentId: "doc-2",
          status: "PARSING",
        });
        documents[1] = { ...documents[1], status: "QUEUED" };
        await act(async () => {
          document.dispatchEvent(new window.Event("visibilitychange"));
        });
        await act(async () => {
          refuse();
          await reindex;
        });

        expect(table()).toBe("PARSING,QUEUED");
      } finally {
        await act(async () => root.unmount());
        vi.unstubAllGlobals();
      }
    });

    it("frees every answer that changed nothing and still applies one over a local change", async () => {
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      Object.defineProperty(document, "hidden", { value: false });
      localStorage.setItem(
        "cheapkb_session",
        JSON.stringify({
          token: "cks_test.secret",
          userId: "user_1",
          expiresAt: Date.now() + 86_400_000,
          profile: { email: "", initials: "", name: "", picture: "" },
        }),
      );
      setFlagsFromString("--expose-gc");
      const collect = runInNewContext("gc") as () => void;
      const answers: WeakRef<object>[] = [];
      // One object each time, since new usage would render the app and free what React kept.
      const usage = {};
      const macrotask = (): Promise<void> =>
        new Promise((resolve) => {
          setTimeout(resolve, 0);
        });
      // Not vi.fn, which keeps every response it returned.
      globalThis.fetch = (async (url: string | URL | Request) => {
        if (String(url).endsWith("/reindex")) return new Promise(() => {});
        if (!String(url).startsWith(`${API_URL}/documents`)) {
          return { json: async () => usage, ok: true } as Response;
        }
        const documents = [
          {
            createdAt: "2026-10-01T00:00:00.000Z",
            documentId: "doc-1",
            status: "EMBEDDED",
          },
        ];
        const summaries = [
          { count: 1, failed: 0, files: 1, indexed: 1, path: "" },
        ];
        answers.push(new WeakRef(documents), new WeakRef(summaries));
        return {
          json: async () => ({ documents: documents, summaries: summaries }),
          ok: true,
        } as Response;
      }) as typeof fetch;
      const { act, createElement } =
        await import("../web/node_modules/react/index.js");
      const { createRoot } =
        await import("../web/node_modules/react-dom/client.js");
      const { default: App } = await import("../web/src/App");
      const root = createRoot(
        document.body.appendChild(document.createElement("main")),
      );
      const table = (): string | null | undefined =>
        document.querySelector("main")?.textContent;
      const refresh = (): boolean =>
        document.dispatchEvent(new window.Event("visibilitychange"));

      try {
        await act(async () => root.render(createElement(App)));
        await vi.waitFor(() => expect(table()).toBe("EMBEDDED"));
        for (let poll = 0; poll < 5; poll += 1) {
          await act(async () => refresh());
        }
        await macrotask();
        collect();
        expect(answers).toHaveLength(12);
        // The one list and one summary kept to compare the next answer with.
        expect(answers.filter((answer) => answer.deref())).toHaveLength(2);

        // The same answer lands before React has drawn the local change.
        await act(async () => {
          void fakeWorkspace.reindexDocument("doc-1");
          refresh();
          await macrotask();
        });
        expect(table()).toBe("EMBEDDED");
      } finally {
        await act(async () => root.unmount());
        vi.unstubAllGlobals();
      }
    });
  });

  describe("tag picker", () => {
    it("lists a selected tag the tag list lacks, and unselects it whatever its case", async () => {
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      for (const name of [
        "Element",
        "HTMLElement",
        "MutationObserver",
        "Node",
        "NodeFilter",
        "getComputedStyle",
      ]) {
        vi.stubGlobal(
          name,
          (window as unknown as Record<string, unknown>)[name],
        );
      }
      vi.stubGlobal("requestAnimationFrame", (run: () => void) =>
        setTimeout(run, 0),
      );
      vi.stubGlobal("cancelAnimationFrame", clearTimeout);
      const { act, createElement, useState } =
        await import("../web/node_modules/react/index.js");
      const { createRoot } =
        await import("../web/node_modules/react-dom/client.js");
      const { TagPicker } = await import("../web/src/components/TagPicker");
      let selected: string[] = [];
      let select: (next: string[]) => void = () => {};
      let tags = [{ color: "blue", name: "Invoice" }];
      function Picker() {
        const [value, setValue] = useState(["gone", "invoice"]);
        select = setValue;
        selected = value;
        return createElement(TagPicker, {
          colorOf: () => "gray",
          onChange: setValue,
          onCreate: async (name: string) => ({ color: "gray", name: name }),
          onDeleteTag: async () => {},
          onRecolor: async () => {},
          tags: tags,
          value: value,
        });
      }
      const root = createRoot(
        document.body.appendChild(document.createElement("main")),
      );
      const options = (): HTMLElement[] => [
        ...document.querySelectorAll<HTMLElement>("[role=option]"),
      ];

      try {
        await act(async () => root.render(createElement(Picker)));
        await act(async () =>
          document
            .querySelector<HTMLElement>("[aria-label='Edit tags']")
            ?.click(),
        );
        expect(options().map((option) => option.textContent)).toEqual([
          "Invoice",
          "gone",
        ]);

        await act(async () => options()[0].click());
        expect(selected).toEqual(["gone"]);
        await act(async () => options()[1].click());
        expect(selected).toEqual([]);

        // Reopened over a long list, a selected tag leads it, highlighted, and
        // ArrowUp past the field reaches the last tag.
        tags = Array.from({ length: 40 }, (_, index) => ({
          color: "blue",
          name: `tag ${index + 10}`,
        }));
        const trigger = (): HTMLElement | null =>
          document.querySelector("main [data-slot=button]");
        const highlighted = (): string | null | undefined =>
          document.querySelector("[role=option][data-highlighted]")
            ?.textContent;
        await act(async () => trigger()?.click());
        await act(async () => select(["tag 45"]));
        await act(async () => trigger()?.click());
        expect(options()[0].textContent).toBe("tag 45");
        expect(highlighted()).toBe("tag 45");
        for (const _ of ["the field", "the last tag"]) {
          await act(async () =>
            document.querySelector("input[role=combobox]")?.dispatchEvent(
              new window.KeyboardEvent("keydown", {
                bubbles: true,
                key: "ArrowUp",
              }),
            ),
          );
        }
        expect(highlighted()).toBe("tag 49");
      } finally {
        await act(async () => root.unmount());
        vi.unstubAllGlobals();
      }
    });
  });

  describe("analytics", () => {
    beforeEach(() => {
      fakePostHog.calls.length = 0;
      process.env.VITE_POSTHOG_KEY = POSTHOG_KEY;
      Object.assign(import.meta.env as Record<string, string | undefined>, {
        VITE_POSTHOG_KEY: POSTHOG_KEY,
      });
      vi.resetModules();
    });

    afterEach(() => {
      delete process.env.VITE_POSTHOG_KEY;
      delete (import.meta.env as Record<string, string | undefined>)
        .VITE_POSTHOG_KEY;
    });

    it("loads PostHog after the first render and replays earlier calls in order", async () => {
      const { enablePostHog, loadPostHog, posthog } =
        await import("../web/src/lib/posthog");

      enablePostHog();
      posthog.identify("user-1");
      posthog.capture("document_uploaded");
      await new Promise((resolve) => {
        setTimeout(resolve, 10);
      });
      expect(fakePostHog.calls).toEqual([]);

      loadPostHog();
      await vi.waitFor(() =>
        expect(fakePostHog.calls).toEqual([
          `init ${POSTHOG_KEY}`,
          "identify user-1",
          "capture document_uploaded",
        ]),
      );
    });

    it("forgets the PostHog user before the sign-out reload, even when PostHog never loaded", async () => {
      const virtualConsole = new VirtualConsole();
      // jsdom reports the reload as an unimplemented navigation.
      virtualConsole.on("jsdomError", (error) => {
        fakePostHog.calls.push(error.message);
      });
      const dom = new JSDOM("", {
        url: "https://cheapkb.test",
        virtualConsole: virtualConsole,
      });
      globalThis.window = dom.window as unknown as Window &
        typeof globalThis.window;
      globalThis.localStorage = dom.window.localStorage as unknown as Storage;
      globalThis.sessionStorage = dom.window
        .sessionStorage as unknown as Storage;
      const persistenceKey = `ph_${POSTHOG_KEY}_posthog`;
      localStorage.setItem(persistenceKey, '{"distinct_id":"user-a"}');
      const { enablePostHog } = await import("../web/src/lib/posthog");
      const { signOut } = await import("../web/src/lib/client");

      enablePostHog();
      signOut();

      expect(localStorage.getItem(persistenceKey)).toBeNull();
      expect(fakePostHog.calls).toEqual([
        expect.stringContaining("navigation"),
      ]);
    });

    it("drops calls queued before a reset, so the signed-out user is never identified again", async () => {
      const { enablePostHog, loadPostHog, posthog } =
        await import("../web/src/lib/posthog");

      enablePostHog();
      posthog.identify("user-a");
      posthog.reset();
      posthog.capture("sign_in_started");
      loadPostHog();

      await vi.waitFor(() =>
        expect(fakePostHog.calls).toEqual([
          `init ${POSTHOG_KEY}`,
          "capture sign_in_started",
        ]),
      );
    });

    it("resets a loaded PostHog in memory on sign-out", async () => {
      const { enablePostHog, loadPostHog } =
        await import("../web/src/lib/posthog");
      const { signOut } = await import("../web/src/lib/client");
      enablePostHog();
      loadPostHog();
      await vi.waitFor(() =>
        expect(fakePostHog.calls).toEqual([`init ${POSTHOG_KEY}`]),
      );

      signOut();

      expect(fakePostHog.calls).toContain("reset");
    });
  });

  describe("document helpers", () => {
    it("reads a paper's title and authors from its first page", () => {
      // Runs as pdf.js lays them out: [text, size, x, y, width, font].
      const page = (
        runs: Array<[string, number, number, number, number, string]>,
      ) =>
        runs.map(([str, size, x, y, width, fontName]) => ({
          dir: "ltr",
          fontName: fontName,
          hasEOL: false,
          height: size,
          str: str,
          transform: [size, 0, 0, size, x, y],
          width: width,
        }));
      // Superscript marks split names; affiliations end the authors.
      expect(
        readPaperHeader(
          page([
            ["Smarter, Better, Faster: A Modern", 14.3, 74, 761, 300, "f1"],
            ["Encoder for Long Context", 14.3, 105, 745, 200, "f1"],
            ["Benjamin Warner", 12, 148, 724, 90, "f2"],
            ["1†", 8, 241, 729, 8, "f2"],
            ["Antoine Chaffin", 12, 258, 724, 80, "f2"],
            ["2", 8, 340, 729, 4, "f2"],
            ["Victor SANH, Djam´", 12, 148, 710, 100, "f2"],
            ["e Seddah and Lola Le Breton", 12, 249, 710, 150, "f2"],
            ["Hugging Face", 12, 200, 696, 60, "f3"],
            ["Abstract", 12, 280, 650, 50, "f1"],
          ]),
        ),
      ).toEqual({
        authors: [
          "Benjamin Warner",
          "Antoine Chaffin",
          "Victor Sanh",
          "Djamé Seddah",
          "Lola Le Breton",
        ],
        title: "Smarter, Better, Faster: A Modern Encoder for Long Context",
      });
      // Small capitals turn lowercase, and a word broken over two lines joins.
      expect(
        readPaperHeader(
          page([
            ["D", 17.2, 108, 699, 12, "f1"],
            ["E", 13.8, 120, 699, 9, "f1"],
            ["BERT", 17.2, 129, 699, 45, "f1"],
            ["A", 13.8, 174, 699, 10, "f1"],
            [": D", 17.2, 184, 699, 15, "f1"],
            ["IS", 13.8, 199, 699, 12, "f1"],
            ["-", 17.2, 211, 699, 5, "f1"],
            ["ENTANGLED", 13.8, 108, 679, 80, "f1"],
            ["A", 17.2, 192, 679, 12, "f1"],
            ["TTENTION", 13.8, 204, 679, 70, "f1"],
            ["Abstract", 12, 280, 650, 50, "f1"],
          ]),
        ),
      ).toEqual({ authors: [], title: "DeBERTa: Disentangled Attention" });
      // A page with no abstract is not a paper, so it names nothing.
      expect(
        readPaperHeader(page([["INVOICE", 24, 100, 700, 90, "f1"]])),
      ).toEqual({ authors: [], title: "" });
    });

    it("counts the documents the server marks as in flight", () => {
      const count = countProcessingDocuments([
        { documentId: "a", inFlight: true, status: "EMBEDDING" },
        { documentId: "b", inFlight: true, status: "QUEUED" },
        { documentId: "c", inFlight: false, status: "PARSING" },
        { documentId: "d", status: "EMBEDDED" },
      ]);

      expect(count).toBe(2);
    });

    it("shows recent dates as time since and older ones as dates", () => {
      const now = Date.parse("2026-11-02T12:00:00.000Z");

      expect(formatRelativeDate("2026-11-02T11:59:20.000Z", now)).toBe(
        "Just now",
      );
      expect(formatRelativeDate("2026-11-02T13:00:00.000Z", now)).toBe(
        "Just now",
      );
      expect(formatRelativeDate("2026-11-02T11:48:00.000Z", now)).toBe(
        "12m ago",
      );
      expect(formatRelativeDate("2026-11-02T07:00:00.000Z", now)).toBe(
        "5h ago",
      );
      expect(formatRelativeDate("2026-10-27T12:00:00.000Z", now)).toBe(
        "6d ago",
      );
      expect(formatRelativeDate("2026-10-20T12:00:00.000Z", now)).toBe(
        "Oct 20",
      );
      expect(formatRelativeDate("2025-03-04T12:00:00.000Z", now)).toBe(
        "Mar 4, 2025",
      );
      expect(formatRelativeDate(undefined, now)).toBe("");
    });

    it("infers supported MIME types from file extensions", () => {
      expect(getFileMimeType({ name: "notes.md", type: "" } as File)).toBe(
        "text/markdown",
      );
      expect(getFileMimeType({ name: "report.pdf", type: "" } as File)).toBe(
        "application/pdf",
      );
      expect(getFileMimeType({ name: "Codebook.DOCX", type: "" } as File)).toBe(
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      );
      expect(getFileMimeType({ name: "photo.JPG", type: "" } as File)).toBe(
        "image/jpeg",
      );
      expect(getFileMimeType({ name: "diagram.webp", type: "" } as File)).toBe(
        "image/webp",
      );
    });

    it("titles a Word file by its name, never by its zipped bytes", async () => {
      const file = new File(
        ["PK\u0003\u0004\n# Junk heading 2019\n"],
        "Codebook v2.docx",
      );

      expect(await extractMetadata(file)).toEqual({
        title: "Codebook v2",
        year: null,
        authors: [],
      });
    });

    it("reuses a worker after a corrupt PDF and replaces one that hangs", async () => {
      vi.useFakeTimers();
      const read = (kind: string): Promise<{ title: string }> =>
        extractMetadata(new File([kind], `${kind}.pdf`));

      expect((await read("first")).title).toBe("Read title");
      expect((await read("corrupt")).title).toBe("corrupt");
      const hung = read("hangs");
      await vi.waitFor(() =>
        expect(fakePdf.calls).toContain("hangs on worker 1"),
      );
      // A file read beside the hung one is not held up by it.
      expect((await read("beside")).title).toBe("Read title");
      await vi.advanceTimersByTimeAsync(20000);
      expect((await hung).title).toBe("hangs");
      closePdfWorkers();
      vi.useRealTimers();

      expect(fakePdf.calls).toEqual([
        "first on worker 1",
        "destroy first",
        "corrupt on worker 1",
        "destroy corrupt",
        "hangs on worker 1",
        "beside on worker 2",
        "destroy beside",
        "destroy hangs",
        "end worker 1",
        "end worker 2",
      ]);
    });

    it("takes a PDF's authors from their own line, not from the text around it", async () => {
      const read = (text: string): Promise<unknown> =>
        extractMetadata(new File([`text\n${text}`], "report.pdf"));

      expect(
        await read(
          "Title: Delta Report\nAuthors: Jane Doe and Omar Diaz\nSummary\nThis report covers water, soil, air",
        ),
      ).toEqual({
        authors: ["Jane Doe", "Omar Diaz"],
        title: "Delta Report",
        year: null,
      });
      expect(
        await read("Water levels rose\nby increasing the flow, as in 2019"),
      ).toEqual({ authors: [], title: "report", year: 2019 });
    });
  });

  it("shows a small but nonzero usage as <1% instead of 0%", () => {
    expect(formatPercent(0)).toBe("0%");
    expect(formatPercent(0.097)).toBe("<1%");
    expect(formatPercent(42.4)).toBe("42%");
    expect(formatPercent(130)).toBe("100%");
  });
});

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}
