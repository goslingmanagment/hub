import { ArrowDown, ArrowRight, ArrowUp, ChevronRight } from "lucide-react";
import { Fragment, useCallback, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent, type ReactNode } from "react";
import { Link, useHref, useNavigate } from "react-router";
import { ruPlural } from "@agency_hub_core/look/plural";
import { cx } from "./cx.js";
import type { LinkIntent } from "./intent.js";
import { RowGlide } from "./rowGlide.js";
import { Skeleton } from "./Skeleton.js";
import { keepWidths, keptWidths } from "./tableWidths.js";
import { Tooltip } from "./Tooltip.js";

export { Mark, type MarkProps } from "./Mark.js";

export type SortDirection = "asc" | "desc";
export interface SortState {
  key: string;
  direction: SortDirection;
}

export interface Column<Row> {
  key: string;
  header: ReactNode;
  /** The cell. */
  cell: (row: Row, index: number) => ReactNode;
  /** Numbers: right edge, tabular figures, the header right too. */
  numeric?: boolean;
  /** Makes the column sortable: the value to compare (null and undefined go last). With `onSortChange` the caller sorts and this only marks the column sortable. */
  sortValue?: (row: Row) => number | string | bigint | null | undefined;
  /** The first press: numbers start from the largest. */
  sortFirst?: SortDirection;
  /** A line in the total row (tfoot). */
  footer?: ReactNode;
  /** Context, not the answer: the secondary colour. */
  muted?: boolean;
  /** One line, cut with «…» (give the column a width). */
  truncate?: boolean;
  /** Never wrap. */
  nowrap?: boolean;
  width?: number | string;
  /**
   * What the column counts, on hover and focus of its header (the app's
   * Tooltip; the header gets a dotted underline): «Половина ответов быстрее».
   */
  hint?: ReactNode;
  /** The same as `hint` (kept for old calls). */
  title?: string;
  /** Whether a long header may take two lines (default: only a text header longer than 12 letters). */
  headerWrap?: boolean;
  /**
   * The column that takes the room left over on a wide screen (a name, a text):
   * the numbers then stand close together instead of spreading over 1920 px.
   * Without any, a table of up to five columns gives it to its first text column.
   */
  grow?: boolean;
  className?: string;
}

export interface TableProps<Row> {
  columns: readonly Column<Row>[];
  rows: readonly Row[];
  rowKey: (row: Row) => string;
  /**
   * The whole row opens this address. The first column's content becomes the
   * row's real link (keyboard, ⌘-click, middle click); a press anywhere else on
   * the row follows it too, unless it lands on a control inside.
   */
  rowHref?: (row: Row) => string | undefined;
  /**
   * The router state the row's link leaves (a plain click and Enter; a new tab
   * has no history): `{ back }` from `useBackState(…)`, so «←» there comes back
   * here with the filters.
   */
  rowState?: (row: Row) => unknown;
  /** What a row with a link listens to besides the click (a read made ahead under the pointer). */
  rowIntent?: (row: Row) => LinkIntent | undefined;
  /** Instead of an address: a row that opens a panel. */
  onRowClick?: (row: Row) => void;
  /**
   * Instead of an address or a panel: a row that opens in place — the app's one
   * disclosure, in a table (a shift opens to its report). What shows under the
   * row while it is open, across all its columns; null — the row has nothing to
   * open. A press on the row opens and closes it; its first cell is the
   * disclosure's button (a chevron before its words, `aria-expanded`, Enter and
   * Space). The caller keeps which rows are open: `openKeys`, `onOpenChange`.
   */
  rowDetail?: (row: Row) => ReactNode;
  openKeys?: ReadonlySet<string>;
  onOpenChange?: (row: Row, open: boolean) => void;
  /** The row that is open now (in a panel next to it): ink ground. */
  selectedKey?: string | null;
  /**
   * A row that matters less (someone switched off, a retired approach):
   * everything in it goes quiet — the name, the money, the numbers, the bars.
   */
  rowQuiet?: (row: Row) => boolean;
  /**
   * A total row among the rows («Вся команда» on top): 600, a quiet ground, a
   * firmer line under it; the table's own sorting leaves it on top.
   */
  rowEmphasis?: (row: Row) => boolean;
  /** A class of one's own for a row (rarely needed: prefer `rowQuiet`, `rowEmphasis`). */
  rowClassName?: (row: Row) => string | undefined;
  /** Uncontrolled sorting from here; null: the rows' own order. */
  defaultSort?: SortState | null;
  /** Observe or control the choice with `sort`, leaving comparison and null handling to the table. */
  onLocalSortChange?: (sort: SortState) => void;
  /** Controlled sorting (the server sorts, or the address keeps it). */
  sort?: SortState | null;
  onSortChange?: (sort: SortState) => void;
  /**
   * The first load: skeleton rows of the same columns, in the widths the table of this `label` had last time
   * (tableWidths.ts): give the skeleton and the rows one label. The first time ever, by the width rule.
   */
  loading?: boolean;
  /** A new load over shown rows: the old rows at 60 %, no skeleton blinking. */
  refreshing?: boolean;
  skeletonRows?: number;
  /**
   * How many lines the real rows have (a Person with a hint under the name is
   * two): the skeleton rows stand as tall, so nothing jumps when the rows come.
   */
  skeletonLines?: 1 | 2;
  /** No rows: one line across the table (an EmptyState). Without it an empty table renders nothing. */
  empty?: ReactNode;
  /** What the table is, for a screen reader. */
  label: string;
  /** 40 px rows instead of 48: long journals only. */
  dense?: boolean;
  /**
   * `middle` (default): every cell in the middle of its row. `first-line`: the
   * cells start at the top, so in rows of two-line cells («$115.95 / 7 продаж»)
   * every main number stands on the same line.
   */
  align?: "middle" | "first-line";
  /** `framed` (default): its own sheet. `bare`: inside a Card. */
  frame?: "framed" | "bare";
  /** The header sticks under the app's header while the page scrolls (default). */
  stickyHeader?: boolean;
  /** Always scroll sideways inside the frame (the header then does not stick). Without it the table does so by itself only when it does not fit. */
  scrollX?: boolean;
  /**
   * When the table is wider than its frame: the first so many columns stay in
   * place while the rest scroll (a name, a page, a total). The right edge then
   * fades and says how many columns are out of sight («ещё 5 →», a button that
   * scrolls).
   */
  stickyColumns?: number;
  /** The words of that button, an arrow follows by itself: `(n) => \`ещё ${n} ${ruPlural(n, "день", "дня", "дней")}\``. */
  moreLabel?: (hidden: number) => string;
  /** At most this wide (a short table on a 1920 screen that should not spread). */
  maxWidth?: number | string;
  /**
   * The width rule (default on): when the table's content is narrower than its
   * place, the sheet takes its content plus some air per column (at least 960 px)
   * and stands left, instead of spreading the columns over a 1920 screen; the
   * air is shared evenly, so no gap between two columns grows into a hole. Close
   * to the full width it takes the full width. A table that is the only child
   * block of a `Section` makes the Section as wide (its title, actions and notes
   * end where the table ends). `false`: always the full width.
   */
  fit?: boolean;
  className?: string;
}

const PLAIN_CONTROL = "a, button, input, select, textarea, label, [role='button'], [role='switch'], [role='menu'], [tabindex]:not([tabindex='-1']), [contenteditable]:not([contenteditable='false'])";

function isPlainClick(event: MouseEvent<HTMLElement>): boolean {
  if (event.defaultPrevented || event.button !== 0 || event.altKey || event.shiftKey) return false;
  if (window.getSelection()?.toString()) return false;
  return !(event.target as Element | null)?.closest?.(PLAIN_CONTROL);
}

function compare(left: unknown, right: unknown): number {
  const leftMissing = left === null || left === undefined;
  const rightMissing = right === null || right === undefined;
  if (leftMissing || rightMissing) return leftMissing === rightMissing ? 0 : leftMissing ? 1 : -1;
  if (typeof left === "string" && typeof right === "string") return left.localeCompare(right, "ru");
  const a = typeof left === "bigint" ? left : Number(left);
  const b = typeof right === "bigint" ? right : Number(right);
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * A header's words with the sort arrow glued to the nearest word (before the
 * first word in a number column, after the last one otherwise), so a header
 * that wraps keeps its arrow in its line; the hint's dotted underline under
 * the words only.
 */
function headerWords(header: ReactNode, icon: ReactNode, numeric: boolean, hinted: boolean): ReactNode {
  const underline = (node: ReactNode) => (hinted ? <span className="ui-hint">{node}</span> : node);
  if (icon === null) return underline(header);
  if (typeof header !== "string" || !header.trim().includes(" ")) {
    return <span className="ui-table__glue">{numeric && icon}{underline(header)}{!numeric && icon}</span>;
  }
  const words = header.trim().split(/\s+/);
  if (numeric) {
    const [first, ...rest] = words;
    return <><span className="ui-table__glue">{icon}{underline(first)}</span>{underline(` ${rest.join(" ")}`)}</>;
  }
  const last = words.pop();
  return <>{underline(`${words.join(" ")} `)}<span className="ui-table__glue">{underline(last)}{icon}</span></>;
}

const defaultMoreLabel = (hidden: number) => `ещё ${hidden} ${ruPlural(hidden, "столбец", "столбца", "столбцов")}`;

/** How wide the right edge fades when columns are out of sight (`.ui-table-frame--more` in the stylesheet). */
const FADE = 56;

/** Below this many pixels per column a table has no spare room to give away. */
const ROOMY_COLUMN = 220;

/** The air one gap between two columns may get beyond the content (px), on top of the cells' 32 px. */
const FIT_AIR = 64;
/** A fitted sheet is never narrower than this: a short table stays a sheet, not a strip. */
const FIT_MIN = 720;
/** Closer than this to the full width: the table takes the full width (no ragged edge of 40 px). */
const FIT_SNAP = 120;

/**
 * Which column widens for each gap between two columns, so that every gap gets
 * the air once: a text column (its words stand left) widens on its right; a
 * number column (right edge) widens on its left. A number followed by text
 * takes none — widening either would open another gap.
 */
function airTakers(numeric: readonly boolean[]): number[] {
  const takers: number[] = [];
  for (let gap = 0; gap + 1 < numeric.length; gap += 1) {
    if (!numeric[gap]) takers.push(gap);
    else if (numeric[gap + 1]) takers.push(gap + 1);
  }
  return takers;
}

interface Fitted {
  /** The sheet's width (px), or null: the full width of its place. */
  width: number | null;
  /** Each column's width (px): its content plus an even share of the air. */
  cols: readonly number[];
  /** Last time's widths under a skeleton: the columns take exactly these, whatever its grey bars would ask for. */
  kept?: boolean;
}

/** The boxes the widths stand in: nothing of them changed, nothing to count again. */
interface Boxes {
  /** The place, the sheet inside it, the table. */
  place: number;
  room: number;
  width: number;
  height: number;
}

function boxesOf(place: HTMLElement, scroller: HTMLElement, table: HTMLElement): Boxes {
  return { place: place.clientWidth, room: scroller.clientWidth, width: table.offsetWidth, height: table.offsetHeight };
}

const sameBoxes = (left: Boxes | null, right: Boxes) => left !== null
  && left.place === right.place && left.room === right.room && left.width === right.width && left.height === right.height;

function sameFit(left: Fitted | null, right: Fitted | null): boolean {
  if (left === null || right === null) return left === right;
  if ((left.width === null) !== (right.width === null)) return false;
  if (left.width !== null && right.width !== null && Math.abs(left.width - right.width) > 1) return false;
  return left.cols.length === right.cols.length && left.cols.every((value, index) => Math.abs(value - right.cols[index]!) <= 1);
}

/** The content width of an element (its width without padding). */
function contentWidth(element: HTMLElement): number {
  const style = getComputedStyle(element);
  return element.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
}

/**
 * Sections whose head a fitted table narrows (the widest of its tables that are
 * direct children): `--ui-section-fit` and the class `ui-section--fit`, so the
 * title's actions end where the table ends. Only the head: a chart or another
 * table in the same Section keeps the Section's full width.
 */
const sectionFits = new WeakMap<HTMLElement, Map<symbol, number>>();

function setSectionFit(section: HTMLElement, owner: symbol, width: number | null) {
  const fits = sectionFits.get(section) ?? new Map<symbol, number>();
  if (width === null) fits.delete(owner);
  else fits.set(owner, width);
  sectionFits.set(section, fits);
  if (fits.size === 0) {
    section.classList.remove("ui-section--fit");
    section.style.removeProperty("--ui-section-fit");
    return;
  }
  section.classList.add("ui-section--fit");
  section.style.setProperty("--ui-section-fit", `${Math.max(...fits.values())}px`);
}

/**
 * The column that takes the spare width: the one marked `grow`; else, in a
 * roomy frame, a table of up to five columns without widths gives it to its
 * first text column.
 */
function growKeyOf<Row>(columns: readonly Column<Row>[], roomy: boolean): string | null {
  const marked = columns.find((column) => column.grow);
  if (marked) return marked.key;
  if (!roomy || columns.length > 5 || columns.some((column) => column.width !== undefined)) return null;
  return columns.find((column) => !column.numeric)?.key ?? null;
}

/** The class of a column that stays while the rest scroll sideways: the first `sticky` of them. */
const stickyClass = (index: number, sticky: number) => index < sticky && cx("ui-table__sticky", index === sticky - 1 && "ui-table__sticky--last");

function cellClass<Row>(column: Column<Row>, index: number, sticky: number) {
  return cx(
    column.numeric && "ui-table__num",
    column.muted && "ui-table__muted",
    column.truncate && "ui-table__truncate",
    column.nowrap && "ui-table__nowrap",
    stickyClass(index, sticky),
    column.className,
  );
}

/**
 * The one table. Comfortable rows (48 px, 15 px text), numbers on the right in
 * tabular figures, a header that sticks under the screen's header, sorting by
 * any column that has `sortValue`, the whole row as a link. Loading shows the
 * same columns as skeletons; an empty table shows one honest line.
 */
export function Table<Row>({
  columns,
  rows,
  rowKey,
  rowHref,
  rowState,
  rowIntent,
  onRowClick,
  rowDetail,
  openKeys,
  onOpenChange,
  selectedKey,
  rowQuiet,
  rowEmphasis,
  rowClassName,
  defaultSort = null,
  onLocalSortChange,
  sort: controlledSort,
  onSortChange,
  loading = false,
  refreshing = false,
  skeletonRows = 6,
  skeletonLines = 1,
  empty,
  label,
  dense = false,
  align = "middle",
  frame = "framed",
  stickyHeader = true,
  scrollX = false,
  stickyColumns = 0,
  moreLabel = defaultMoreLabel,
  maxWidth,
  fit = true,
  className,
}: TableProps<Row>) {
  // undefined: nobody pressed a header yet, so `defaultSort` rules — even when it arrives after a skeleton drew
  // the same table without one (React keeps that instance; a state seeded once would stay null).
  const [ownSort, setOwnSort] = useState<SortState | null | undefined>(undefined);
  const frameRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const tableRef = useRef<HTMLTableElement>(null);
  const [fitted, setFitted] = useState<Fitted | null>(null);
  const [owner] = useState(() => Symbol("table"));
  const detailId = useId();
  const sticky = Math.max(0, Math.min(stickyColumns, columns.length - 1));
  // Wider than its place (many columns, a narrow window): scroll sideways inside
  // the frame instead of cutting the last columns. Only then does the header stop sticking.
  const [overflowing, setOverflowing] = useState(false);
  // Where the sticky columns stand (px from the table's left edge), how many columns are out of sight on the right, whether it has scrolled.
  const [stickyLeft, setStickyLeft] = useState<readonly number[]>([]);
  const [hidden, setHidden] = useState(0);
  const [scrolled, setScrolled] = useState(false);
  // A frame with room to spare (a short table on a wide screen).
  const [roomy, setRoomy] = useState(false);

  const measure = useCallback(() => {
    const scroller = scrollRef.current;
    const table = tableRef.current;
    if (!scroller || !table) return;
    const over = table.scrollWidth > scroller.clientWidth + 1;
    setOverflowing(over);
    setRoomy(scroller.clientWidth >= columns.length * ROOMY_COLUMN);
    const heads = [...table.querySelectorAll<HTMLTableCellElement>(":scope > thead > tr > th")];
    if (sticky > 0 && heads.length > 0) {
      // Each fixed column stands right after the ones before it (no spacing between cells).
      const lefts: number[] = [];
      let left = 0;
      for (const head of heads.slice(0, sticky)) {
        lefts.push(left);
        left += head.offsetWidth;
      }
      setStickyLeft((current) => (current.length === lefts.length && current.every((value, index) => value === lefts[index]) ? current : lefts));
    }
    if (!over) {
      setHidden(0);
      setScrolled(false);
      return;
    }
    // The faded edge (56 px, the stylesheet's mask) is out of sight too; at the very end nothing is.
    const atEnd = scroller.scrollLeft + scroller.clientWidth >= scroller.scrollWidth - 1;
    const edge = scroller.getBoundingClientRect().right - FADE;
    setHidden(atEnd ? 0 : heads.slice(sticky).filter((head) => {
      const box = head.getBoundingClientRect();
      return box.left + box.width / 2 > edge;
    }).length);
    setScrolled(scroller.scrollLeft > 0);
  }, [columns.length, sticky]);

  // The width rule (`fit`): the content's own width, measured with our column widths off and the sheet as wide as
  // its content (restored at once, before anything paints), then air shared evenly up to the place's width.
  const canFit = fit && frame !== "bare" && !scrollX && typeof maxWidth !== "string" && !(rows.length === 0 && !loading);
  const keys = columns.map((column) => column.key).join("|");
  // Read through a ref: callers build `columns` anew on each render, the observer must not be rebuilt for it.
  const fitInputs = useRef({ canFit, columns, maxWidth, rows, keys, label, loading });
  fitInputs.current = { canFit, columns, maxWidth, rows, keys, label, loading };
  // The widths chosen last, and what they were counted from: a measure is two layouts of every row, never made twice for the same.
  const chosen = useRef<Fitted | null>(null);
  const counted = useRef<{ text: string | null; keys: string; boxes: Boxes | null }>({ text: null, keys: "", boxes: null });

  /** The chosen widths are on the page: the boxes they stand in are no news to the observer. */
  const settle = useCallback(() => {
    const scroller = scrollRef.current;
    const table = tableRef.current;
    const place = frameRef.current?.parentElement;
    if (!scroller || !table || !place) return;
    measure();
    counted.current.boxes = boxesOf(place, scroller, table);
    const { rows, columns, label, loading } = fitInputs.current;
    if (loading || rows.length === 0 || table.scrollWidth > scroller.clientWidth + 1) return;
    keepWidths(label, () => {
      const heads = [...table.querySelectorAll<HTMLTableCellElement>(":scope > thead > tr > th")];
      return {
        place: contentWidth(place),
        sheet: chosen.current?.width ?? null,
        cols: columns.map((column, index) => [column.key, Math.round(heads[index]?.getBoundingClientRect().width ?? 0)] as const),
      };
    });
  }, [measure]);

  const fitNow = useCallback(() => {
    const { canFit, columns, maxWidth, keys, label, loading } = fitInputs.current;
    const sheet = frameRef.current;
    const table = tableRef.current;
    const parent = sheet?.parentElement;
    if (!sheet || !table || !parent) return;
    counted.current.text = table.textContent;
    counted.current.keys = keys;
    const section = parent.classList.contains("ui-section") ? parent : null;
    const border = sheet.offsetWidth - sheet.clientWidth;
    // The sheet's own width counts its hairlines when the app sizes boxes by their border (Tailwind's base does).
    const borderBox = getComputedStyle(sheet).boxSizing === "border-box";
    const kept = loading ? keptWidths(label, columns.map((column) => column.key), contentWidth(parent)) : null;
    let next: Fitted | null = kept === null ? null : { ...kept, kept: true };
    const heads = [...table.querySelectorAll<HTMLTableCellElement>(":scope > thead > tr > th")];
    if (next === null && canFit && heads.length === columns.length) {
      const cols = [...table.querySelectorAll<HTMLTableColElement>(":scope > colgroup > col")];
      const saved = { cols: cols.map((col) => col.style.width), width: sheet.style.width, maxWidth: sheet.style.maxWidth };
      // The table's room: the place less the sheet's hairlines.
      const available = Math.min(contentWidth(parent), typeof maxWidth === "number" ? maxWidth : Infinity) - border;
      // The content's own widths: a column's set width is for a table that does not fit, not a reason to spread.
      cols.forEach((col) => {
        col.style.width = "";
      });
      sheet.style.width = "max-content";
      sheet.style.maxWidth = "none";
      // Whole pixels up: a column cut by half a pixel would wrap its header.
      const naturalCols = heads.map((head) => Math.ceil(head.getBoundingClientRect().width));
      const natural = naturalCols.reduce((sum, width) => sum + width, 0);
      cols.forEach((col, index) => {
        col.style.width = saved.cols[index] ?? "";
      });
      sheet.style.width = saved.width;
      sheet.style.maxWidth = saved.maxWidth;
      if (Number.isFinite(available) && available - natural > 1) {
        const numeric = columns.map((column) => column.numeric === true);
        const found = airTakers(numeric);
        const takers = found.length > 0 ? found : columns.map((_, index) => index);
        let target = Math.min(available, Math.max(natural + FIT_AIR * takers.length, FIT_MIN));
        if (available - target < FIT_SNAP) target = available;
        const spare = Math.max(0, target - natural);
        const air = Math.min(FIT_AIR, spare / takers.length);
        // What the gaps cannot take (the sheet's least width, the last few px to the full width) goes after the
        // last column when its words stand left — room at the row's end is no hole; else it is shared.
        const rest = spare - air * takers.length;
        const last = columns.length - 1;
        // Not into an icon column («›»): that would only push the arrow away from its row.
        const tail = numeric[last] || (naturalCols[last] ?? 0) < 72 ? 0 : rest;
        const shared = (rest - tail) / takers.length;
        next = {
          width: target >= available ? null : Math.ceil(target) + (borderBox ? border : 0),
          cols: naturalCols.map((width, index) => width + Math.floor((takers.includes(index) ? air + shared : 0) + (index === last ? tail : 0))),
        };
      }
    }
    if (section) setSectionFit(section, owner, next === null || next.width === null ? null : next.width + (borderBox ? 0 : border));
    if (sameFit(chosen.current, next)) {
      settle();
      return;
    }
    chosen.current = next;
    setFitted(next);
  }, [owner, settle]);

  const soon = useRef(0);
  const fitSoon = useCallback(() => {
    cancelAnimationFrame(soon.current);
    soon.current = requestAnimationFrame(fitNow);
  }, [fitNow]);

  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    const table = tableRef.current;
    const section = frameRef.current?.parentElement?.classList.contains("ui-section") ? frameRef.current.parentElement : null;
    if (!scroller || !table || typeof ResizeObserver === "undefined") return;
    fitNow();
    // A fitted sheet is narrower than its place: watch the place to see the window grow.
    const place = frameRef.current?.parentElement;
    // The rule again on the next frame, not inside the observer: its own change of width would loop the observer.
    const observer = new ResizeObserver(() => {
      if (place && sameBoxes(counted.current.boxes, boxesOf(place, scroller, table))) return;
      measure();
      fitSoon();
    });
    observer.observe(scroller);
    observer.observe(table);
    if (place) observer.observe(place);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(soon.current);
      if (section) setSectionFit(section, owner, null);
    };
  }, [measure, fitNow, fitSoon, owner, canFit, rows.length === 0, loading, columns.length]);

  // Drawn: the widths chosen, or the frame that begins to scroll.
  useLayoutEffect(() => {
    if (chosen.current === fitted) settle();
  }, [fitted, overflowing, settle]);

  // New rows of the same count (a refresh, another page) may need other widths; the same words read again do not.
  useLayoutEffect(() => {
    if (counted.current.keys !== keys || counted.current.text !== (tableRef.current?.textContent ?? null)) fitSoon();
  }, [rows, keys, fitSoon]);

  const sort = controlledSort !== undefined ? controlledSort : ownSort !== undefined ? ownSort : defaultSort;
  const navigate = useNavigate();
  const base = useHref("/").replace(/\/$/, "");
  const growKey = useMemo(() => growKeyOf(columns, roomy), [columns, roomy]);

  const sorted = useMemo(() => {
    if (!sort || onSortChange) return rows;
    const column = columns.find((item) => item.key === sort.key);
    if (!column?.sortValue) return rows;
    const factor = sort.direction === "asc" ? 1 : -1;
    const sortValue = column.sortValue;
    // A total row («Вся команда») keeps its place on top: it is not one of the people being compared.
    const pinned = rowEmphasis ? rows.filter((row) => rowEmphasis(row)) : [];
    const rest = pinned.length > 0 ? rows.filter((row) => !rowEmphasis?.(row)) : [...rows];
    return [...pinned, ...rest.sort((left, right) => {
      const a = sortValue(left);
      const b = sortValue(right);
      // Missing values stay last in both directions.
      if (a === null || a === undefined || b === null || b === undefined) return compare(a, b);
      return compare(a, b) * factor;
    })];
  }, [columns, onSortChange, rowEmphasis, rows, sort]);

  function pressSort(column: Column<Row>) {
    const first = column.sortFirst ?? (column.numeric ? "desc" : "asc");
    const next: SortState = sort?.key === column.key
      ? { key: column.key, direction: sort.direction === "asc" ? "desc" : "asc" }
      : { key: column.key, direction: first };
    if (onSortChange) onSortChange(next);
    else onLocalSortChange?.(next);
    if (controlledSort === undefined) setOwnSort(next);
  }

  function scrollOn() {
    const scroller = scrollRef.current;
    if (!scroller) return;
    const fixed = [...(tableRef.current?.querySelectorAll<HTMLTableCellElement>(":scope > thead > tr > th") ?? [])]
      .slice(0, sticky)
      .reduce((sum, head) => sum + head.offsetWidth, 0);
    scroller.scrollBy({ left: Math.max(120, scroller.clientWidth - fixed - 48), behavior: "smooth" });
  }

  const showEmpty = !loading && rows.length === 0;
  const stickyStyle = useCallback((index: number): CSSProperties | undefined => (index < sticky ? { left: stickyLeft[index] ?? 0 } : undefined), [sticky, stickyLeft]);
  // The rows by themselves: the widths, the room and the sideways scroll, all measured after the rows are drawn, change the
  // frame and the columns' widths and draw no row again.
  const body = useMemo(() => (
    <tbody>
      {loading
        ? Array.from({ length: skeletonRows }, (_, index) => (
          <tr key={`skeleton-${index}`} aria-hidden>
            {columns.map((column, columnIndex) => (
              <td key={column.key} className={cellClass(column, columnIndex, sticky)} style={stickyStyle(columnIndex)}>
                {/* As tall as the rows to come: a line is 24 px; a Person with a hint is two lines (44 px). */}
                <span className="ui-table__skeleton" style={{ height: skeletonLines === 2 ? 44 : 24, justifyContent: column.numeric ? "flex-end" : "flex-start" }}>
                  {skeletonLines === 2 && columnIndex === 0 ? (
                    <>
                      <Skeleton width={28} height={28} radius="50%" />
                      <span className="ui-table__skeleton-lines">
                        <Skeleton width={96 + ((index * 37) % 60)} />
                        <Skeleton width={64 + ((index * 23) % 40)} height={12} />
                      </span>
                    </>
                  ) : (
                    <Skeleton width={column.numeric ? 64 : columnIndex === 0 ? 120 + ((index * 37) % 60) : 88 + ((index * 23 + columnIndex * 11) % 56)} />
                  )}
                </span>
              </td>
            ))}
          </tr>
        ))
        : showEmpty
          ? (
            <tr className="ui-table__empty">
              <td colSpan={columns.length}>{empty}</td>
            </tr>
          )
          : sorted.map((row, rowIndex) => {
            const key = rowKey(row);
            const href = rowHref?.(row);
            const detail = rowDetail?.(row);
            const opens = rowDetail !== undefined && detail !== null && detail !== undefined && detail !== false;
            const open = opens && (openKeys?.has(key) ?? false);
            const toggle = () => onOpenChange?.(row, !open);
            const clickable = href !== undefined || onRowClick !== undefined || opens;
            const detailKey = `${detailId}-${rowIndex}`;
            return (
              <Fragment key={key}>
                <tr
                  {...(href !== undefined ? rowIntent?.(row) : undefined)}
                  className={cx(
                    clickable && "ui-table__row--link",
                    open && "ui-table__row--open",
                    selectedKey === key && "ui-table__row--selected",
                    rowQuiet?.(row) && "ui-table__row--quiet",
                    rowEmphasis?.(row) && "ui-table__row--emphasis",
                    rowClassName?.(row),
                  ) || undefined}
                  aria-selected={selectedKey === undefined ? undefined : selectedKey === key}
                  onClick={clickable ? (event) => {
                    if (href !== undefined && (event.metaKey || event.ctrlKey) && !(event.target as Element).closest("a")) {
                      window.open(`${base}${href}`, "_blank", "noopener");
                      return;
                    }
                    if (!isPlainClick(event) || event.metaKey || event.ctrlKey) return;
                    if (href !== undefined) navigate(href, rowState ? { state: rowState(row) } : undefined);
                    else if (opens) toggle();
                    else onRowClick?.(row);
                  } : undefined}
                  onAuxClick={href !== undefined ? (event) => {
                    if (event.button === 1 && !(event.target as Element).closest("a")) window.open(`${base}${href}`, "_blank", "noopener");
                  } : undefined}
                >
                  {columns.map((column, columnIndex) => {
                    const content = column.cell(row, rowIndex);
                    return (
                      <td key={column.key} className={cellClass(column, columnIndex, sticky)} style={stickyStyle(columnIndex)}>
                        {columnIndex === 0 && href !== undefined ? (
                          <Link to={href} state={rowState?.(row)} className="ui-table__rowlink">{content}</Link>
                        ) : columnIndex === 0 && opens ? (
                          <button
                            type="button"
                            className="ui-table__rowlink ui-table__rowbutton ui-table__toggle"
                            aria-expanded={open}
                            aria-controls={open ? detailKey : undefined}
                            onClick={toggle}
                          >
                            <ChevronRight size={16} strokeWidth={2} aria-hidden className="ui-table__chevron" />
                            <span className="ui-table__toggle-words">{content}</span>
                          </button>
                        ) : columnIndex === 0 && rowDetail !== undefined ? (
                          // Nothing to open: the words stand where the others' words stand, after the chevron's place.
                          <span className="ui-table__toggle"><span aria-hidden className="ui-table__chevron-place" /><span className="ui-table__toggle-words">{content}</span></span>
                        ) : columnIndex === 0 && onRowClick !== undefined ? (
                          <button type="button" className="ui-table__rowlink ui-table__rowbutton" onClick={() => onRowClick(row)}>
                            {content}
                          </button>
                        ) : content}
                      </td>
                    );
                  })}
                </tr>
                {open && (
                  <tr id={detailKey} className="ui-table__detail">
                    <td colSpan={columns.length}>{detail}</td>
                  </tr>
                )}
              </Fragment>
            );
          })}
    </tbody>
  ), [
    base, columns, detailId, empty, loading, navigate, onOpenChange, onRowClick, openKeys, rowClassName, rowDetail, rowEmphasis, rowHref,
    rowIntent, rowKey, rowQuiet, rowState, selectedKey, showEmpty, skeletonLines, skeletonRows, sorted, sticky, stickyStyle,
  ]);
  if (showEmpty && empty === undefined) return null;
  const hasFooter = !loading && rows.length > 0 && columns.some((column) => column.footer !== undefined);
  const scrolling = scrollX || overflowing;

  // Without the width rule (or with no room to share) the spare width goes to one column, the others hug their content.
  const shrinks = (column: Column<Row>) => fitted === null && growKey !== null && column.key !== growKey && column.width === undefined && (column.numeric || column.nowrap);

  return (
    <div
      ref={frameRef}
      className={cx("ui-table-frame", frame === "bare" && "ui-table-frame--bare", scrolling && "ui-table-frame--scroll", hidden > 0 && "ui-table-frame--more", className)}
      style={maxWidth !== undefined || fitted?.width != null ? { ...(maxWidth !== undefined ? { maxWidth } : {}), ...(fitted?.width != null ? { width: fitted.width } : {}) } : undefined}
    >
      <RowGlide of={tableRef} rows="tbody > tr" order={loading ? "" : sorted.map(rowKey).join()} />
      <div ref={scrollRef} className="ui-table-scroll" onScroll={scrolling ? measure : undefined}>
        <table
          ref={tableRef}
          aria-label={label}
          aria-busy={loading || refreshing || undefined}
          style={loading && fitted?.kept ? { tableLayout: "fixed" } : undefined}
          className={cx(
            "ui-table",
            dense && "ui-table--dense",
            align === "first-line" && "ui-table--top",
            (!stickyHeader || scrolling) && "ui-table--static-head",
            refreshing && "ui-table--refreshing",
            scrolled && "ui-table--scrolled",
          )}
        >
          <colgroup>
            {columns.map((column, index) => (
              <col
                key={column.key}
                style={fitted ? { width: fitted.cols[index] } : column.width !== undefined ? { width: column.width } : shrinks(column) ? { width: "1%" } : undefined}
              />
            ))}
          </colgroup>
          <thead>
            <tr>
              {columns.map((column, index) => {
                const active = sort?.key === column.key;
                const ariaSort = active ? (sort.direction === "asc" ? "ascending" : "descending") : undefined;
                const SortIcon = active && sort.direction === "asc" ? ArrowUp : ArrowDown;
                const hint = column.hint ?? column.title;
                const hinted = hint !== undefined && hint !== null && hint !== "";
                const wraps = column.headerWrap ?? (!shrinks(column) && typeof column.header === "string" && column.header.length > 12);
                const icon = column.sortValue ? <SortIcon size={14} strokeWidth={2} aria-hidden className="ui-table__sort-icon" /> : null;
                const words = headerWords(column.header, icon, !!column.numeric, hinted);
                const content = column.sortValue ? (
                  <button type="button" className="ui-table__sort" onClick={() => pressSort(column)}>{words}</button>
                ) : hinted ? <span tabIndex={0} className="ui-table__head-hint">{words}</span> : column.header;
                return (
                  <th
                    key={column.key}
                    scope="col"
                    aria-sort={ariaSort}
                    style={stickyStyle(index)}
                    className={cx(column.numeric && "ui-table__num", !wraps && "ui-table__th--nowrap", stickyClass(index, sticky)) || undefined}
                  >
                    {hinted ? <Tooltip content={hint} align={column.numeric ? "end" : "start"}>{content}</Tooltip> : content}
                  </th>
                );
              })}
            </tr>
          </thead>
          {body}
          {hasFooter && (
            <tfoot>
              <tr>
                {columns.map((column, index) => <td key={column.key} className={cellClass(column, index, sticky)} style={stickyStyle(index)}>{column.footer}</td>)}
              </tr>
            </tfoot>
          )}
        </table>
      </div>
      {hidden > 0 && (
        <button type="button" className="ui-table__more" onClick={scrollOn}>
          {moreLabel(hidden)}
          <ArrowRight size={14} strokeWidth={2} aria-hidden />
        </button>
      )}
    </div>
  );
}
