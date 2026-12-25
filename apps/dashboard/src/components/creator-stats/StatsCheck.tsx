import { Link } from "react-router";

import { sumMills } from "@agency_hub_core/shared";
import { Badge, Delta, Skeleton, StatusBadge, cx } from "@agency_hub_core/ui";
import { formatCount, formatMills, formatSignedMills } from "@agency_hub_core/look/format";
import { FANSLY_RECONCILIATION_STATUS } from "@agency_hub_core/ui/statusWords";

import { Parts } from "./StatsCard.js";
import { headline, type CreatorStats } from "./creator-stats-model.js";
import type { CheckState, RefundState, StatsCheckView } from "./creator-stats-money.js";

/** «Ждут вас → Чарджбэки» of one page: where an unlinked refund is tied to its sale. */
export function chargebacksRoute(pageLabel: string): string {
  return `/waiting?${new URLSearchParams({ page: pageLabel })}#chargebacks`;
}

/** «продажи $1,200.00 · возвраты −$20.00», each part whole on its line. */
export function SalesLine({ sales, refunds }: { sales: bigint | number; refunds: bigint | number }) {
  return <Parts parts={[`продажи ${formatMills(sales)}`, `возвраты −${formatMills(refunds)}`]} />;
}

/** «Доход Fansly», after refunds: the figures of the tile that opens «Главное» and «Доход Fansly». */
export function EarningsFigures({ stats, view }: { stats: CreatorStats; view: StatsCheckView }) {
  const { money, range } = view;
  const previous = headline(stats).earnings?.previous ?? null;
  const delta = money !== null && previous !== null && range?.clippedFrom === null ? sumMills([money.earnings, -previous]) : null;
  const pct = delta !== null && previous ? (Number(delta) / Math.abs(previous)) * 100 : null;
  return (
    <>
      <p className="stat-label">Доход Fansly</p>
      <p className="stat-value">{money === null ? "—" : formatMills(money.earnings)}</p>
      <p className="stat-meta"><Delta mills={delta} pct={pct} /></p>
      {money !== null && money.refundedNet > 0n && <p className="stat-meta"><SalesLine sales={money.salesNet} refunds={money.refundedNet} /></p>}
    </>
  );
}

/**
 * The check of Fansly's sales against Hub's in a word. `compact` (a tile of
 * «Главное»): the word names Hub and says no more. `retry` draws a button for
 * totals that did not come: never give it inside a link.
 */
export function CheckWord({ check, compact = false, retry }: { check: CheckState; compact?: boolean; retry?: () => unknown }) {
  const suffix = compact ? " с Hub" : "";
  switch (check.kind) {
    case "waiting":
      return <Skeleton width={120} />;
    case "no-answer":
      return (
        <span className="text-ink-2">
          Не удалось сверить{suffix}
          {retry && <>{" "}<button type="button" className="ui-link" onClick={() => void retry()}>Повторить</button></>}
        </span>
      );
    case "uncovered":
      return <StatusBadge bare status={FANSLY_RECONCILIATION_STATUS.uncovered} />;
    case "same":
      return <Badge tone="success" bare>{`${FANSLY_RECONCILIATION_STATUS.same.word}${suffix}`}</Badge>;
    case "counting":
      return (
        <>
          <Badge tone="info" bare>{FANSLY_RECONCILIATION_STATUS.counting.word}</Badge>
          {!compact && <span className="mt-0.5 block text-ink-2">Сегодняшний день ещё идёт: Hub читает Fansly раз в час.</span>}
        </>
      );
    case "differs":
      return (
        <>
          <Badge tone="warning">{`${FANSLY_RECONCILIATION_STATUS.differs.word}${suffix}`}</Badge>
          <span className={cx("text-ink-2", !compact && "mt-0.5 block")}>Разница {formatSignedMills(check.difference)}</span>
        </>
      );
  }
}

/** A link to tie unlinked refunds by hand. A line of its own: never inside another link. */
export function RefundLink({ pageLabel, count }: { pageLabel: string; count: number }) {
  return (
    <Link className="ui-link" to={chargebacksRoute(pageLabel)}>
      {count === 0
        ? "Сумма возвратов расходится"
        : count === 1
          ? "Возврат не привязан к продаже"
          : `Не привязано к продажам: ${formatCount(count)}`}
    </Link>
  );
}

/**
 * Fansly's refunds of the period and how many of them Hub has tied to their
 * sales: a line under the tiles, on its own. Sales are checked without refunds,
 * so an unlinked refund shows here, never as a red check.
 */
export function RefundLine({ refunds, pageLabel }: { refunds: RefundState; pageLabel: string }) {
  const tied = refunds.linkedCount >= refunds.fanslyCount && refunds.unlinkedCount === 0 && refunds.pendingCount === 0;
  return (
    <div className="ui-card stats-refund-line" role="status">
      <span className="font-medium text-ink">Возвраты за период</span>
      <span>
        <Parts parts={[`Fansly — ${formatCount(refunds.fanslyCount)} на ${formatMills(refunds.fanslyNet)}`, `в Hub привязано ${formatCount(refunds.linkedCount)}`]} />
      </span>
      <span className="ml-auto flex flex-wrap items-center gap-x-3 gap-y-1 empty:hidden max-sm:ml-0">
        {refunds.unlinkedCount > 0 || refunds.hasUnresolved ? (
          <>
            <Badge tone="warning">
              {refunds.unlinkedCount > 0 ? `Не привязано: ${formatCount(refunds.unlinkedCount)}` : "Сумма возвратов расходится"}
            </Badge>
            <Link className="ui-link" to={chargebacksRoute(pageLabel)}>Ждут вас: Чарджбэки</Link>
          </>
        ) : refunds.pendingCount > 0 ? (
          <span className="text-ink-3">связь ещё проверяется</span>
        ) : tied ? (
          <Badge tone="success" bare>Все привязаны</Badge>
        ) : null}
      </span>
    </div>
  );
}
