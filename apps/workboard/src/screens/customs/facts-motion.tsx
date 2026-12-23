import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { cx } from "@agency_hub_core/ui";

export const CF_EASE = "cubic-bezier(0.22, 1, 0.36, 1)";
const COLLAPSE_MS = 260;
const RESIZE_MS = 240;
const FLIP_MS = 240;

export function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export function scrollBehavior(): ScrollBehavior {
  return prefersReducedMotion() ? "auto" : "smooth";
}

type Phase = "closed" | "opening" | "open" | "closing";

/**
 * Interruptible CSS-grid accordion (`0fr` ↔ `1fr`) with lazy mount and clean unmount after closing.
 * The outer shell stays in the DOM so open/close transitions start on frame 0 without forced reflows.
 * When `contentKey` changes while open (e.g. skeleton → loaded body), height glides via WAAPI.
 */
export function Collapse({ open, contentKey, className, children }: {
  open: boolean;
  contentKey?: string;
  className?: string;
  children: ReactNode;
}) {
  const [prevOpen, setPrevOpen] = useState(open);
  const [phase, setPhase] = useState<Phase>(open ? "open" : "closed");
  if (open !== prevOpen) {
    setPrevOpen(open);
    setPhase(prefersReducedMotion() ? (open ? "open" : "closed") : open ? "opening" : "closing");
  }

  const outerRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const lastHeightRef = useRef(0);
  const prevKeyRef = useRef(contentKey);
  const resizeAnimRef = useRef<Animation | null>(null);
  const mounted = open || phase !== "closed";

  // Settle opening → open (restoring overflow: visible) and closing → closed (unmounting children).
  useEffect(() => {
    if (phase !== "opening" && phase !== "closing") return;
    const outer = outerRef.current;
    const target: Phase = phase === "opening" ? "open" : "closed";
    if (!outer || prefersReducedMotion()) {
      setPhase(target);
      return;
    }
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      setPhase(target);
    };
    const onEnd = (event: TransitionEvent) => {
      if (event.target === outer && event.propertyName === "grid-template-rows") finish();
    };
    outer.addEventListener("transitionend", onEnd);
    const timer = window.setTimeout(finish, COLLAPSE_MS + 80);
    return () => {
      outer.removeEventListener("transitionend", onEnd);
      window.clearTimeout(timer);
    };
  }, [phase]);

  // Track rendered height while open so async content swaps (skeleton → body) glide from the exact visual height.
  useEffect(() => {
    if (contentKey === undefined || !mounted) return;
    const outer = outerRef.current;
    if (!outer) return;
    lastHeightRef.current = outer.getBoundingClientRect().height;
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      lastHeightRef.current = outer.getBoundingClientRect().height;
    });
    observer.observe(outer);
    return () => observer.disconnect();
  }, [contentKey !== undefined, mounted]);

  // Cancel any in-flight height glide if the user closes mid-swap.
  useLayoutEffect(() => {
    if (open) return;
    const outer = outerRef.current;
    if (resizeAnimRef.current) {
      resizeAnimRef.current.cancel();
      resizeAnimRef.current = null;
    }
    if (outer) delete outer.dataset.resizing;
  }, [open]);

  // Smoothly interpolate height when async content swaps inside an already-open Collapse.
  useLayoutEffect(() => {
    const prevKey = prevKeyRef.current;
    prevKeyRef.current = contentKey;
    if (contentKey === undefined || prevKey === undefined || prevKey === contentKey || !open || prefersReducedMotion()) return;
    const outer = outerRef.current;
    const inner = innerRef.current;
    if (!outer || !inner || !outer.animate) return;
    const from = lastHeightRef.current;
    // Only just begun to open: its own transition goes on to the new content's height. Measuring would end it at once.
    if (from <= 0) return;
    resizeAnimRef.current?.cancel();
    outer.dataset.resizing = "true";
    const to = inner.scrollHeight;
    if (to <= 0 || Math.abs(to - from) < 4) {
      delete outer.dataset.resizing;
      lastHeightRef.current = outer.getBoundingClientRect().height;
      return;
    }
    const anim = outer.animate(
      [{ height: `${from}px` }, { height: `${to}px` }],
      { duration: RESIZE_MS, easing: CF_EASE },
    );
    resizeAnimRef.current = anim;
    const cleanup = () => {
      if (resizeAnimRef.current !== anim) return;
      resizeAnimRef.current = null;
      delete outer.dataset.resizing;
      lastHeightRef.current = outer.getBoundingClientRect().height;
      setPhase((current) => (current === "opening" ? "open" : current));
    };
    anim.finished.then(cleanup, cleanup);
  }, [contentKey, open]);

  return (
    <div
      ref={outerRef}
      className={cx("cf-collapse", className)}
      data-phase={phase}
      aria-hidden={phase === "closed" || phase === "closing" ? true : undefined}
    >
      <div ref={innerRef} className="cf-collapse__inner">
        {mounted && children}
      </div>
    </div>
  );
}

/**
 * Segmented button group with a GPU-accelerated sliding indicator behind the active button.
 * Places the indicator synchronously on first paint and on container resize without flying in.
 */
export function Segmented({ label, activeKey, measureKey, className, children }: {
  label: string;
  activeKey: string;
  measureKey?: string;
  className?: string;
  children: ReactNode;
}) {
  const groupRef = useRef<HTMLDivElement>(null);
  const thumbRef = useRef<HTMLSpanElement>(null);
  const readyRef = useRef(false);
  const rafRef = useRef(0);

  const place = (instant: boolean) => {
    const group = groupRef.current;
    const thumb = thumbRef.current;
    if (!group || !thumb) return;
    const active = group.querySelector<HTMLElement>('button[aria-pressed="true"]');
    if (!active || active.offsetWidth === 0) {
      thumb.style.opacity = "0";
      delete group.dataset.thumb;
      return;
    }
    if (instant) group.dataset.thumb = "instant";
    thumb.style.width = `${active.offsetWidth}px`;
    thumb.style.height = `${active.offsetHeight}px`;
    thumb.style.transform = `translate3d(${active.offsetLeft}px, ${active.offsetTop}px, 0)`;
    thumb.style.opacity = "1";
    window.cancelAnimationFrame(rafRef.current);
    if (instant) {
      // Enable smooth transitions only after this frame commits the initial/resized rect.
      rafRef.current = window.requestAnimationFrame(() => {
        if (groupRef.current) groupRef.current.dataset.thumb = "ready";
      });
    } else {
      group.dataset.thumb = "ready";
    }
  };

  useLayoutEffect(() => {
    place(!readyRef.current || prefersReducedMotion());
    readyRef.current = true;
  }, [activeKey, measureKey]);

  useEffect(() => {
    const group = groupRef.current;
    if (!group || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => place(true));
    observer.observe(group);
    return () => {
      observer.disconnect();
      window.cancelAnimationFrame(rafRef.current);
    };
  }, []);

  return (
    <div ref={groupRef} className={cx("cf-seg", className)} role="group" aria-label={label}>
      <span ref={thumbRef} className="cf-seg__thumb" aria-hidden />
      {children}
    </div>
  );
}

interface Snapshot {
  top: number;
  scrollY: number;
}

function currentTranslateY(el: HTMLElement): number {
  const transform = getComputedStyle(el).transform;
  if (!transform || transform === "none") return 0;
  try {
    return new DOMMatrix(transform).m42;
  } catch {
    return 0;
  }
}

function collectBoardElements(root: HTMLElement): Map<string, HTMLElement> {
  const map = new Map<string, HTMLElement>();
  for (const el of root.querySelectorAll<HTMLElement>(":scope > .cf-orders > .cf-card[data-order]")) {
    const code = el.dataset.order;
    if (code) map.set(`order:${code}`, el);
  }
  const folds = root.querySelector<HTMLElement>(":scope > .cf-folds");
  if (folds) map.set("folds", folds);
  return map;
}

/**
 * GPU-composited FLIP animation for the board's active order list and the folds section beneath it
 * when filtering by model, searching, or re-sorting orders. Never fires full-page view transitions.
 */
export function useBoardFlip(rootRef: RefObject<HTMLDivElement | null>, mode: "list" | "cal", listKey: string, ready: boolean) {
  const positionsRef = useRef<Map<string, Snapshot>>(new Map());
  const prevModeRef = useRef(mode);
  const prevKeyRef = useRef(listKey);
  const animationsRef = useRef<Map<HTMLElement, Animation>>(new Map());

  const snapshot = () => {
    const root = rootRef.current;
    if (!root || animationsRef.current.size > 0) return;
    const scrollY = window.scrollY;
    const next = new Map<string, Snapshot>();
    for (const [key, el] of collectBoardElements(root)) {
      next.set(key, { top: el.getBoundingClientRect().top, scrollY });
    }
    positionsRef.current = next;
  };

  // Keep layout snapshots fresh after accordions open/close, cards complete, or the window resizes.
  useEffect(() => {
    if (!ready) return;
    const root = rootRef.current;
    if (!root || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(snapshot);
    observer.observe(root);
    return () => observer.disconnect();
  }, [rootRef, ready]);

  useLayoutEffect(() => {
    if (!ready) return;
    const root = rootRef.current;
    const modeChanged = prevModeRef.current !== mode;
    const keyChanged = prevKeyRef.current !== listKey;
    prevModeRef.current = mode;
    prevKeyRef.current = listKey;

    if (!root) return;
    if (modeChanged || mode !== "list") {
      for (const anim of animationsRef.current.values()) anim.cancel();
      animationsRef.current.clear();
      positionsRef.current.clear();
      if (mode === "list") snapshot();
      return;
    }

    const elements = collectBoardElements(root);
    const scrollY = window.scrollY;
    const prev = positionsRef.current;

    if (!keyChanged || prev.size === 0 || prefersReducedMotion()) {
      const next = new Map<string, Snapshot>();
      for (const [key, el] of elements) next.set(key, { top: el.getBoundingClientRect().top, scrollY });
      positionsRef.current = next;
      return;
    }

    const next = new Map<string, Snapshot>();
    const maxShift = Math.max(window.innerHeight, 720);

    for (const [key, el] of elements) {
      const running = animationsRef.current.get(el);
      const offsetY = running ? currentTranslateY(el) : 0;
      if (running) {
        running.cancel();
        animationsRef.current.delete(el);
      }

      const nextTop = el.getBoundingClientRect().top;
      next.set(key, { top: nextTop, scrollY });
      if (!el.animate) continue;

      const old = prev.get(key);
      if (old) {
        const oldVisualTop = old.scrollY === scrollY
          ? old.top + offsetY
          : old.top + old.scrollY - scrollY + offsetY;
        const dy = oldVisualTop - nextTop;
        if (Math.abs(dy) >= 1 && Math.abs(dy) <= maxShift) {
          const anim = el.animate(
            [{ transform: `translate3d(0, ${dy}px, 0)` }, { transform: "translate3d(0, 0, 0)" }],
            { duration: FLIP_MS, easing: CF_EASE },
          );
          animationsRef.current.set(el, anim);
          const clear = () => {
            if (animationsRef.current.get(el) === anim) animationsRef.current.delete(el);
          };
          anim.finished.then(clear, clear);
        }
      } else if (key.startsWith("order:") && !el.parentElement?.classList.contains("cf-view-in")) {
        const anim = el.animate(
          [{ opacity: 0, transform: "translate3d(0, -6px, 0)" }, { opacity: 1, transform: "translate3d(0, 0, 0)" }],
          { duration: 200, easing: CF_EASE },
        );
        animationsRef.current.set(el, anim);
        const clear = () => {
          if (animationsRef.current.get(el) === anim) animationsRef.current.delete(el);
        };
        anim.finished.then(clear, clear);
      }
    }

    positionsRef.current = next;
  }, [rootRef, mode, listKey, ready]);
}

/** An accordion that has just begun to open, or to change its height, has settled by then. */
const SETTLED_MS = COLLAPSE_MS + 80;
/** The person takes the page: it is not moved for them any more. */
const HANDS = ["wheel", "touchstart", "keydown", "pointerdown"] as const;

/** Between what in the window a card is seen whole: its `scroll-margin`, the bars above and below it. */
function windowOf(card: HTMLElement): { top: number; bottom: number } {
  const { scrollMarginTop, scrollMarginBottom } = getComputedStyle(card);
  return { top: parseFloat(scrollMarginTop) || 0, bottom: window.innerHeight - (parseFloat(scrollMarginBottom) || 0) };
}

/** To the top of the window, unless it is well in sight. A card closing above is waited for: it takes this one along. */
function bringToTop(card: HTMLElement): (() => void) | undefined {
  const bring = () => {
    const { top } = card.getBoundingClientRect();
    if (top < windowOf(card).top || top > window.innerHeight - 330) card.scrollIntoView({ block: "start", behavior: scrollBehavior() });
  };
  const { top } = card.getBoundingClientRect();
  const closing = document.querySelectorAll<HTMLElement>('.cf-collapse[data-phase="closing"]');
  if (![...closing].some((element) => element.getBoundingClientRect().bottom <= top + 4)) {
    bring();
    return undefined;
  }
  const timer = window.setTimeout(bring, COLLAPSE_MS + 20);
  return () => window.clearTimeout(timer);
}

/**
 * Moves the page with an accordion, frame by frame: by as much as the card's end goes below the window, and no further
 * than its top may go up to the bar. One movement, and the page's end, which grows meanwhile, does not cut it short.
 * `onHands` — the person moved the page or pressed something, also later, while the card's body is still on its way.
 */
function followCard(card: HTMLElement, onHands: () => void): () => void {
  const free = windowOf(card);
  const until = performance.now() + SETTLED_MS;
  let frame = 0;
  const stop = () => {
    window.cancelAnimationFrame(frame);
    for (const name of HANDS) window.removeEventListener(name, giveUp);
  };
  const giveUp = () => {
    stop();
    onHands();
  };
  const move = () => {
    const { top, bottom } = card.getBoundingClientRect();
    const room = top - free.top;
    // Without room the card is going under the bar itself: another one closes above it.
    const by = room < 0 ? room : Math.max(0, Math.min(room, bottom - free.bottom));
    if (Math.abs(by) >= 1) window.scrollBy({ top: by, behavior: "instant" });
    if (performance.now() < until) frame = window.requestAnimationFrame(move);
  };
  for (const name of HANDS) window.addEventListener(name, giveUp, { passive: true });
  move();
  return stop;
}

/**
 * An opened card is seen whole. One pressed in the window: the page moves only as much as the card needs, and once more
 * for the body that comes after its skeleton (`contentKey`), unless the person has moved it. One opened out of sight (by
 * a link, from the calendar) comes to the top of the window.
 */
export function useOpenCardInWindow(cardRef: RefObject<HTMLElement | null>, open: boolean, contentKey: string) {
  const followsRef = useRef(false);
  useEffect(() => {
    const card = cardRef.current;
    if (!card || !open) return undefined;
    const { top } = card.getBoundingClientRect();
    followsRef.current = top >= windowOf(card).top && top < window.innerHeight;
    return followsRef.current ? undefined : bringToTop(card);
  }, [cardRef, open]);
  useEffect(() => {
    const card = cardRef.current;
    if (!card || !open || !followsRef.current) return undefined;
    return followCard(card, () => { followsRef.current = false; });
  }, [cardRef, open, contentKey]);
}
