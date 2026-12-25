import { useMemo, useState, type ReactNode } from "react";
import { cx } from "@agency_hub_core/ui";
import { ruPlural } from "@agency_hub_core/look/plural";
import { changedStretch, diffRows, type DiffRow } from "@/lib/textDiff";

type Side = "before" | "after";

/** A changed line: only the stretch between the common start and end is marked. */
function Marked({ text, other, side }: { text: string; other: string | null; side: Side }): ReactNode {
  if (other === null || text === "") return text || " ";
  const stretch = side === "before" ? changedStretch(text, other) : changedStretch(other, text);
  const start = stretch.start;
  const end = side === "before" ? stretch.beforeEnd : stretch.afterEnd;
  if (end <= start) return text;
  return (
    <>
      {text.slice(0, start)}
      <mark className="persona-diff-mark">{text.slice(start, end)}</mark>
      {text.slice(end)}
    </>
  );
}

/** One line on both sides; a changed one may have a side missing. */
function Row({ changed = false, ...line }: { changed?: boolean } & Record<Side, string | null>) {
  const cell = (side: Side, other: Side) => {
    const text = line[side];
    if (text === null) return <div className="persona-diff-cell is-blank" aria-hidden="true" />;
    const removed = side === "before";
    return (
      <div className={cx("persona-diff-cell", changed && (removed ? "is-removed" : "is-added"))}>
        <span className="persona-diff-sign" aria-hidden="true">{changed && (removed ? "−" : "+")}</span>
        <span className="persona-diff-text"><Marked text={text} other={changed ? line[other] : null} side={side} /></span>
      </div>
    );
  };
  return (
    <div className={cx("persona-diff-row", changed && "is-changed")}>
      {cell("before", "after")}
      {cell("after", "before")}
    </div>
  );
}

/**
 * The instruction before and after, computed in the browser and sent nowhere:
 * side by side on a wide screen, one column on a narrow one. Unchanged lines are
 * folded beyond two around each change; «−» and «+» say it without the colour.
 */
export function PersonaDiff({ before, after }: { before: string; after: string }) {
  const rows = useMemo(() => diffRows(before, after), [before, after]);
  const [opened, setOpened] = useState<ReadonlySet<number>>(new Set());

  const render = (row: DiffRow, index: number) => {
    if (row.kind !== "folded") return <Row key={index} before={row.before} after={row.after} changed={row.kind === "changed"} />;
    if (opened.has(index)) return row.lines.map((line, at) => <Row key={`${index}-${at}`} {...line} />);
    return (
      <button key={index} type="button" className="persona-diff-fold" onClick={() => setOpened((previous) => new Set(previous).add(index))}>
        … {row.count} {ruPlural(row.count, "строка", "строки", "строк")} без изменений …
      </button>
    );
  };

  return (
    <div className="persona-diff" role="group" aria-label="Изменения инструкции">
      <div className="persona-diff-row persona-diff-head" aria-hidden="true">
        <div>Было</div>
        <div>Стало</div>
      </div>
      {rows.map(render)}
    </div>
  );
}
