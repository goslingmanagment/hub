import { startTransition, useEffect, useRef, useState, type PointerEvent, type KeyboardEvent } from "react";
import type { Range } from "./types.js";

type Pair = NonNullable<Range>;
type Action = "new" | "move" | "left" | "right";
export type Brush = { span: Pair; preserve: boolean };
type Opts = {
  range: Range;
  domain: Pair;
  snap: (i: number, j: number) => Pair;
  preview?: (value: Brush | null) => void;
  commit: (span: Pair, preserve: boolean) => void;
  focus: (point: number, track?: number) => void;
  clear: () => void;
  current: number;
};

type Gesture = {
  pointer: number;
  action: Action;
  type: string;
  start: Pair;
  view: Pair;
  x: number;
  y: number;
  width: number;
  left: number;
  i: number;
  target: HTMLDivElement;
  didMove: boolean;
};
const clamp = (x: number, l: number, r: number) => Math.max(l, Math.min(x, r));
export function offsetWindow(span: Pair, offset: number, domain: Pair): Pair {
  const size = span[1] - span[0];
  const first = clamp(span[0] + offset, domain[0], domain[1] - size);
  return [first, first + size];
}
export function stretch(span: Pair, delta: number, edge: "left" | "right", domain: Pair): Pair {
  return edge === "left"
    ? [clamp(span[0] + delta, domain[0], span[1] - 1), span[1]]
    : [span[0], clamp(span[1] + delta, span[0] + 1, domain[1])];
}
const same = (v: Range, o: Range) => v === o || (v?.[0] === o?.[0] && v?.[1] === o?.[1]);

// Keep the scale and the initial pointer offset fixed for the entire drag.
// Only a committed interval is reflected in the address, never intermediate frames.
export function useBrush({ range, domain, snap, preview, commit, clear, current: defaultMinute, focus }: Opts) {
  const gesture = useRef<Gesture | null>(null);
  const pending = useRef<{ frame: number; span: Pair } | null>(null);
  const [held, setHeld] = useState(false);
  const [cursor, setCursor] = useState<number | null>(null);
  const current = cursor ?? defaultMinute;
  const [drag, setDrag] = useState<Range>(null);
  function stopFrame() {
    if (pending.current) cancelAnimationFrame(pending.current.frame);
    pending.current = null;
  }
  function finish() {
    const a = gesture.current;
    gesture.current = null;
    setHeld(false);
    stopFrame();
    setDrag(null);
    setCursor(null);
    if (a?.target.hasPointerCapture?.(a.pointer)) a.target.releasePointerCapture(a.pointer);
  }
  function cancel() {
    if (!gesture.current) return;
    finish();
    preview?.(null);
  }
  useEffect(
    () => () => {
      stopFrame();
    },
    [],
  );
  useEffect(() => {
    if (!held) return;
    const blur = () => cancel();
    window.addEventListener("blur", blur);
    return () => window.removeEventListener("blur", blur);
  }, [held]);
  const at = (e: PointerEvent<HTMLDivElement>, rect: Pick<DOMRect, "left" | "width"> = e.currentTarget.getBoundingClientRect(), view = domain) =>
    clamp(view[0] + Math.floor(((e.clientX - rect.left) * (view[1] - view[0])) / Math.max(1, rect.width)), view[0], view[1] - 1);
  function down(e: PointerEvent<HTMLDivElement>) {
    if (!e.isPrimary || e.button !== 0 || gesture.current) return;
    e.currentTarget.focus({ preventScroll: true });
    const rect = e.currentTarget.getBoundingClientRect();
    const i = at(e, rect);
    const grip = (e.target as HTMLElement).closest?.("[data-grip]")?.getAttribute("data-grip") as Action | null;
    const action: Action = range && !e.shiftKey ? (grip ?? (i >= range[0] && i < range[1] ? "move" : "new")) : "new";
    gesture.current = {
      pointer: e.pointerId,
      action,
      type: e.pointerType,
      start: range ?? domain,
      view: domain,
      x: e.clientX,
      y: e.clientY,
      width: Math.max(1, rect.width),
      left: rect.left,
      target: e.currentTarget,
      i,
      didMove: false,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
    setHeld(true);
    setCursor(i);
  }
  function calculate(a: Gesture, e: PointerEvent<HTMLDivElement>): Pair {
    const delta = Math.round(((e.clientX - a.x) * (a.view[1] - a.view[0])) / a.width);
    if (a.action === "move") return offsetWindow(a.start, delta, a.view);
    if (a.action === "left" || a.action === "right") return stretch(a.start, delta, a.action, a.view);
    return snap(a.i, at(e, a, a.view));
  }
  function moved(a: Gesture, e: PointerEvent<HTMLDivElement>) {
    const dx = Math.abs(e.clientX - a.x),
      dy = Math.abs(e.clientY - a.y);
    if (a.didMove) return true;
    if (a.type === "touch" && dy > dx) return false;
    const limit = a.type === "touch" ? 6 : a.action === "new" ? 3 : 1.5;
    if (dx < limit) return false;
    a.didMove = true;
    return true;
  }
  function move(e: PointerEvent<HTMLDivElement>) {
    if (!e.isPrimary) return;
    const a = gesture.current;
    if (!a) {
      setCursor(at(e));
      return;
    }
    if (a.pointer !== e.pointerId || !moved(a, e)) return;
    const span = calculate(a, e);
    if (same(span, pending.current?.span ?? drag)) return;
    if (pending.current) {
      pending.current.span = span;
      return;
    }
    pending.current = {
      span,
      frame: requestAnimationFrame(() => {
        const latest = pending.current?.span;
        pending.current = null;
        if (!latest || gesture.current !== a) return;
        setDrag(latest);
        setCursor(null);
        // The handles follow the pointer immediately. A newer frame may interrupt the expensive desk preview.
        startTransition(() => preview?.({ span: latest, preserve: a.action !== "new" }));
      }),
    };
  }
  function end(e: PointerEvent<HTMLDivElement>) {
    const a = gesture.current;
    if (!a || e.pointerId !== a.pointer) return;
    const didMove = moved(a, e);
    if (!didMove && a.type === "touch" && Math.abs(a.y - e.clientY) > Math.abs(a.x - e.clientX) + 6) {
      cancel();
      return;
    }
    const span = didMove ? calculate(a, e) : null;
    finish();
    if (span) {
      if (a.action !== "new" && same(span, range)) {
        preview?.(null);
        return;
      }
      commit(span, a.action !== "new");
    } else if (a.action !== "left" && a.action !== "right") {
      const rect = e.currentTarget.getBoundingClientRect();
      focus(at(e), clamp(Math.floor((3 * (e.clientY - rect.top)) / Math.max(1, rect.height)), 0, 2));
    }
  }
  function key(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (gesture.current) {
        cancel();
        return;
      }
      setCursor(null);
      clear();
      return;
    }
    if (gesture.current || e.metaKey || e.ctrlKey) return;
    const step = e.shiftKey ? 10 : 1;
    const offset = (
      {
        ArrowLeft: -step,
        ArrowRight: step,
        Home: domain[0] - (range?.[0] ?? current),
        End: domain[1] - (range?.[1] ?? current + 1),
      } as Record<string, number>
    )[e.key];
    if (offset !== undefined) {
      e.preventDefault();
      if (range) {
        const next = e.altKey
          ? stretch(range, offset, e.shiftKey ? "left" : "right", domain)
          : offsetWindow(range, offset, domain);
        setCursor(null);
        if (!same(range, next)) commit(next, true);
      } else setCursor(clamp(current + offset, domain[0], domain[1] - 1));
    }
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      focus(current);
    }
  }
  return {
    cursor,
    drag,
    setCursor,
    handlers: {
      "data-brushing": held || undefined,
      onPointerDown: down,
      onPointerMove: move,
      onPointerUp: end,
      onPointerCancel: (e: PointerEvent<HTMLDivElement>) => {
        if (gesture.current?.pointer === e.pointerId) cancel();
      },
      onLostPointerCapture: (e: PointerEvent<HTMLDivElement>) => {
        if (e.target === e.currentTarget && gesture.current?.pointer === e.pointerId) cancel();
      },
      onKeyDown: key,
      onPointerLeave: () => {
        if (!gesture.current) setCursor(null);
      },
      onFocus: () => setCursor((v) => v ?? current),
      onBlur: () => {
        if (!gesture.current) setCursor(null);
      },
    },
  };
}
