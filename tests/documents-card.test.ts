// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  createElement,
  useCallback,
  useState,
} from "../web/node_modules/react/index.js";
import { createRoot } from "../web/node_modules/react-dom/client.js";

import { DocumentsCard } from "../web/src/components/DocumentsCard";
import type { Document } from "../web/src/lib/client";

const TAG_VOCABULARY = {
  colorOf: () => "gray" as const,
  createTag: async (name: string) => ({ color: "gray" as const, name: name }),
  deleteTag: async () => {},
  error: null,
  recolorTag: async () => {},
  tags: [],
};

describe("documents card", () => {
  let crossed: IntersectionObserverCallback;
  let documents: Document[];
  let folders: string[];
  let listed: Document[];
  let notices: string[];
  let root: ReturnType<typeof createRoot>;
  let answer: (response: Response) => void;
  let setFolders: (update: (current: string[]) => string[]) => void;

  /** Holds the folder list, as App does. */
  function Card() {
    const [list, setList] = useState(["a/", "a/b/"]);
    const notify = useCallback((title: string, message: string) => {
      notices.push(`${title}: ${message}`);
    }, []);
    folders = list;
    setFolders = setList;

    return createElement(DocumentsCard, {
      accountMenu: null,
      documents: listed,
      folders: list,
      loadAll: async () => {},
      loadDocuments: async () => {},
      loading: false,
      loadMore: async () => true,
      notify: notify,
      onDelete: async () => true,
      onDeleteSelected: async () => [],
      onReindex: () => {},
      onUsageChange: () => {},
      onView: () => {},
      pages: {},
      setDocuments: (update) => {
        documents = typeof update === "function" ? update(documents) : update;
      },
      setFolders: setList,
      summaries: [],
      tagVocabulary: TAG_VOCABULARY,
      token: "cks_test.secret",
      unlist: () => {},
    });
  }

  beforeEach(async () => {
    documents = [];
    listed = [];
    notices = [];
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("matchMedia", () => ({
      addEventListener: () => {},
      matches: false,
      removeEventListener: () => {},
    }));
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(callback: IntersectionObserverCallback) {
          crossed = callback;
        }
        disconnect(): void {}
        observe(): void {}
      },
    );
    vi.stubEnv("VITE_API_URL", "https://api.cheapkb.test/v1");
    vi.stubGlobal(
      "fetch",
      () =>
        new Promise<Response>((resolve) => {
          answer = resolve;
        }),
    );
    root = createRoot(
      document.body.appendChild(document.createElement("main")),
    );
    await act(async () => root.render(createElement(Card)));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("shows more rows when a busy browser reports leaving and entering at once", async () => {
    listed = Array.from({ length: 60 }, (_, index) => ({
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, 60 - index)).toISOString(),
      documentId: `doc-${index}`,
      status: "EMBEDDED",
      title: `file ${index}.`,
    })) as Document[];
    await act(async () => root.render(createElement(Card, { key: "listed" })));
    expect(document.body.textContent).toContain("Loading more");
    expect(document.body.textContent).not.toContain("file 59.");
    const reports = [{ isIntersecting: false }, { isIntersecting: true }];
    await act(async () =>
      crossed(
        reports as IntersectionObserverEntry[],
        {} as IntersectionObserver,
      ),
    );

    expect(document.body.textContent).toContain("file 59.");
  });

  it("adds the readable files of a drop and names how many were not", async () => {
    await drop([entry("one.txt"), entry("bad.txt", true), entry("two.txt")]);

    expect(document.body.textContent).toContain("one");
    expect(document.body.textContent).toContain("two");
    expect(notices).toEqual([
      "Some files were not added: 1 item could not be read.",
    ]);
  });

  it("keeps the browser from opening a file dropped during a sync", async () => {
    await drop([entry("one.txt")]);
    await click("Sync");

    expect((await drop([entry("two.txt")])).defaultPrevented).toBe(true);
    expect(document.body.textContent).not.toContain("two");
  });

  it("holds unsent files through a network drop and sends each file once", async () => {
    const network = await loseConnection();
    expect(document.body.textContent).toContain("Waiting2");
    expect(network.checks).toBe(1);

    // The workers share one check, however many of them wait.
    await pass(5000);
    expect(network.checks).toBe(2);
    expect(network.sent.toSorted()).toEqual(["a.txt", "b.txt", "c.txt"]);

    network.down = false;
    await pass(5000);
    expect(network.checks).toBe(3);
    expect(network.sent.toSorted()).toEqual([
      "a.txt",
      "b.txt",
      "c.txt",
      "d.txt",
      "e.txt",
    ]);
    expect(document.body.textContent).toContain("Syncing2");
  });

  it("fails the waiting files when the connection stays down", async () => {
    const network = await loseConnection();
    await pass(11 * 60_000);

    expect(network.checks).toBe(120);
    expect(network.sent).toHaveLength(3);
    expect(notices).toEqual([
      "Sync failed: 0 synced, 5 failed. See the rows for details.",
    ]);
    expect(document.body.textContent).toContain("Sync5");
  });

  it("sends a waiting file as soon as the list shows a free slot", async () => {
    const processing = Array.from({ length: 10 }, (_, index) => ({
      createdAt: "2026-01-02T03:04:05.678Z",
      documentId: `doc-${index}`,
      inFlight: true,
      status: "EMBEDDING",
      title: `doc-${index}`,
    })) as Document[];
    const show = async (list: Document[]): Promise<void> => {
      listed = list;
      await act(async () => root.render(createElement(Card)));
    };
    const sent: string[] = [];
    vi.stubGlobal("fetch", (url: string) => {
      sent.push(url);
      return new Promise<Response>(() => {});
    });
    await show(processing);
    await drop([entry("one.txt")]);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await click("Sync");
    await pass(1000);
    expect(sent).toEqual([]);

    await show(processing.slice(1));
    await pass(250);

    expect(sent).toEqual(["https://api.cheapkb.test/v1/upload"]);
  });

  it("gives a file uploaded again its first upload's time, so a refresh covers it", async () => {
    vi.stubGlobal("fetch", async (url: string) =>
      url.endsWith("/upload")
        ? Response.json({
            createdAt: "2026-01-02T03:04:05.678Z",
            documentId: "doc-1",
            maxUploadBytes: 100,
            reused: true,
            uploadFields: {},
            uploadUrl: "https://storage.example.com",
          })
        : new Response(null, { status: 204 }),
    );
    await drop([entry("one.txt")]);
    await click("Sync");
    await act(async () => {
      await vi.waitFor(() => expect(documents).toHaveLength(1));
    });

    expect(documents).toMatchObject([
      {
        createdAt: "2026-01-02T03:04:05.678Z",
        documentId: "doc-1",
        status: "QUEUED",
      },
    ]);
  });

  it("keeps a folder created while a refused delete was running", async () => {
    await press("a/", "Delete");
    await click("Delete");
    expect(folders).toEqual([]);
    await act(async () => setFolders((current) => [...current, "c/"]));
    await act(async () =>
      answer(new Response('{"error":"busy"}', { status: 409 })),
    );

    expect(folders).toEqual(["c/", "a/", "a/b/"]);
  });

  it("keeps a folder created while a refused rename was running", async () => {
    await press("a/", "F2");
    const input = document.querySelector<HTMLInputElement>("[role=tree] input");
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )!.set!.call(input, "z");
      input!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      input!.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, key: "Enter" }),
      );
    });
    expect(folders).toEqual(["z/", "z/b/"]);
    await act(async () => setFolders((current) => [...current, "c/"]));
    await act(async () =>
      answer(new Response('{"error":"busy"}', { status: 409 })),
    );

    expect(folders).toEqual(["c/", "a/", "a/b/"]);
  });
});

/** Clicks the newest button whose text starts with this. */
async function click(name: string): Promise<void> {
  const button = [...document.querySelectorAll("button")]
    .filter((each) => each.textContent?.startsWith(name))
    .at(-1);
  expect(button, name).toBeDefined();
  await act(async () => button!.click());
}

/** Drops entries on the page and waits for them to be read. */
async function drop(entries: object[]): Promise<Event> {
  const event = new Event("drop", { bubbles: true, cancelable: true });
  Object.assign(event, {
    dataTransfer: {
      files: entries,
      items: entries.map((each) => ({ webkitGetAsEntry: () => each })),
    },
  });
  await act(async () => {
    window.dispatchEvent(event);
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
  });

  return event;
}

/** Syncs five files and drops the connection while the first three are being sent. */
async function loseConnection() {
  const network = { checks: 0, down: false, sent: [] as string[] };
  const drops: Array<() => void> = [];
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
    if (url === "/") network.checks += 1;
    if (network.down) return Promise.reject(new TypeError("Failed to fetch"));
    if (!url.endsWith("/upload")) return Promise.resolve(new Response("{}"));
    network.sent.push(JSON.parse(String(init.body)).filename);
    return new Promise<Response>((_resolve, reject) => {
      drops.push(() => reject(new TypeError("Failed to fetch")));
    });
  });
  await drop(["a", "b", "c", "d", "e"].map((name) => entry(`${name}.txt`)));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await click("Sync");
  await vi.waitFor(() => expect(network.sent).toHaveLength(3));
  network.down = true;
  await act(async () => drops.forEach((fail) => fail()));
  await pass(0);

  return network;
}

/** Lets fake time pass and renders what it changed. */
async function pass(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

/** Presses a key on a folder's row in the tree. */
async function press(path: string, key: string): Promise<void> {
  const row = [...document.querySelectorAll("[role=tree] [data-key]")].find(
    (each) => each.getAttribute("data-key")?.endsWith(path),
  );
  expect(row, path).toBeDefined();
  await act(async () => {
    row!.dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, key: key }),
    );
  });
}

/** A dropped file as the browser hands it over; a broken one refuses to be read. */
function entry(name: string, broken = false): object {
  return {
    file: (resolve: (file: File) => void, reject: (error: Error) => void) =>
      broken ? reject(new Error("gone")) : resolve(new File(["text"], name)),
    isDirectory: false,
    isFile: true,
    name: name,
  };
}
