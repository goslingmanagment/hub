/**
 * How much of a long list is in the page (Desk's chats and messages, one conversation of the transcript). Pure: a short
 * list is drawn whole, as before.
 */

/** Up to this many rows (about 800 DOM nodes) the list is drawn whole. */
export const ROWS_WHOLE = 60;
/** Rows drawn beyond the visible ones on each side. */
const OVERSCAN = 12;

export interface RowSpan {
  /** [from, to) of the list's rows. */
  from: number;
  to: number;
}

/**
 * The rows to draw of a list whose rows are of one height: the visible ones with a margin, and the selected one
 * wherever it is — it holds the focus, and the arrows, Home and End go from it. In order, never overlapping.
 */
export function rowSpans({ count, selected, top, height, row }: {
  count: number;
  selected: number;
  /** The list's scroll position and visible height, px. */
  top: number;
  height: number;
  /** One row's height, px; 0 — not measured yet. */
  row: number;
}): RowSpan[] {
  if (count <= ROWS_WHOLE) return [{ from: 0, to: count }];
  const size = row > 0 ? row : 60;
  const first = Math.min(Math.max(0, Math.floor(top / size)), count - 1);
  const from = Math.max(0, first - OVERSCAN);
  const to = Math.min(count, first + Math.ceil(height / size) + 1 + OVERSCAN);
  const spans = [{ from, to }];
  if (selected >= 0 && selected < from - 1) spans.unshift({ from: selected, to: selected + 1 });
  else if (selected === from - 1) spans[0] = { from: selected, to };
  else if (selected > to && selected < count) spans.push({ from: selected, to: selected + 1 });
  else if (selected === to && selected < count) spans[0] = { from, to: selected + 1 };
  return spans;
}

/** Messages of a long conversation drawn around the chosen one, and added at an edge the reader comes to. */
const AROUND = 30;
const MORE = 40;

export interface MessageSpan extends RowSpan {
  /** What the span is of: the conversation and its part on screen. Another key begins anew. */
  key: string;
  /** Where the conversation ended when this was drawn: a shift going on adds messages there. */
  end: number;
}

/**
 * Bubbles are of any height, so nothing is guessed: the conversation is drawn from the chosen message outwards. The
 * span before stays (the same object) while it is of the same part and holds the message; drawn to the end, it takes in
 * the messages that came after.
 */
export function messageSpan(before: MessageSpan | null, { key, from, to, at }: { key: string; from: number; to: number; at: number }): MessageSpan {
  if (before !== null && before.key === key && before.from >= from && before.to <= to) {
    const kept = before.end === to ? before : { ...before, to: before.to === before.end ? to : before.to, end: to };
    if (kept.to - kept.from === to - from || (at >= kept.from && at < kept.to)) return kept;
  }
  if (to - from <= ROWS_WHOLE) return { key, from, to, end: to };
  const middle = Math.min(Math.max(at, from), to - 1);
  return { key, from: Math.max(from, middle - AROUND), to: Math.min(to, middle + AROUND + 1), end: to };
}

/** The span drawn as far as one more message. */
export function spanWith(span: MessageSpan, at: number, { from, to }: RowSpan): MessageSpan {
  return { ...span, from: Math.max(from, Math.min(span.from, at - AROUND)), to: Math.min(to, Math.max(span.to, at + AROUND + 1)) };
}

export function moreMessages(span: MessageSpan, side: "above" | "below", { from, to }: RowSpan): MessageSpan {
  return side === "above" ? { ...span, from: Math.max(from, span.from - MORE) } : { ...span, to: Math.min(to, span.to + MORE) };
}
