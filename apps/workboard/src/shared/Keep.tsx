import { useLayoutEffect, useRef, type ReactNode } from "react";
import { previewId } from "@/app/document";
import "./keep.css";

/**
 * A block of a screen that holds, until it is drawn, the place it took here last time: what stands under it does not move
 * when its answers come. A placeholder of one fixed height cannot know that a team grew by two people. The block is drawn
 * once it holds no placeholder (`.ui-skel`) any more; from then on its height is its own.
 */

const STORE = "workboard:kept-heights";
/** Another window's width is another height. */
const NEAR_PX = 48;
/** An answer this late holds nothing back: the place is let go. */
const LONGEST_MS = 6000;

type Kept = Record<string, [width: number, height: number]>;
let kept: Kept | null = null;

function heights(): Kept {
  if (kept !== null) return kept;
  try {
    const read: unknown = JSON.parse(localStorage.getItem(STORE) ?? "{}");
    kept = typeof read === "object" && read !== null ? read as Kept : {};
  } catch {
    kept = {};
  }
  return kept;
}

let saving = 0;
function keep(name: string, height: number) {
  heights()[name] = [window.innerWidth, height];
  if (saving !== 0 || previewId !== null) return;
  saving = window.setTimeout(() => {
    saving = 0;
    try {
      localStorage.setItem(STORE, JSON.stringify(kept));
    } catch {
      // This visit alone remembers.
    }
  }, 1000);
}

function lastHeight(name: string): number {
  const [width, height] = heights()[name] ?? [0, 0];
  return Math.abs(width - window.innerWidth) <= NEAR_PX && Number.isFinite(height) ? height : 0;
}

const waits = (box: HTMLElement) => box.childElementCount === 0 || box.querySelector(".ui-skel") !== null;

/**
 * `empty`: the block has its answer and nothing to show. It takes no place, and next time none is held for it.
 * `waiting`: the block says it itself. One that goes back to its placeholder (another page picked) holds its place again.
 */
export function Keep({ name, empty = false, waiting, children }: { name: string; empty?: boolean; waiting?: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const box = ref.current;
    if (box === null || typeof ResizeObserver === "undefined") return undefined;
    const letGo = () => {
      box.style.minHeight = "";
      delete box.dataset.holding;
    };
    if (empty) {
      letGo();
      keep(name, 0);
      return undefined;
    }
    const sizes = new ResizeObserver(() => keep(name, Math.round(box.getBoundingClientRect().height)));
    let changes: MutationObserver | null = null;
    let late = 0;
    const drawn = () => {
      changes?.disconnect();
      window.clearTimeout(late);
      letGo();
      sizes.observe(box);
    };
    const place = lastHeight(name);
    if (waiting ?? waits(box)) {
      if (place > 0) {
        box.style.minHeight = `${place}px`;
        box.dataset.holding = box.childElementCount === 1 && box.firstElementChild!.classList.contains("ui-skel") ? "whole" : "";
      }
      if (waiting === undefined) {
        changes = new MutationObserver(() => {
          if (!waits(box)) drawn();
        });
        changes.observe(box, { childList: true, subtree: true });
      }
      late = window.setTimeout(drawn, LONGEST_MS);
    } else drawn();
    return () => {
      changes?.disconnect();
      sizes.disconnect();
      window.clearTimeout(late);
    };
  }, [name, empty, waiting]);
  return <div ref={ref} className="wb-keep" data-keep={name}>{children}</div>;
}
