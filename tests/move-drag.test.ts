// @vitest-environment jsdom
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "../web/node_modules/react/index.js";
import { createRoot } from "../web/node_modules/react-dom/client.js";

import { useMoveDrag } from "../web/src/hooks/use-move-drag";

describe("dragging a row", () => {
  let root: ReturnType<typeof createRoot>;
  let ended: Array<string | null>;
  let opened: number;

  beforeEach(async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    document.elementFromPoint = () => null;
    ended = [];
    opened = 0;
    root = createRoot(
      document.body.appendChild(document.createElement("main")),
    );
    await act(async () =>
      root.render(
        createElement(Row, {
          onEnd: (folder) => ended.push(folder),
          onOpen: () => {
            opened += 1;
          },
        }),
      ),
    );
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  });

  it("does not open the row when the mouse is released after Escape", async () => {
    await point("pointerdown", 0);
    await point("pointermove", 50);
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(ended).toEqual([null]);

    // A browser sends the click right after the release, before any timer can run.
    await act(async () => {
      firePointer("pointerup", 50);
      row().click();
    });
    expect(opened).toBe(0);

    await act(async () => {
      await delay(0);
    });
    await act(async () => row().click());
    expect(opened).toBe(1);
  });
});

async function point(type: string, x: number): Promise<void> {
  await act(async () => firePointer(type, x));
}

function firePointer(type: string, x: number): void {
  row().dispatchEvent(
    new MouseEvent(type, { bubbles: true, button: 0, clientX: x }),
  );
}

function row(): HTMLElement {
  return document.querySelector<HTMLElement>("main:last-of-type button")!;
}

function Row({
  onEnd,
  onOpen,
}: {
  onEnd: (folder: string | null) => void;
  onOpen: () => void;
}) {
  const { startDrag } = useMoveDrag<string>(
    (_, folder) => onEnd(folder),
    () => {},
  );

  return createElement("button", {
    onClick: onOpen,
    onPointerDown: (event) => startDrag(event, "doc-1", "Report"),
  });
}
