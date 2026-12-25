import { useLayoutEffect, useRef, type RefObject } from "react";

/**
 * The mark of the picked item travels to the new item instead of jumping there: the raised plate of a segment, the line
 * under a tab. Nothing stands in the page for it, and nothing is measured until the pick changes; then the two items are
 * read once and one short animation runs on the compositor. A press in the middle goes on from where the mark is.
 */

const TIMING = { duration: 200, easing: "cubic-bezier(.2, .8, .2, 1)" } satisfies KeyframeAnimationOptions;
const PICKED = '[aria-pressed="true"], [aria-current="page"]';

const calm = () => typeof window.matchMedia !== "function" || window.matchMedia("(prefers-reduced-motion: reduce)").matches;

type Box = { x: number; y: number; width: number; height: number };

function boxOf(element: Element): Box {
  const { left, top, width, height } = element.getBoundingClientRect();
  return { x: left, y: top, width, height };
}

const fromTo = (from: Box, to: Box) => [
  { transform: `translate(${from.x - to.x}px, ${from.y - to.y}px) scale(${from.width / to.width}, ${from.height / to.height})`, transformOrigin: "0 0" },
  { transform: "none", transformOrigin: "0 0" },
];

/** A plate of the item's own look moves under the words; the item's own is not drawn meanwhile. Returns what is moving. */
function glidePlate(group: HTMLElement, item: HTMLElement, from: Box, to: Box): { mark: HTMLElement; stop: () => void } {
  const look = getComputedStyle(item);
  const mark = document.createElement("span");
  mark.setAttribute("aria-hidden", "true");
  Object.assign(mark.style, {
    position: "absolute", left: `${item.offsetLeft}px`, top: `${item.offsetTop}px`, width: `${to.width}px`, height: `${to.height}px`, zIndex: "-1",
    pointerEvents: "none", borderRadius: look.borderRadius, backgroundColor: look.backgroundColor, boxShadow: look.boxShadow,
  } satisfies Partial<CSSStyleDeclaration>);
  group.append(mark);
  const bare = { backgroundColor: "transparent", boxShadow: "none" };
  const own = item.animate([bare, bare], { duration: TIMING.duration });
  const move = mark.animate(fromTo(from, to), TIMING);
  const stop = () => {
    own.cancel();
    mark.remove();
  };
  move.addEventListener("finish", stop);
  return { mark, stop };
}

/** Where the line of a row stood when the row went: every tab of a screen draws its own header, with its own row. */
const left = new Map<string, { box: Box; at: number }>();
const SAME_MOVE_MS = 400;

function glideLine(item: HTMLElement, from: Box) {
  const to = boxOf(item);
  if (from.width === 0 || to.width === 0 || (from.x === to.x && from.width === to.width)) return;
  item.animate([
    { transform: `translateX(${from.x - to.x}px) scaleX(${from.width / to.width})`, transformOrigin: "0 0" },
    { transform: "none", transformOrigin: "0 0" },
  ], { ...TIMING, pseudoElement: "::after" });
}

/**
 * `plate` — the picked item is a raised plate in a track (the track is `position: relative; isolation: isolate` in CSS);
 * `line` — the line is the picked item's `::after`. `name` — the row's own name, when the next screen draws the row anew.
 */
export function useGlide(group: RefObject<HTMLElement | null>, kind: "plate" | "line" = "plate", name?: string): void {
  const picked = useRef<HTMLElement | null>(null);
  const moving = useRef<{ mark: HTMLElement; stop: () => void } | null>(null);
  useLayoutEffect(() => {
    const root = group.current;
    const item = root?.querySelector<HTMLElement>(PICKED) ?? null;
    const before = picked.current;
    if (item === before) return;
    picked.current = item;
    if (!root || !item || typeof item.animate !== "function" || calm()) return;
    if (kind === "line") {
      const gone = before === null && name !== undefined ? left.get(name) : undefined;
      if (before && root.contains(before)) glideLine(item, boxOf(before));
      else if (gone && performance.now() - gone.at < SAME_MOVE_MS) glideLine(item, gone.box);
      return;
    }
    if (!before || !root.contains(before)) return;
    // Before anything is measured: the plate is what moves, so neither item fades its own.
    for (const one of [before, item]) one.style.transitionProperty = "color";
    const from = boxOf(moving.current?.mark.isConnected ? moving.current.mark : before), to = boxOf(item);
    moving.current?.stop();
    moving.current = from.width > 0 && to.width > 0 ? glidePlate(root, item, from, to) : null;
    for (const one of [before, item]) one.style.transitionProperty = "";
  });
  useLayoutEffect(() => () => {
    if (name !== undefined && picked.current) left.set(name, { box: boxOf(picked.current), at: performance.now() });
  }, [name]);
}
