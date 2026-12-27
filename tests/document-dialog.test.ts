// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  createElement,
  useState,
} from "../web/node_modules/react/index.js";
import { createRoot } from "../web/node_modules/react-dom/client.js";

import { DocumentDialog } from "../web/src/components/DocumentDialog";
import type { Document, Tag } from "../web/src/lib/types";

const DOCUMENT: Document = {
  chunkCount: 42,
  documentId: "doc-1",
  status: "EMBEDDED",
  tags: [],
  title: "Report",
};

// Lets a test hold or refuse the tag list's own requests.
const vocabulary = {
  createTag: async (): Promise<Tag> => ({ color: "gray", name: "" }),
  deleteTag: async (): Promise<void> => {},
};

describe("document sheet", () => {
  let root: ReturnType<typeof createRoot>;
  // Each save waits here until the test lets the server answer.
  let answers: Array<() => void>;
  let saved: string[][];

  beforeEach(async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubEnv("VITE_API_URL", "https://api.cheapkb.test/v1");
    answers = [];
    saved = [];
    vi.stubGlobal("fetch", async (_url: string, options: RequestInit) => {
      const { tags } = JSON.parse(String(options.body));
      saved.push(tags);
      await new Promise<void>((resolve) => {
        answers.push(resolve);
      });
      return new Response(JSON.stringify({ tags: tags }));
    });
    root = createRoot(
      document.body.appendChild(document.createElement("main")),
    );
    await act(async () => root.render(createElement(Sheet)));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("keeps a queued tag edit when the one before it is saved", async () => {
    await toggleTag("x");
    await toggleTag("y");
    await act(async () => answers[0]());
    await toggleTag("z");
    await act(async () => answers[1]());

    expect(saved).toEqual([["x"], ["x", "y"], ["x", "y", "z"]]);
  });

  it("takes a new tag off again when it is refused after the list closed", async () => {
    let refuse: () => void = () => {};
    vocabulary.createTag = () =>
      new Promise((_, reject) => {
        refuse = () => reject(new Error("Tag limit reached"));
      });

    await createTag("new");
    expect(saved).toEqual([["new"]]);
    await act(async () => refuse());
    await act(async () => answers[0]());

    expect(saved).toEqual([["new"], []]);
  });

  it("keeps another tag's delete confirm open when an earlier delete lands", async () => {
    let finish: () => void = () => {};
    vocabulary.deleteTag = () =>
      new Promise((resolve) => {
        finish = resolve;
      });

    await askToDelete("x");
    await act(async () => dialogButton("Delete").click());
    await act(async () => {
      dialog()!.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, key: "Escape" }),
      );
    });
    await askToDelete("y");
    await act(async () => finish());

    expect(dialog()?.textContent).toContain("Delete tag “y”?");
  });

  it("shows the list's live chunk count over the one fetched on open", () => {
    const label = [...document.querySelectorAll("dt")].find(
      (term) => term.textContent === "Chunks",
    );

    expect(label?.nextElementSibling?.textContent).toBe("42");
  });
});

/** Presses a tag's delete button, which opens its confirm. Opens the tag list if it is closed. */
async function askToDelete(name: string): Promise<void> {
  const button = (): HTMLElement | null =>
    document.querySelector(`[aria-label="Delete tag ${name}"]`);
  if (!button()) await act(async () => tagsButton().click());
  await act(async () => button()!.click());
}

/** Types a tag that does not exist yet, picks Create and closes the list. */
async function createTag(name: string): Promise<void> {
  await act(async () => tagsButton().click());
  const input = document.querySelector<HTMLInputElement>(
    "[aria-label='Find or create a tag']",
  )!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!.call(input, name);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () =>
    document.querySelector<HTMLElement>("[role=option]")!.click(),
  );
  await act(async () => tagsButton().click());
}

/** Opens the tag list, clicks one tag and closes the list, which saves the pick. */
async function toggleTag(name: string): Promise<void> {
  await act(async () => tagsButton().click());
  const option = [
    ...document.querySelectorAll<HTMLElement>("[role=option]"),
  ].find((row) => row.textContent === name);
  await act(async () => option!.click());
  await act(async () => tagsButton().click());
}

function dialog(): HTMLElement | null {
  return document.querySelector<HTMLElement>("[role=alertdialog]");
}

function dialogButton(name: string): HTMLElement {
  return [...dialog()!.querySelectorAll("button")].find(
    (button) => button.textContent === name,
  )!;
}

/** The sheet over one document whose details were fetched before it had chunks. */
function Sheet() {
  const [documents, setDocuments] = useState([DOCUMENT]);

  return createElement(DocumentDialog, {
    data: { chunkCount: 0 },
    document: documents[0],
    loading: false,
    notify: () => {},
    onClose: () => {},
    onDelete: async () => true,
    setDocuments: setDocuments,
    tagVocabulary: {
      colorOf: () => "gray",
      createTag: async () => vocabulary.createTag(),
      deleteTag: async () => vocabulary.deleteTag(),
      error: null,
      recolorTag: async () => {},
      tags: ["x", "y", "z"].map((name) => ({ color: "gray", name: name })),
    },
    token: "cks_test.secret",
  });
}

function tagsButton(): HTMLElement {
  return document.querySelector<HTMLElement>(
    "[aria-label='Edit tags'], [aria-label='Add tags']",
  )!;
}
