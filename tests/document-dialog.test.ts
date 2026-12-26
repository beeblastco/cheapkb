// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  createElement,
  useState,
} from "../web/node_modules/react/index.js";
import { createRoot } from "../web/node_modules/react-dom/client.js";

import { DocumentDialog } from "../web/src/components/DocumentDialog";
import type { Document } from "../web/src/lib/types";

const DOCUMENT: Document = {
  chunkCount: 42,
  documentId: "doc-1",
  status: "EMBEDDED",
  tags: [],
  title: "Report",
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

  it("shows the list's live chunk count over the one fetched on open", () => {
    const label = [...document.querySelectorAll("dt")].find(
      (term) => term.textContent === "Chunks",
    );

    expect(label?.nextElementSibling?.textContent).toBe("42");
  });
});

/** Opens the tag list, clicks one tag and closes the list, which saves the pick. */
async function toggleTag(name: string): Promise<void> {
  await act(async () => tagsButton().click());
  const option = [
    ...document.querySelectorAll<HTMLElement>("[role=option]"),
  ].find((row) => row.textContent === name);
  await act(async () => option!.click());
  await act(async () => tagsButton().click());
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
      createTag: async () => ({ color: "gray", name: "" }),
      deleteTag: async () => {},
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
