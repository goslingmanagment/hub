import { useEffect, useRef, type ReactNode } from "react";
import { Button, Disclosure, EmptyState, ErrorState, Pagination, QueryNotice, TableSkeleton, cx } from "@agency_hub_core/ui";
import { OFAPI_FEED_NOTE } from "@agency_hub_core/ui/statusWords";

/** Rows on one page of every list of «Фаны». */
export const LIST_LIMIT = 50;

/**
 * What a list says of the rows on screen: their count, the period their sums are of. While the next answer is `waiting`
 * it stays as it was said of the answer still shown: old sums never stand under a new period.
 */
export function useKept<Value>(value: Value, waiting: boolean): Value {
  const kept = useRef(value);
  useEffect(() => {
    if (!waiting) kept.current = value;
  });
  return waiting ? kept.current : value;
}

/** The rows of a list: while the next answer is `waiting`, those of the one before, out of reach (their paleness is the table's). */
export function ListBody({ waiting, children }: { waiting: boolean; children: ReactNode }) {
  const rows = useKept(children, waiting);
  return <tbody inert={waiting} aria-busy={waiting}>{rows}</tbody>;
}

/** A list: its table and, under it, the way through its pages. Another page is read from the top, not from where its button stands. */
export function ListTable({ label, className, refreshing, offset, total, onOffset, children }: {
  label: string;
  className?: string;
  /** Read again: the rows on screen are pale. */
  refreshing: boolean;
  offset: number;
  total: number;
  onOffset: (offset: string | null) => void;
  /** The columns, the head and a `ListBody`. */
  children: ReactNode;
}) {
  return (
    <section aria-label={label} className="fan-list">
      <div className="ui-table-wrap">
        <table className={cx("ui-table ui-table--top fan-table", refreshing && "ui-table--refreshing", className)}>{children}</table>
      </div>
      {total > 0 && (
        <Pagination
          offset={offset}
          limit={LIST_LIMIT}
          total={total}
          onPageChange={(next) => {
            onOffset(next === 0 ? null : String(next));
            window.scrollTo(0, 0);
          }}
        />
      )}
    </section>
  );
}

/** First load, no answer, or the list. If rows were there they stay, under a notice. */
export function ListGate({ query, columns, children }: {
  query: { data: unknown; isError: boolean; refetch: () => unknown; dataUpdatedAt: number };
  columns: number;
  children: ReactNode;
}) {
  if (query.data === undefined) {
    return query.isError ? <ErrorState onRetry={query.refetch} /> : <TableSkeleton rows={8} columns={columns} />;
  }
  return (
    <>
      <QueryNotice error={query.isError} stale retry={query.refetch} at={query.dataUpdatedAt} />
      {children}
    </>
  );
}

/** The one row of an empty table. */
export function EmptyRow({ colSpan, title, action }: { colSpan: number; title: string; action?: ReactNode }) {
  return <tr className="ui-table__empty"><td colSpan={colSpan}><EmptyState compact title={title} action={action} /></td></tr>;
}

/** Rows that were asked for past the end of the list. */
export function PastTheEnd({ colSpan, onBack }: { colSpan: number; onBack: () => void }) {
  return <EmptyRow colSpan={colSpan} title="На этой странице списка записей нет." action={<Button size="sm" onClick={onBack}>К началу списка</Button>} />;
}

/** «Как это считается» of a list or a card: one paragraph a rule. */
export function HowItCounts({ children }: { children: ReactNode }) {
  return <Disclosure><div className="fan-how wb-readable">{children}</div></Disclosure>;
}

/** A switched-off API: what is frozen is grey, the feed goes on. */
export function FeedNote() {
  return <p className="fan-sub">{OFAPI_FEED_NOTE}</p>;
}
