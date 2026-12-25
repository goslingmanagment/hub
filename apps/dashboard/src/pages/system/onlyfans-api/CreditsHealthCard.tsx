import { useEffect, useState } from "react";
import { formatUsdFromMills } from "@agency_hub_core/shared";
import { Link } from "react-router";
import { useAdminOfapiCreditsSummary, useAdminOfapiSpendComparison } from "@/api/adminOfapiCredits";
import { Badge, Disclosure, KeyValue, Skeleton } from "@agency_hub_core/ui";
import { DisclosureCard } from "@/components/ui/DisclosureCard";
import { ReadFailed } from "../shared.js";
import { formatDateTime, formatDay } from "@agency_hub_core/look/format";
import { credits, creditsToUsd, fmtCredits, operationLabel } from "@/lib/ofapiCredits";
import { ruPlural } from "@agency_hub_core/look/plural";
import type { OfapiStatus } from "@agency_hub_core/ui/statusWords";

// The credit health of «Состояние»: the old «Состояние системы» and «Точность
// проекций» of /ofapi-credits (design/screens/system.md §8, block 5).

const COMPARISON_LABELS: Readonly<Record<string, string>> = {
  matched: "совпало",
  skipped: "пропущено",
  ppv_estimated: "платное сообщение оценено",
  tips_blocked: "чаевые заблокированы",
  tips_signal: "чаевые (сигнал)",
  blocked: "заблокировано",
};

const BENIGN = new Set(["matched", "skipped", "ppv_estimated", "tips_blocked", "tips_signal", "blocked"]);

function ConfigLink({ configKey, children }: { configKey: string; children: string }) {
  return <Link className="ui-link" to={`/system/dev#config-${configKey}`}>{children}</Link>;
}

/** «Точность оценки выручки»: read only when opened. */
function SpendComparison() {
  const query = useAdminOfapiSpendComparison({ days: 7, sampleLimit: 25 });
  const data = query.data;
  if (query.isLoading) return <Skeleton width={320} />;
  if (!data) {
    return <ReadFailed onRetry={query.refetch}>Hub не ответил.</ReadFailed>;
  }
  if (data.summary.length === 0 && data.byPage.length === 0 && data.samples.length === 0) {
    return <p>Пока нечего сравнивать: за последние 7 дней оценка ничего не считала. Она оценивает выручку по событиям до прихода данных сбора.</p>;
  }
  const matched = data.summary.find((row) => row.status === "matched")?.count ?? 0;
  const drift = data.summary.filter((row) => !BENIGN.has(row.status)).reduce((sum, row) => sum + row.count, 0);
  return (
    <div className="sys-stack-16">
      <div className="sys-chips">
        <Badge>{fmtCredits(matched)} совпало · {fmtCredits(drift)} {ruPlural(drift, "расхождение", "расхождения", "расхождений")}</Badge>
        {data.summary.filter((row) => row.status !== "matched").map((row) => (
          <Badge key={row.status}>{COMPARISON_LABELS[row.status] ?? row.status.replace(/_/g, " ")} · {fmtCredits(row.count)}</Badge>
        ))}
      </div>
      {data.samples.length > 0 && (
        <div className="ui-table-wrap">
          <table className="ui-table">
            <thead>
              <tr>
                <th>Статус</th>
                <th>Страница</th>
                <th>Время</th>
                <th>Событие</th>
                <th className="ui-table__num">Оценка, после комиссии</th>
                <th className="ui-table__num">Сбор, после комиссии</th>
              </tr>
            </thead>
            <tbody>
              {data.samples.map((sample) => (
                <tr key={sample.projectionId}>
                  <td>{COMPARISON_LABELS[sample.comparisonStatus] ?? sample.comparisonStatus.replace(/_/g, " ")}</td>
                  <td>{sample.pageLabel}</td>
                  <td className="ui-table__muted whitespace-nowrap">{formatDateTime(sample.occurredAt, { yearUnlessCurrent: true })}</td>
                  <td className="ui-table__muted"><span className="sys-code">{sample.sourceEventType}</span></td>
                  <td className="ui-table__num">{sample.creatorNetAmountMills !== null ? formatUsdFromMills(sample.creatorNetAmountMills) : "—"}</td>
                  <td className="ui-table__num">{sample.coreCreatorNetAmountMills !== null ? formatUsdFromMills(sample.coreCreatorNetAmountMills) : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {data.limitations.length > 0 && (
        <ul className="sys-lines" lang="en">{data.limitations.map((note) => <li key={note}>{note}</li>)}</ul>
      )}
    </div>
  );
}

/** «Учёт кредитов»: the balance's reconciliation, the events' accrual, the burn rate. */
export function CreditsHealthCard({ ofapi }: { ofapi: OfapiStatus }) {
  const query = useAdminOfapiCreditsSummary();
  const summary = query.data;
  const burn = summary?.recentBurn ?? null;
  const parked = summary ? summary.budgets.filter((budget) => budget.state !== "ok") : [];
  const needsAttention = summary !== undefined && (summary.floor.blocked
    || summary.incidents.length > 0
    || (burn?.alerting ?? false)
    || (summary.forecast.unverifiedResidual?.credits ?? 0) !== 0
    || parked.length > 0);
  const urgent = summary !== undefined && (summary.floor.blocked || summary.incidents.length > 0 || (burn?.alerting ?? false));
  const on = ofapi === "on";
  const [open, setOpen] = useState(false);
  // While the API is on, the card opens by itself once something needs a look.
  useEffect(() => {
    if (on && needsAttention) setOpen(true);
  }, [on, needsAttention]);

  const badge = !on
    ? <Badge tone="off">Выключено</Badge>
    : !summary
      ? null
      : needsAttention
        ? <Badge tone={urgent ? "danger" : "warning"}>Нужно посмотреть</Badge>
        : <Badge tone="success" bare>В порядке</Badge>;
  const microUsdPerCredit = summary?.pricing?.microUsdPerCredit ?? 0;
  const pending = summary?.accrual.pendingToday ?? null;
  const drift = summary?.reconciliation.lastDriftCredits ?? 0;

  return (
    <DisclosureCard
      title={<span className="flex flex-wrap items-center gap-x-3 gap-y-2">Учёт кредитов{badge}</span>}
      description={summary?.reconciliation.lastRunAt ? `баланс сверен ${formatDateTime(summary.reconciliation.lastRunAt, { yearUnlessCurrent: true })}` : undefined}
      open={open}
      onOpenChange={setOpen}
    >
      <div className="sys-fold-body sys-stack-16">
        {query.isLoading && !summary ? (
          <Skeleton width={320} />
        ) : !summary ? (
          <ReadFailed onRetry={query.refetch}>Hub не ответил.</ReadFailed>
        ) : (
          <>
            <KeyValue items={[
              {
                label: "Сверка баланса",
                value: summary.reconciliation.lastRunAt
                  ? `Сверен с OnlyFans API ${formatDateTime(summary.reconciliation.lastRunAt, { yearUnlessCurrent: true })}: ${drift === 0 ? "последнее окно без расхождений." : `расхождение ${credits(drift)}; источник изменения не подтверждён.`}`
                  : "Ещё не выполнялась. Приложение периодически сверяет свой журнал с реальным балансом.",
              },
              {
                label: "Начисления за события",
                value: (
                  <>
                    {summary.accrual.lastPostedDay ? `Проведены по ${formatDay(summary.accrual.lastPostedDay)}.` : "Ещё ничего не проведено."}
                    {pending && pending.eventCount > 0 && (
                      ` Сегодня: ≈ ${credits(pending.estimatedCredits)} за ${fmtCredits(pending.eventCount)} ${ruPlural(pending.eventCount, "событие", "события", "событий")}: спишутся в полночь UTC, в 03:00 по Москве.`
                    )}
                  </>
                ),
              },
              {
                label: "Скорость трат",
                value: burn ? (
                  <>
                    {credits(burn.total)} за последние {burn.windowMinutes} мин
                    {microUsdPerCredit > 0 ? ` (≈ ${creditsToUsd(burn.total, microUsdPerCredit)})` : ""}
                    {burn.threshold > 0 ? ` · тревога выше ${credits(burn.threshold)} в час` : " · тревога выключена"}
                    {(burn.topOperations.length > 0 || burn.topPages.length > 0) && (
                      <span className="block text-ink-2">
                        больше всего тратят: {[
                          ...burn.topOperations.map((op) => `${op.operation ? operationLabel(op.operation) : "без атрибуции"} · ${fmtCredits(op.credits)}`),
                          ...burn.topPages.map((page) => `${page.pageLabel} · ${fmtCredits(page.credits)}`),
                        ].join(", ")}
                      </span>
                    )}
                  </>
                ) : "За последний час трат нет.",
              },
            ]} />
            <Disclosure summary="Подробнее">
              <p>
                Тревога по тратам меняется в списке параметров и применяется сразу. Цена кредита, дневные бюджеты и порог автостопа
                задаются при настройке сервера:{" "}
                <ConfigLink configKey="ofapiBurnAlertCreditsPerHour">тревога по тратам</ConfigLink>
                {" · "}
                <ConfigLink configKey="ofapiMirrorGlobalDailyCreditBudget">дневной лимит</ConfigLink>
                {" · "}
                <ConfigLink configKey="ofapiCreditFloor">порог автостопа</ConfigLink>
                {" · "}
                <ConfigLink configKey="ofapiCreditMicroUsdPrice">цена кредита</ConfigLink>
              </p>
              <Disclosure summary="Точность оценки выручки: оценка против данных сбора за 7 дней" lazy><SpendComparison /></Disclosure>
            </Disclosure>
          </>
        )}
      </div>
    </DisclosureCard>
  );
}
