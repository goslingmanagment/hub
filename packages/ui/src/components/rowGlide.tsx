import { Component, type RefObject } from "react";

/**
 * A row done with leaves and the ones under it close up; a row that comes makes room for itself. A list sorted anew does
 * not fly (its rows would pass through each other): the rows that changed places come up softly in the new ones. Drawn
 * anywhere beside the list; `order` is the keys of the rows as they stand. While it stays the same
 * nothing is measured. When it changes, the rows in sight are read once before the change and once after (React keeps an
 * element per key), and what moved comes from its old place by `transform` alone. Nothing waits for it: the rows are
 * already where they are, a press lands on them.
 */

const MOVE: KeyframeAnimationOptions = { duration: 220, easing: "cubic-bezier(.2, .8, .2, 1)", id: "ui-row" };
const APPEAR: KeyframeAnimationOptions = { duration: 160, easing: "ease-out" };
const SORTED = [{ opacity: 0.15 }, { opacity: 1 }];
/** More rows in sight than this is not a list a person follows. */
const MOST = 80;

interface Props {
  of: RefObject<HTMLElement | null>;
  order: string;
  /** The rows, inside `of`. */
  rows?: string;
}

const inSight = (box: DOMRect) => box.bottom > 0 && box.top < window.innerHeight;
const inSightAt = (top: number | undefined) => top !== undefined && top > 0 && top < window.innerHeight;
const calm = () => typeof window.matchMedia !== "function" || window.matchMedia("(prefers-reduced-motion: reduce)").matches;

export class RowGlide extends Component<Props> {
  private rowsNow(): HTMLElement[] {
    return [...(this.props.of.current?.querySelectorAll<HTMLElement>(this.props.rows ?? ":scope > *") ?? [])];
  }

  override getSnapshotBeforeUpdate(before: Readonly<Props>): Map<HTMLElement, number> | null {
    if (before.order === this.props.order || calm()) return null;
    const rows = this.rowsNow();
    // A row still on its way is read where it is seen: the next move starts from there.
    return rows.length === 0 ? null : new Map(rows.map((row) => [row, row.getBoundingClientRect().top]));
  }

  override componentDidUpdate(_before: Readonly<Props>, _state: unknown, was: Map<HTMLElement, number> | null) {
    if (was === null || typeof Element.prototype.animate !== "function") return;
    const rows = this.rowsNow();
    // Another list altogether (a filter, another page): no row to follow, nothing moves.
    if (!rows.some((row) => was.has(row))) return;
    const seen = rows.filter((row) => inSight(row.getBoundingClientRect()) || inSightAt(was.get(row)));
    if (seen.length > MOST) return;
    const before = rows.flatMap((row) => was.get(row) ?? []);
    const sorted = before.some((top, index) => index > 0 && top < before[index - 1]!);
    for (const row of seen) {
      const from = was.get(row);
      if (from === undefined) {
        row.animate([{ opacity: 0 }, { opacity: 1 }], APPEAR);
        continue;
      }
      for (const running of row.getAnimations()) if (running.id === MOVE.id) running.cancel();
      const way = Math.max(-window.innerHeight, Math.min(window.innerHeight, from - row.getBoundingClientRect().top));
      if (Math.abs(way) < 1) continue;
      if (sorted) row.animate(SORTED, APPEAR);
      else row.animate([{ transform: `translateY(${way}px)` }, { transform: "none" }], MOVE);
    }
  }

  override render() {
    return null;
  }
}
