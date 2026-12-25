import { Link } from "react-router";

import { StatusBadge } from "@agency_hub_core/ui/console/StatusBadge";
import { Skeleton } from "@agency_hub_core/ui/console/Skeleton";
import { formatCount, formatMills, formatSignedMills } from "@agency_hub_core/look/format";
import { FANSLY_RECONCILIATION_STATUS } from "@agency_hub_core/ui/console/statusWords";

import { Parts } from "./StatsCard.js";
import type { CheckState, RefundState } from "./creator-stats-money.js";

/** «Ждут вас → Чарджбэки» of one page: where an unlinked refund is tied to its sale. */
export function chargebacksRoute(pageLabel: string): string {
  return `/waiting?${new URLSearchParams({ page: pageLabel })}#chargebacks`;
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
        <span className="stats-check-note">
          Не удалось сверить{suffix}
          {retry && <>{" "}<button type="button" className="link" onClick={() => void retry()}>Повторить</button></>}
        </span>
      );
    case "uncovered":
      return <StatusBadge bare status={FANSLY_RECONCILIATION_STATUS.uncovered} />;
    case "same":
      return <StatusBadge bare tone="good">{`${FANSLY_RECONCILIATION_STATUS.same.word}${suffix}`}</StatusBadge>;
    case "counting":
      return (
        <>
          <StatusBadge bare tone="moving">{FANSLY_RECONCILIATION_STATUS.counting.word}</StatusBadge>
          {!compact && <span className="stats-check-note">Сегодняшний день ещё идёт: Hub читает Fansly раз в час.</span>}
        </>
      );
    case "differs":
      return (
        <>
          <StatusBadge tone="attention">{`${FANSLY_RECONCILIATION_STATUS.differs.word}${suffix}`}</StatusBadge>
          <span className="stats-check-note">Разница {formatSignedMills(check.difference)}</span>
        </>
      );
  }
}

/** A link to tie unlinked refunds by hand. A line of its own: never inside another link. */
export function RefundLink({ pageLabel, count }: { pageLabel: string; count: number }) {
  return (
    <Link className="link stats-refund-link" to={chargebacksRoute(pageLabel)}>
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
    <div className="stats-refund-line" role="status">
      <span className="stats-refund-lead">Возвраты за период</span>
      <span className="stats-refund-facts">
        <Parts parts={[`Fansly — ${formatCount(refunds.fanslyCount)} на ${formatMills(refunds.fanslyNet)}`, `в Hub привязано ${formatCount(refunds.linkedCount)}`]} />
      </span>
      <span className="stats-refund-state">
        {refunds.unlinkedCount > 0 || refunds.hasUnresolved ? (
          <>
            <StatusBadge tone="attention">
              {refunds.unlinkedCount > 0 ? `Не привязано: ${formatCount(refunds.unlinkedCount)}` : "Сумма возвратов расходится"}
            </StatusBadge>
            <Link className="link" to={chargebacksRoute(pageLabel)}>Ждут вас: Чарджбэки</Link>
          </>
        ) : refunds.pendingCount > 0 ? (
          <span className="muted">связь ещё проверяется</span>
        ) : tied ? (
          <StatusBadge bare tone="good">Все привязаны</StatusBadge>
        ) : null}
      </span>
    </div>
  );
}
