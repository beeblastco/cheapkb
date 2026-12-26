// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  createElement,
  useState,
} from "../web/node_modules/react/index.js";
import { createRoot } from "../web/node_modules/react-dom/client.js";

import {
  SettingsDialog,
  type SettingsTab,
} from "../web/src/components/SettingsDialog";

describe("settings dialog", () => {
  let root: ReturnType<typeof createRoot>;
  let loads: number;
  let openTab: (tab: SettingsTab) => void;

  /** Keeps the tab open, as Workspace does. */
  function Settings() {
    const [tab, setTab] = useState<SettingsTab | null>("agent");
    openTab = setTab;

    return createElement(SettingsDialog, {
      documents: [],
      folders: [],
      notify: () => {},
      onDeleteAllData: async () => {},
      onTabChange: setTab,
      tab: tab,
      token: "cks_test.secret",
      usage: null,
    });
  }

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubEnv("VITE_API_URL", "https://api.cheapkb.test/v1");
    loads = 0;
    root = createRoot(
      document.body.appendChild(document.createElement("main")),
    );
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("offers a retry when the keys fail to load", async () => {
    vi.stubGlobal("fetch", async () => {
      loads += 1;
      return loads === 1
        ? new Response('{"error":"down"}', { status: 500 })
        : new Response('{"keys":[]}');
    });

    await act(async () => root.render(createElement(Settings)));
    expect(document.body.textContent).toContain("Couldn't load your keys");
    await click("Retry");

    expect(document.body.textContent).toContain("No keys yet");
  });

  it("drops a new key from the setup snippet once it is revoked or the data is deleted", async () => {
    vi.stubGlobal("fetch", async (_url: string, options: RequestInit) => {
      if (options.method === "GET") return new Response('{"keys":[]}');
      if (options.method === "DELETE")
        return new Response(null, { status: 204 });
      return new Response(
        JSON.stringify({
          apiKey: "ckb_secret",
          createdAt: "2026-01-01T00:00:00.000Z",
          folder: "",
          id: "key-1",
          name: "Laptop",
          permissions: ["read"],
        }),
      );
    });
    await act(async () => root.render(createElement(Settings)));

    await createKey();
    expect(document.body.textContent).toContain("Bearer ckb_secret");
    await click("Revoke Laptop");
    await click("Revoke");
    expect(document.body.textContent).toContain("Bearer <MCP_KEY>");

    await createKey();
    await act(async () => openTab("account"));
    await click("Delete all my data");
    await click("Delete everything");
    await act(async () => openTab("agent"));
    expect(document.body.textContent).toContain("Bearer <MCP_KEY>");
  });
});

/** Clicks the newest button with this text or label. */
async function click(name: string): Promise<void> {
  const button = [...document.querySelectorAll("button")]
    .filter(
      (each) =>
        each.textContent === name || each.getAttribute("aria-label") === name,
    )
    .at(-1);
  expect(button, name).toBeDefined();
  await act(async () => button!.click());
}

async function createKey(): Promise<void> {
  await click("New key");
  await click("Create key");
  await click("Done");
}
