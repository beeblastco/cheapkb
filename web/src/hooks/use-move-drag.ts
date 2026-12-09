import { useCallback, useEffect, useRef, useState } from "react";

// A mouse drag starts once it moves this far; a touch drag after a still hold this long.
const MOUSE_START_PX = 6;
const TOUCH_HOLD_MS = 500;
const TOUCH_SLOP_PX = 8;
// The chip sits just below and right of the pointer, clear of what it points at.
const CHIP_OFFSET_PX = 12;

export interface MoveDrag<Payload> {
  label: string;
  payload: Payload;
  pointerType: string;
}

/** Drags rows or folders onto folders with a mouse or a held finger. Drop targets carry
 * data-drop-folder with their path. The pointer's place is set as --drag-x and --drag-y on the
 * page, so the chip follows it without a render; only a new target or the drag starting or
 * ending renders. onEnd gets the folder it was dropped on, or null when dropped elsewhere or
 * cancelled. */
export function useMoveDrag<Payload>(
  onEnd: (payload: Payload, folder: string | null) => void,
  onLift: (drag: MoveDrag<Payload>) => void,
): {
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
  const onEndRef = useRef(onEnd);
  const onLiftRef = useRef(onLift);

  useEffect(() => {
    onEndRef.current = onEnd;
    onLiftRef.current = onLift;
  });

  // Stable, so memoized rows that start drags keep their props.
  const startDrag = useCallback(
    (event: React.PointerEvent, payload: Payload, label: string): void => {
      if (event.button !== 0 || busy.current) return;
      busy.current = true;
      const { clientX: startX, clientY: startY, pointerType } = event;
      const touch = pointerType !== "mouse";
      const root = window.document.documentElement.style;
      let active = false;
      let over: string | null = null;
      let dropped: string | null = null;
      let timer = 0;

      function activate(): void {
        active = true;
        const next = {
          label: label,
          payload: payload,
          pointerType: pointerType,
        };
        place(startX, startY);
        setDrag(next);
        onLiftRef.current(next);
        // Dragging across rows must not select their text, nor a held finger's.
        window.getSelection()?.removeAllRanges();
        root.setProperty("user-select", "none");
        root.setProperty("-webkit-user-select", "none");
      }

      function place(x: number, y: number): void {
        root.setProperty("--drag-x", `${x + CHIP_OFFSET_PX}px`);
        root.setProperty("--drag-y", `${y + CHIP_OFFSET_PX}px`);
      }

      function move(moveEvent: PointerEvent): void {
        const distance = Math.hypot(
          moveEvent.clientX - startX,
          moveEvent.clientY - startY,
        );
        if (!active) {
          if (touch && distance > TOUCH_SLOP_PX) return stop();
          if (!touch && distance > MOUSE_START_PX) activate();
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
        if (active) {
          // The release would otherwise click the row or folder under it; a later click is real.
          window.addEventListener("click", swallowClick, { capture: true });
          window.setTimeout(
            () =>
              window.removeEventListener("click", swallowClick, {
                capture: true,
              }),
            0,
          );
        }
        stop();
      }

      function key(keyEvent: KeyboardEvent): void {
        if (keyEvent.key === "Escape") stop();
      }

      // While lifted, a moving finger drags instead of scrolling the page.
      function holdScroll(touchEvent: TouchEvent): void {
        if (active) touchEvent.preventDefault();
      }

      function stop(): void {
        window.clearTimeout(timer);
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", up);
        window.removeEventListener("pointercancel", stop);
        window.removeEventListener("keydown", key);
        window.removeEventListener("touchmove", holdScroll);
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
      window.addEventListener("touchmove", holdScroll, { passive: false });
      if (touch) timer = window.setTimeout(activate, TOUCH_HOLD_MS);
    },
    [],
  );

  return { drag: drag, startDrag: startDrag, target: target };
}

function swallowClick(event: MouseEvent): void {
  event.preventDefault();
  event.stopPropagation();
}
