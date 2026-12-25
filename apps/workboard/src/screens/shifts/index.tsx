import type { ReactNode } from "react";
import { Link, useSearchParams } from "react-router";
import { Notice } from "@agency_hub_core/ui";
import { formatDay, formatDayRange } from "@agency_hub_core/look/format";
import { addDays, daysInRange } from "@agency_hub_core/look/moscow";
import { PeriodSales } from "@/shared/sales/PeriodSales";
import { usePeriodSales } from "@/shared/sales/usePeriodSales";
import { ScreenHeader } from "@/shared/ScreenHeader";
import { ShiftsTabs } from "@/shared/ShiftsTabs";
import { SHIFT_READS_MAX_DAYS } from "@/shared/shiftsWindow";
import { sentence } from "@/shared/words";
import { AuthorlessLine } from "./Authorless.js";
import { AUTHORSHIP_MAX_DAYS } from "./authorship.js";
import { HowItCounts } from "./HowItCounts.js";
import { NowOnShift } from "./NowOnShift.js";
import "./shifts.css";

/**
 * Смены (spec §4.1): who is on a shift now, the period by chatter × day, and the journal of every shift (what waits is
 * «Ждут вас»). Every shift (a row, a cell, the «now» row) opens its review. Read-only.
 * `?mine=1`: only the viewer's own shifts (their «Мои смены», one screen).
 */
export function ShiftsScreen() {
  const [search] = useSearchParams();
  const read = usePeriodSales();
  const { calendar, page, window, sales, mine, own, everyone, model, ruleFrom, beforeCounting, cutBeforeCounting } = read;
  const { spec, period, today } = calendar;
  const authorshipDays = Math.min(AUTHORSHIP_MAX_DAYS, daysInRange(period.from, today));

  // The comparison is said once, here.
  let meta: ReactNode;
  // Before Hub counted: the empty state says it once, the header says nothing to compare.
  if (beforeCounting) meta = <span />;
  else if (model && !model.comparable) {
    // Of thirty days the ones before may be of before the rule, which are not compared with (`useAnswerOrAsk`).
    meta = <span>{model.knownSince !== null && model.knownSince >= addDays(window.from, -window.days) ? `Сравнения нет: Hub считает смены с ${formatDay(model.knownSince)}` : "Сравнения нет"}</span>;
  } else if (spec.kind === "week" && period.current) meta = <span>Эта неделя · сравнение с {period.previousLabel} на это же время</span>;
  else meta = <span>Сравнение с {period.previousLabel}</span>;

  return (
    <>
      <ScreenHeader
        title="Смены"
        period
        pageFilter
        meta={meta}
        tabs={<ShiftsTabs />}
      />
      <div className="wb-content shifts">
        {search.get("noreport") === "1" && <Notice title="Смены для отчёта нет">Отчёт открывается из строки смены.</Notice>}
        {mine && (
          <p className="shifts-mine">
            Только ваши смены.{" "}
            <Link className="ui-link" to={everyone}>Все смены</Link>
          </p>
        )}
        <div className="shifts-top">
          {/* What waits has one place, «Ждут вас» with its number in the menu: no line of it here. */}
          <NowOnShift page={page} only={own} held={{ sales, window }} />
        </div>
        {/* Cut off only days before Hub counted: the header's «Hub считает смены с …» says it all, no advice to pick them. */}
        {window.clipped && model !== undefined && !cutBeforeCounting && (
          <Notice title={`Hub считает смены не больше чем за ${SHIFT_READS_MAX_DAYS} день`}>
            Чтобы увидеть {formatDayRange(period.from, addDays(window.from, -1))}, выберите эти дни отдельно. Сейчас показаны
            {" "}{sentence(formatDayRange(window.from, window.to))}
          </Notice>
        )}
        <PeriodSales read={read} />
        <div className="shifts-foot">
          {!mine && <AuthorlessLine days={authorshipDays} page={page} enabled={period.current} partial={authorshipDays < period.shownDays} drawn={model !== undefined || sales.isError} />}
          <HowItCounts page={page} ruleFrom={ruleFrom} />
        </div>
      </div>
    </>
  );
}
