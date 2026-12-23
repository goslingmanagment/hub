/**
 * The widths a table had last time (Table.tsx): its skeleton stands in them, so the sheet's edge and the columns are where
 * the rows will put them. Kept by the table's label, for a place of the same width alone; in the browser's own store only
 * for a table that is waited for (one that has shown a skeleton).
 */

export interface TableWidths {
  /** The room the table was given (px): another window's width is another table. */
  place: number;
  /** The sheet's width (px), or null: the full width of its place. */
  sheet: number | null;
  /** The columns in their order, by key: how wide each came out. */
  cols: readonly (readonly [key: string, width: number])[];
}

const STORE = "ui:table-widths";
const MOST = 60;

/**
 * The widths for a skeleton of these columns, or null when the table had others. A column the skeleton leaves out (the
 * quiet «›» at the row's end) gives its room to the one before it: the left edges stay.
 */
export function widthsFor(kept: TableWidths | undefined, keys: readonly string[], place: number): { width: number | null; cols: number[] } | null {
  if (kept === undefined || Math.abs(kept.place - place) > 1) return null;
  const cols: number[] = [];
  for (const [key, width] of kept.cols) {
    if (keys[cols.length] === key) cols.push(width);
    else if (cols.length > 0) cols[cols.length - 1]! += width;
    else return null;
  }
  return cols.length === keys.length ? { width: kept.sheet, cols } : null;
}

let memory: Map<string, TableWidths> | null = null;
const waitedFor = new Set<string>();

function widths(): Map<string, TableWidths> {
  if (memory !== null) return memory;
  try {
    const read = JSON.parse(localStorage.getItem(STORE) ?? "[]") as [string, TableWidths][];
    memory = new Map(read.filter(([, kept]) => Array.isArray(kept.cols)));
  } catch {
    memory = new Map();
  }
  return memory;
}

/** A skeleton of this table is drawn: the widths it had here, when they fit it. */
export function keptWidths(label: string, keys: readonly string[], place: number) {
  waitedFor.add(label);
  return widthsFor(widths().get(label), keys, place);
}

let saving: ReturnType<typeof setTimeout> | undefined;

/** The rows of this table stand so. `read` measures them, only for a table that is waited for. */
export function keepWidths(label: string, read: () => TableWidths) {
  if (!waitedFor.has(label)) return;
  const next = read();
  const all = widths();
  // The last one written is the last to be forgotten.
  all.delete(label);
  all.set(label, next);
  for (const oldest of all.keys()) {
    if (all.size <= MOST) break;
    all.delete(oldest);
  }
  saving ??= setTimeout(() => {
    saving = undefined;
    try {
      localStorage.setItem(STORE, JSON.stringify([...all]));
    } catch {
      // This visit alone remembers.
    }
  }, 1000);
}
