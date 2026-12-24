import { isHubBeta } from "@/lib/hubEdition";
import type { ReactNode } from "react";
import { Link } from "react-router";
import { RefreshCw } from "lucide-react";

import { NoAnswerPanel, StatusPanel } from "@/components/shared/StatusPanel";
import { QueryNotice } from "@/components/shared/QueryNotice";
import { Disclosure } from "@/components/ui/Disclosure";
import { Notice } from "@/components/ui/Notice";
import { PageHeader } from "@/components/ui/PageHeader";
import { Skeleton } from "@/components/ui/Skeleton";
import { formatMomentAgo } from "@/lib/format";
import { buildPageCollectionRoute } from "@/lib/navigation";
import {
  formatStatsDay,
  formatStatsRange,
  previousWindow,
  sentence,
  windowOpen,
  type Freshness,
  type StatsWindow,
  type SummaryState,
} from "@/components/creator-stats/creator-stats-model";

export function CollectionLink({ pageLabel }: { pageLabel: string }) {
  return <Link className="btn btn-sm" to={buildPageCollectionRoute(pageLabel)}>Сбор данных страницы</Link>;
}

/** A note beside the dates ends without its dot: the header puts one sentence's end itself. */
function quiet(note: string): string {
  return note.trimEnd().replace(/\.$/, "");
}

/**
 * The dates of the window beside the header, and «Обновлено …», which reads the
 * tab's queries anew. `compare`: the tabs whose totals Fansly compares
 * (Главное, Доход Fansly) say whether they compare, by the summary's state. A
 * window that ends today says so: its last day is still counting.
 */
export function StatsHeader({ window, compare, summary, updatedAt, onRefresh, refreshing, extraNote, now = new Date() }: {
  window: StatsWindow;
  compare?: boolean;
  /** How Fansly's summary stands to the window; undefined: not known yet. */
  summary?: SummaryState | undefined;
  updatedAt: string | null;
  onRefresh: () => void;
  refreshing: boolean;
  /** A line that would be a third notice, said quietly here instead. */
  extraNote?: string | null | undefined;
  now?: Date;
}) {
  const dates = formatStatsRange(window.fromDay, window.toDay, now);
  let lead = dates;
  const notes: string[] = [];
  if (compare && summary !== undefined) {
    if (summary === "exact") {
      const previous = previousWindow(window);
      lead = `${dates}, сравнение с ${formatStatsRange(previous.fromDay, previous.toDay, now)}`;
    } else {
      lead = `${dates}, без сравнения`;
      if (summary === "none") notes.push("Сводки Fansly за этот период ещё нет: итоги — сумма по дням");
      if (summary === "lagging") notes.push("Сводка Fansly за новые сутки ещё не пришла: итоги — сумма по дням");
    }
  }
  if (isHubBeta) lead += " · UTC";
  if (windowOpen(window, now)) notes.push(isHubBeta ? "сегодня неполный день" : "сегодня (UTC) ещё идёт");
  if (extraNote) notes.push(extraNote);
  const text: ReactNode = notes.length === 0 ? lead : (
    <>
      {lead}
      {notes.map((note) => <span key={note} className="page-window-note"> · {quiet(note)}</span>)}
    </>
  );
  // Nothing says when it was read: the same quiet button, only «Обновить».
  if (!updatedAt) {
    const tail = notes.length > 0 ? quiet(notes.at(-1)!) : lead;
    return (
      <PageHeader
        window={(
          <>
            {text}
            {tail.trimEnd().endsWith(".") ? " " : ". "}
            <button type="button" className="page-fresh" disabled={refreshing} onClick={onRefresh}>
              {refreshing ? "Обновляем…" : "Обновить"}
              <RefreshCw size={14} aria-hidden="true" className={refreshing ? "animate-spin" : ""} />
            </button>
          </>
        )}
      />
    );
  }
  return <PageHeader window={text} fresh={{ at: updatedAt, onRefresh, refreshing }} />;
}

export interface StatsNoticeInput {
  pageLabel: string;
  /** The families read longer ago than their rhythm allows, and how many were read (`freshness`). */
  freshness: Pick<Freshness, "stale" | "read">;
  /** The sentence of an incomplete tab, or null when the data are whole. */
  incomplete: string | null;
  substituted: boolean;
}

/** No more than two notices over the content, the frame's substitution counted:
 *  substitution, stale, incomplete. A third one goes quietly beside the dates. */
export function incompleteGoesQuiet({ freshness, incomplete, substituted }: StatsNoticeInput): boolean {
  return incomplete !== null && substituted && freshness.stale.length > 0;
}

/**
 * «Статистика nova-1 не обновлялась с 13:32, 9 ч назад.» when every family of the tab stalled;
 * «Статистика mia-1 отстаёт: доход — последнее чтение 03:10, 9 ч назад.» when some did.
 */
export function staleText(pageLabel: string, freshness: Pick<Freshness, "stale" | "read">): string | null {
  const { stale, read } = freshness;
  if (stale.length === 0) return null;
  const oldest = stale.reduce((min, entry) => (entry.updatedAt < min ? entry.updatedAt : min), stale[0]!.updatedAt);
  const newest = stale.reduce((max, entry) => (entry.updatedAt > max ? entry.updatedAt : max), stale[0]!.updatedAt);
  if (stale.length === read) return `Статистика ${pageLabel} не обновлялась с ${formatMomentAgo(newest)}.`;
  return `Статистика ${pageLabel} отстаёт: ${stale.map((entry) => entry.label).join(", ")} — последнее чтение ${formatMomentAgo(oldest)}.`;
}

export function StatsNotices(input: StatsNoticeInput) {
  const { pageLabel, freshness, incomplete } = input;
  const staleLine = staleText(pageLabel, freshness);
  const quietIncomplete = incompleteGoesQuiet(input);
  if (staleLine === null && (incomplete === null || quietIncomplete)) return null;
  return (
    <div className="stats-notices">
      {staleLine && (
        <Notice tone="warning" role="status" action={<CollectionLink pageLabel={pageLabel} />}>
          {staleLine}
        </Notice>
      )}
      {incomplete !== null && !quietIncomplete && (
        <Notice tone="warning" role="status" action={<CollectionLink pageLabel={pageLabel} />}>
          {incomplete}
        </Notice>
      )}
    </div>
  );
}

/** «Данные неполные: Hub собирает … с 24 сент. …» when the reading starts inside the window. */
export function incompleteText(pageLabel: string, readFrom: string | null, window: StatsWindow, what: "статистику" | "доход"): string | null {
  if (readFrom === null || readFrom <= window.fromDay) return null;
  return `Данные неполные: Hub собирает ${what} ${pageLabel} с ${sentence(formatStatsDay(readFrom))} Дни раньше — пропуск${what === "статистику" ? " на графиках" : ""}, а не ноль.`;
}

/**
 * One query's state at the top of a tab: the skeleton the first time, «Hub не
 * ответил» without data, the stale notice with data, «ещё не собирал» when
 * there is nothing and nothing was ever read.
 */
export function QueryGate<T>({ query, pageLabel, neverCollected, skeleton, children }: {
  query: { data: T | undefined; isPending: boolean; isError: boolean; isPlaceholderData: boolean; refetch: () => unknown; dataUpdatedAt: number };
  pageLabel: string;
  neverCollected?: ((data: T) => boolean) | undefined;
  skeleton: ReactNode;
  children: (data: T) => ReactNode;
}) {
  if (query.data === undefined) {
    if (query.isError) return <NoAnswerPanel retry={() => query.refetch()} />;
    return <>{skeleton}</>;
  }
  if (neverCollected?.(query.data)) {
    return (
      <StatusPanel
        title={`Hub ещё не собирал статистику ${pageLabel}`}
        description="Как только сбор прочитает страницу, числа появятся здесь."
        action={<CollectionLink pageLabel={pageLabel} />}
      />
    );
  }
  return (
    <>
      <QueryNotice error={query.isError} stale retry={query.refetch} at={query.dataUpdatedAt} />
      <div className={query.isPlaceholderData ? "is-refreshing" : undefined}>{children(query.data)}</div>
    </>
  );
}

/** A strip of tiles on its way: the same four places. */
export function TilesSkeleton({ count = 4 }: { count?: number }) {
  return (
    <div className="stat-grid" aria-hidden="true">
      {Array.from({ length: count }, (_, index) => (
        <div key={index} className="stat">
          <Skeleton width={96} />
          <div className="mt-2"><Skeleton width={120} className="stats-skeleton-value" /></div>
          <div className="mt-2"><Skeleton width={80} /></div>
        </div>
      ))}
    </div>
  );
}

/** A card with a chart on its way. */
export function CardSkeleton({ height = 260, wide = false }: { height?: number; wide?: boolean }) {
  return (
    <div className={`card${wide ? " stats-wide" : ""}`} aria-hidden="true">
      <div className="card-header"><Skeleton width={180} /></div>
      <div className="card-body"><Skeleton width="100%" className="stats-skeleton-chart" /><div style={{ height: height - 12 }} /></div>
    </div>
  );
}

/** «Как это считается» at the bottom of a tab, closed. */
export function HowCounted({ children }: { children: ReactNode }) {
  return <Disclosure label="Как это считается">{children}</Disclosure>;
}
