import { startTransition, useLayoutEffect, useRef, useState } from "react";

// Rows drawn in full past each edge of the view, so a normal scroll never catches up with them.
const OVERSCAN = 15;
// The window moves this many rows at a time, so most scroll events render nothing.
const STEP = 5;

/** Draws the rows near the view in full and the rest as plain titles, so 1,000 loaded rows cost
 * little more than one screen of them, a fast scroll never shows a blank, and the browser's find
 * still sees every title. Rows are all one height either way. */
export function RowWindow<Row extends { id: string }>({
  renderFull,
  renderPlain,
  rows,
}: {
  renderFull: (row: Row) => React.JSX.Element;
  renderPlain: (row: Row) => React.JSX.Element;
  rows: Row[];
}): React.JSX.Element {
  // Finds the table body from inside it.
  const marker = useRef<HTMLTableRowElement>(null);
  // Where the view was when last measured, and the rows from its top down; none at the top.
  const seen = useRef({ first: 0, height: 0, ids: [] as string[], scroll: 0 });
  const [near, setNear] = useState(new Set<string>());
  // The row last focused or pressed stays full with its neighbours wherever the view goes, so
  // focus, Tab and a closing dialog still find it.
  const [keptId, setKeptId] = useState<string | null>(null);
  const kept = rows.findIndex((row) => row.id === keptId);

  useLayoutEffect(() => {
    const body = marker.current?.parentElement as HTMLTableSectionElement;
    const container = body.closest("[data-slot=table-container]")!;

    // Plain rows already show, so drawing full ones waits for a gap in the scroll.
    function follow(): void {
      startTransition(measure);
    }

    function keep(event: Event): void {
      const row = (event.target as Element).closest("tr");
      const index = row ? row.sectionRowIndex - 1 : -1;
      if (rows[index]) setKeptId(rows[index].id);
    }

    /** Scrolls by the rows that came or went above the view, so the ones on screen hold still.
     * The browser's own anchoring loses its row when a plain one is swapped, and Safari has none. */
    function hold(): void {
      const { first, height, ids, scroll } = seen.current;
      const scroller = scrollerOf(container);
      // A sort, search or folder change has already scrolled back to the top.
      if (!scroller.scrollTop) return;
      for (const [offset, id] of ids.entries()) {
        const index = rows.findIndex((row) => row.id === id);
        // A row that left its neighbour was sorted elsewhere, so the view does not follow it.
        if (index < 0 || rows[index + 1]?.id !== ids[offset + 1]) continue;
        const moved = index - first - offset;
        if (moved) scroller.scrollTop = scroll + moved * height;
        return;
      }
    }

    function measure(): void {
      const view = container.getBoundingClientRect();
      const box = body.getBoundingClientRect();
      const height = box.height / (body.rows.length - 1);
      const above = (Math.max(view.top, 0) - box.top) / height;
      const below =
        (Math.min(view.bottom, window.innerHeight) - box.top) / height;
      const next = rows
        .slice(
          Math.max(Math.floor(above / STEP) * STEP - OVERSCAN, 0),
          Math.max(Math.ceil(below / STEP) * STEP + OVERSCAN, 0),
        )
        .map((row) => row.id);
      const first = Math.floor(above);
      seen.current = {
        first: first,
        height: height,
        ids:
          above > 0
            ? rows.slice(first, Math.ceil(below)).map((row) => row.id)
            : [],
        scroll: scrollerOf(container).scrollTop,
      };
      setNear((current) =>
        next.length === current.size && next.every((id) => current.has(id))
          ? current
          : new Set(next),
      );
    }

    hold();
    measure();
    // Captured, since scrolls do not bubble and either the table or the page may scroll.
    window.addEventListener("scroll", follow, { capture: true, passive: true });
    window.addEventListener("resize", follow);
    body.addEventListener("focusin", keep);
    body.addEventListener("pointerdown", keep);
    return () => {
      window.removeEventListener("scroll", follow, { capture: true });
      window.removeEventListener("resize", follow);
      body.removeEventListener("focusin", keep);
      body.removeEventListener("pointerdown", keep);
    };
  }, [rows]);

  return (
    <>
      <tr hidden ref={marker} />
      {rows.map((row, index) =>
        near.has(row.id) || (kept >= 0 && Math.abs(index - kept) <= 1)
          ? renderFull(row)
          : renderPlain(row),
      )}
    </>
  );
}

/** What scrolls the table: its container, or the page on short screens. */
function scrollerOf(container: Element): Element {
  return container.scrollHeight > container.clientHeight
    ? container
    : window.document.documentElement;
}
