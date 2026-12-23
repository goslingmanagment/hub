import { useLayoutEffect, useRef, type RefObject } from "react";

/**
 * How a box that floats over the page leaves it. The caller simply stops drawing the box (`{open && <Modal/>}`), so React
 * takes it away at once; for the time of its fade a still copy stands in its place. The copy is a picture only: `inert`,
 * out of the accessibility tree, without a role (nobody finds a second window) and without a pointer, so whatever is
 * under it answers the very next press.
 */

/** The moves of the box itself; everything fades. */
const AWAY = {
  /** A window over the page: settles back. */
  modal: "translateY(4px) scale(.985)",
  /** A panel at the right edge: goes where it came from. */
  drawer: "translateX(24px)",
  /** A panel at the left edge (the menu on a phone). */
  side: "translateX(-24px)",
  /** A veil, a menu, a hint: no move. */
  none: "none",
} as const;

export type LeaveMove = keyof typeof AWAY;

/** Shorter than the way in: the reader is already elsewhere. What only fades is gone sooner still. */
export const LEAVE_MS = { move: 150, fade: 100 };
const EASE = "cubic-bezier(.4, 0, 1, 1)";

const calm = () => typeof window.matchMedia !== "function" || window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * Puts a still copy of `element` in its place and fades it out. `inner` — a selector of the part that moves, when that is
 * not the whole of it (a window on its veil).
 */
export function leaveBehind(element: HTMLElement, move: LeaveMove, inner?: string): void {
  if (!element.isConnected || typeof element.animate !== "function" || document.visibilityState !== "visible" || calm()) return;
  const opacity = getComputedStyle(element).opacity;
  const copy = element.cloneNode(true) as HTMLElement;
  copy.dataset.uiLeaving = "";
  copy.inert = true;
  copy.setAttribute("aria-hidden", "true");
  // Nor a second window for whoever looks for one, nor a radio button of the group of a window opened again.
  for (const node of [copy, ...copy.querySelectorAll("[role], [aria-modal], [name]")]) {
    for (const attribute of ["role", "aria-modal", "name"]) node.removeAttribute(attribute);
  }
  // A copy of a frame or a film would load again.
  for (const node of copy.querySelectorAll("iframe, video, audio")) node.remove();
  element.after(copy);
  keepScroll(element, copy);

  const timing: KeyframeAnimationOptions = { duration: AWAY[move] === "none" ? LEAVE_MS.fade : LEAVE_MS.move, easing: EASE, fill: "forwards" };
  const moving = inner === undefined ? copy : copy.querySelector<HTMLElement>(inner);
  if (AWAY[move] !== "none") moving?.animate([{ transform: "none" }, { transform: AWAY[move] }], timing);
  const fade = copy.animate([{ opacity }, { opacity: 0 }], timing);
  const gone = () => copy.remove();
  fade.addEventListener("finish", gone);
  fade.addEventListener("cancel", gone);
}

/** A copy starts at its top; the reader sees the place they left. */
function keepScroll(from: HTMLElement, to: HTMLElement) {
  const places = [...from.querySelectorAll<HTMLElement>("*")].flatMap((node, index) => (node.scrollTop > 0 ? [{ index, top: node.scrollTop }] : []));
  if (places.length === 0 || from.querySelector("iframe, video, audio") !== null) return;
  const nodes = to.querySelectorAll<HTMLElement>("*");
  for (const { index, top } of places) nodes[index]?.scrollTo({ top, behavior: "instant" });
}

/**
 * Marks a floating box that fades when it goes: drawn right BEFORE the box (React takes children away in order, so here the
 * box still stands in the page and its ref still holds it).
 */
export function Leave({ of, move, inner }: { of: RefObject<HTMLElement | null>; move: LeaveMove; inner?: string }) {
  const how = useRef({ move, inner });
  useLayoutEffect(() => {
    how.current = { move, inner };
  });
  useLayoutEffect(() => () => {
    if (of.current) leaveBehind(of.current, how.current.move, how.current.inner);
  }, [of]);
  return null;
}
