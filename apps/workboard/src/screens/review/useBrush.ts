import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { PICK_MINUTES } from "@agency_hub_core/ui/shiftReview";
import { centered, clip, lengthOf, type Span } from "./interval.js";

type Handle = "left" | "right" | "move" | "new";
type Gesture = {
  id: number; el: HTMLDivElement; action: Handle; start: Span; minute: number;
  x: number; moved: boolean;
};
export function translate(start: Span, handle: Handle, delta: number, total: number) {
  if (handle === "left") return { from: Math.max(0, Math.min(start.to - 1, start.from + delta)), to: start.to };
  if (handle === "right") return { from: start.from, to: Math.min(total, Math.max(start.from + 1, start.to + delta)) };
  return clip({ from: start.from + delta, to: start.to + delta }, total);
}

export type Brush = {
  span: Span | null; preview: (next: Span | null) => void; commit: (next: Span | null) => void;
};

export function useBrush(total: number, { span, preview, commit }: Brush) {
  const grip = useRef<Gesture | null>(null);
  const frame = useRef<number | null>(null);
  const [cursor, setCursor] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);
  const at = (e: PointerEvent<HTMLDivElement>) => {
    const { left, width } = e.currentTarget.getBoundingClientRect();
    return Math.max(0, Math.min(total - 1, Math.floor(total * (e.clientX - left) / Math.max(1, width))));
  };
  const cancelFrame = () => {
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
  };
  function finish() {
    const active = grip.current;
    grip.current = null;
    cancelFrame();
    setDragging(false);
    setCursor(null);
    if (active?.el.hasPointerCapture(active.id)) active.el.releasePointerCapture(active.id);
  }
  function cancel() {
    if (!grip.current) return;
    finish();
    preview(null);
  }
  useEffect(() => {
    window.addEventListener("blur", cancel);
    return () => window.removeEventListener("blur", cancel);
  });
  useEffect(() => () => cancelFrame(), []);

  function start(e: PointerEvent<HTMLDivElement>) {
    if (grip.current || !e.isPrimary || e.button !== 0) return;
    const minute = at(e);
    const edge = (e.target as Element).closest("[data-grip]")?.getAttribute("data-grip");
    const action = !span || e.shiftKey ? "new" : edge === "left" || edge === "right" ? edge
      : minute >= span.from && minute < span.to ? "move" : "new";
    e.currentTarget.focus({ preventScroll: true });
    e.currentTarget.setPointerCapture(e.pointerId);
    grip.current = { id: e.pointerId, el: e.currentTarget, action, minute, x: e.clientX, moved: false,
      start: span ?? { from: 0, to: total } };
    setDragging(true);
    setCursor(minute);
  }
  function calculate(e: PointerEvent<HTMLDivElement>, g: Gesture) {
    const minute = at(e);
    if (g.action === "new") return { from: Math.min(g.minute, minute), to: Math.max(g.minute, minute) + 1 };
    const delta = Math.round((e.clientX - g.x) * total / Math.max(1, g.el.getBoundingClientRect().width));
    return translate(g.start, g.action, delta, total);
  }
  function move(e: PointerEvent<HTMLDivElement>) {
    const g = grip.current;
    if (!g) {
      if (e.pointerType === "mouse") setCursor(at(e));
      return;
    }
    if (g.id !== e.pointerId) return;
    const dx = Math.abs(e.clientX - g.x);
    if (!g.moved && dx < (e.pointerType === "touch" ? 6 : 3)) return;
    g.moved = true;
    const next = calculate(e, g);
    const current = at(e);
    cancelFrame();
    frame.current = requestAnimationFrame(() => { preview(next); setCursor(current); frame.current = null; });
  }
  function end(e: PointerEvent<HTMLDivElement>) {
    const g = grip.current;
    if (!g || g.id !== e.pointerId) return;
    const moved = g.moved || Math.abs(e.clientX - g.x) >= 3;
    const next = moved ? calculate(e, g) : g.action === "new" ? centered(g.minute, 2 * PICK_MINUTES, total) : g.start;
    finish();
    commit(next);
  }
  function key(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key === "Escape") {
      if (grip.current) cancel();
      else commit(null);
      e.preventDefault();
      return;
    }
    if (e.ctrlKey || e.metaKey || grip.current) return;
    const current = span ?? centered(cursor ?? Math.floor(total / 2), 2 * PICK_MINUTES, total);
    const dir = e.key === "ArrowLeft" || e.key === "ArrowDown" ? -1 : e.key === "ArrowRight" || e.key === "ArrowUp" ? 1 : 0;
    let next = current;
    if (dir) next = translate(current, e.shiftKey ? "right" : e.altKey ? "left" : "move", dir, total);
    else if (e.key === "Home") next = { from: 0, to: lengthOf(current) };
    else if (e.key === "End") next = { from: total - lengthOf(current), to: total };
    else if (e.key !== "Enter" && e.key !== " ") return;
    e.preventDefault();
    setCursor(null);
    commit(next);
  }
  return {
    dragging, cursor,
    handlers: {
      onPointerDown: start, onPointerMove: move, onPointerUp: end, onPointerCancel: cancel, onLostPointerCapture: cancel,
      onPointerLeave: () => { if (!grip.current) setCursor(null); }, onKeyDown: key,
    },
  };
}
