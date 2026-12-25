import { useLayoutEffect, useRef, type RefObject } from "react";

/**
 * How tall each card of a feed was drawn. A card out of sight is not laid out (`content-visibility`, shift-card.css): the
 * feed counts it by the height it is told, and a feed counted by guesses would put «←» a card off. A card drawn before
 * stands as tall as it was then.
 */

const heights = new Map<string, number>();

/** One observer for every card: its first answer names all of them, the next ones only what was drawn or changed. */
let sizes: ResizeObserver | null = null;
function observer(): ResizeObserver | null {
  if (typeof ResizeObserver === "undefined") return null;
  sizes ??= new ResizeObserver((entries) => {
    for (const { target, contentBoxSize } of entries) {
      const key = (target as HTMLElement).dataset.key;
      // The content's height: `contain-intrinsic-height` is told that, without the card's padding and lines.
      const height = contentBoxSize[0]?.blockSize ?? 0;
      if (key !== undefined && height > 0) heights.set(key, height);
    }
  });
  return sizes;
}

/** The card of `key` in its feed: its ref, told its last height before it is drawn. */
export function useCardHeight(key: string): RefObject<HTMLLIElement | null> {
  const ref = useRef<HTMLLIElement>(null);
  useLayoutEffect(() => {
    const card = ref.current;
    const watch = observer();
    if (card === null || watch === null) return undefined;
    const last = heights.get(key);
    if (last !== undefined) card.style.containIntrinsicHeight = `auto ${last}px`;
    watch.observe(card);
    return () => watch.unobserve(card);
  }, [key]);
  return ref;
}
