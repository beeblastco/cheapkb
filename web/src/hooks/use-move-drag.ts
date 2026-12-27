import { useCallback, useEffect, useRef, useState } from "react";

// A mouse drag starts once it moves this far; a touch opens actions after a still hold this long.
const MOUSE_START_PX = 6;
const TOUCH_HOLD_MS = 500;
const TOUCH_SLOP_PX = 8;
// The chip sits just below and right of the pointer, clear of what it points at.
const CHIP_OFFSET_PX = 12;

export interface MoveDrag<Payload> {
  label: string;
  payload: Payload;
}

/** Calls onHold after a still half-second touch, unless the finger moves or lifts first, and
 * swallows the click its release sends. Touch rows open their actions this way instead of dragging. */
export function startHold(event: React.PointerEvent, onHold: () => void): void {
  const { clientX: startX, clientY: startY } = event;
  const timer = window.setTimeout(() => {
    stop();
    onHold();
    window.addEventListener("click", swallowClick, { capture: true });
    window.addEventListener("pointerup", release, { once: true });
    window.addEventListener("pointercancel", release, { once: true });
  }, TOUCH_HOLD_MS);

  function move(moveEvent: PointerEvent): void {
    const distance = Math.hypot(
      moveEvent.clientX - startX,
      moveEvent.clientY - startY,
    );
    if (distance > TOUCH_SLOP_PX) stop();
  }

  function release(): void {
    window.setTimeout(
      () =>
        window.removeEventListener("click", swallowClick, { capture: true }),
      0,
    );
  }

  function stop(): void {
    window.clearTimeout(timer);
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", stop);
    window.removeEventListener("pointercancel", stop);
  }

  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", stop);
  window.addEventListener("pointercancel", stop);
}

/** Drags rows or folders with a mouse or pen onto elements whose data-drop-folder holds a path; the
 * chipRef element follows without a render. onEnd gets that path, or null if it was not dropped on one. */
export function useMoveDrag<Payload>(
  onEnd: (payload: Payload, folder: string | null) => void,
  onLift: (drag: MoveDrag<Payload>) => void,
): {
  chipRef: (element: HTMLElement | null) => void;
  drag: MoveDrag<Payload> | null;
  startDrag: (
    event: React.PointerEvent,
    payload: Payload,
    label: string,
  ) => void;
  target: string | null;
} {
  const [drag, setDrag] = useState<MoveDrag<Payload> | null>(null);
  const [target, setTarget] = useState<string | null>(null);
  const busy = useRef(false);
  const chip = useRef<HTMLElement | null>(null);
  const chipPlace = useRef("");
  const onEndRef = useRef(onEnd);
  const onLiftRef = useRef(onLift);

  useEffect(() => {
    onEndRef.current = onEnd;
    onLiftRef.current = onLift;
  });

  // The chip mounts after the drag's first move, so it takes the latest place as it does.
  const chipRef = useCallback((element: HTMLElement | null): void => {
    chip.current = element;
    if (element) element.style.translate = chipPlace.current;
  }, []);

  // Stable, so memoized rows that start drags keep their props.
  const startDrag = useCallback(
    (event: React.PointerEvent, payload: Payload, label: string): void => {
      if (event.button !== 0 || busy.current) return;
      busy.current = true;
      const { clientX: startX, clientY: startY } = event;
      const root = window.document.documentElement.style;
      let active = false;
      let over: string | null = null;
      let dropped: string | null = null;

      function activate(): void {
        active = true;
        const next = {
          label: label,
          payload: payload,
        };
        place(startX, startY);
        setDrag(next);
        onLiftRef.current(next);
        // Dragging across rows must not select their text.
        window.getSelection()?.removeAllRanges();
        root.setProperty("user-select", "none");
        root.setProperty("-webkit-user-select", "none");
      }

      // Only the chip is styled: a custom property on the page would restyle every element per move.
      function place(x: number, y: number): void {
        chipPlace.current = `${x + CHIP_OFFSET_PX}px ${y + CHIP_OFFSET_PX}px`;
        if (chip.current) chip.current.style.translate = chipPlace.current;
      }

      function move(moveEvent: PointerEvent): void {
        const distance = Math.hypot(
          moveEvent.clientX - startX,
          moveEvent.clientY - startY,
        );
        if (!active) {
          if (distance > MOUSE_START_PX) activate();
          if (!active) return;
        }
        place(moveEvent.clientX, moveEvent.clientY);
        const element = window.document.elementFromPoint(
          moveEvent.clientX,
          moveEvent.clientY,
        );
        const next =
          element?.closest<HTMLElement>("[data-drop-folder]")?.dataset
            .dropFolder ?? null;
        if (next !== over) {
          over = next;
          setTarget(next);
        }
      }

      function up(): void {
        dropped = over;
        if (active) swallowReleaseClick();
        stop();
      }

      function key(keyEvent: KeyboardEvent): void {
        if (keyEvent.key !== "Escape") return;
        // The button is still down, so its release must not click what is under it.
        if (active) {
          window.addEventListener("pointerup", release);
          window.addEventListener("pointercancel", release);
        }
        stop();
      }

      function release(releaseEvent: PointerEvent): void {
        window.removeEventListener("pointerup", release);
        window.removeEventListener("pointercancel", release);
        if (releaseEvent.type === "pointerup") swallowReleaseClick();
      }

      function stop(): void {
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", up);
        window.removeEventListener("pointercancel", stop);
        window.removeEventListener("keydown", key);
        busy.current = false;
        if (!active) return;
        active = false;
        root.removeProperty("user-select");
        root.removeProperty("-webkit-user-select");
        setDrag(null);
        setTarget(null);
        onEndRef.current(payload, dropped);
      }

      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", up);
      window.addEventListener("pointercancel", stop);
      window.addEventListener("keydown", key);
    },
    [],
  );

  return { chipRef: chipRef, drag: drag, startDrag: startDrag, target: target };
}

function swallowClick(event: MouseEvent): void {
  event.preventDefault();
  event.stopPropagation();
}

// The release would otherwise click the row or folder under it; a later click is real.
function swallowReleaseClick(): void {
  window.addEventListener("click", swallowClick, { capture: true });
  window.setTimeout(
    () =>
      window.removeEventListener("click", swallowClick, {
        capture: true,
      }),
    0,
  );
}
