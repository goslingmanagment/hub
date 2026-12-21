import { useState } from "react";
import { Link } from "react-router";
import { ArrowUpRight, Check, ChevronRight, Trophy } from "lucide-react";
import type { WeeklyGuide } from "@agency_hub_core/contracts";
import { displayedDifferenceMills, millsToNumber } from "@agency_hub_core/shared";
import { Modal } from "@agency_hub_core/ui";
import { formatDay, formatDayRange, formatMills, formatTimeOfDay, formatWeekdayDay } from "@agency_hub_core/ui/format";
import { shiftPath, useBackState } from "@/shared/links";
import { plural, time } from "@/studio/format";
import type { Stats } from "./personalMetrics";
import "./weekly-guide.css";

type Comparison = NonNullable<WeeklyGuide["comparison"]>;
const compact = (mills: number) => formatMills(mills).replace(/\.00$/, "");
const countShifts = (n: number) => n + " " + plural(n, "смена", "смены", "смен");
const minutes = (slots: WeeklyGuide["slots"]) => slots.reduce((n, s) => n + (Date.parse(s.end) - Date.parse(s.start)) / 60_000, 0);
const shiftHours = (slot: WeeklyGuide["slots"][number]) => formatTimeOfDay(slot.start) + "–" + formatTimeOfDay(slot.end);

function Growth({ comparison }: { comparison: Comparison }) {
  const back = useBackState("Сегодня");
  const { recent, previous, highlight } = comparison;
  const before = previous.ppvPerHourMills;
  const after = recent.ppvPerHourMills;
  const increase = before > 0 ? Math.round((after / before - 1) * 100) : 0;
  if (!recent.ppv && !previous.ppv) return null;
  const more = recent.ppv > previous.ppv;
  return (
    <div className="guide-growth">
      <div>
        {increase > 0 ? <>Продажи PPV в час <strong>+{increase}%</strong></> :
          more ? <>Покупки PPV <strong>{previous.ppv} → {recent.ppv}</strong></> :
            <>PPV за {countShifts(recent.shifts)} · {recent.ppv} {plural(recent.ppv, "покупка", "покупки", "покупок")}</>}
      </div>
      <small>{formatMills(before)} → {formatMills(after)} в час</small>
      {highlight && (
        <Link className="guide-look" state={back} to={shiftPath(highlight.userId, highlight.startedAt)
          + "?review=chats&span=" + highlight.fromMinute + "-" + highlight.toMinute}>
          <span>Разобрать {highlight.purchases} {plural(highlight.purchases, "покупку", "покупки", "покупок")} · {formatDay(highlight.startedAt)}</span>
          <ArrowUpRight size={15} />
        </Link>
      )}
    </div>
  );
}

function Calculation({ guide, close }: { guide: WeeklyGuide; close: () => void }) {
  const { slots, targetMills, baseMills, comparison } = guide;
  const first = slots[0];
  const same = first && slots.every((s) => shiftHours(s) === shiftHours(first) && s.pages.join() === first.pages.join());
  const expected = slots.reduce((sum, s) => sum + s.expectedMinutes, 0);
  return (
    <Modal title="Как рассчитан ориентир" onClose={close}>
      <div className="guide-method">
        <section>
          <h3>{formatDayRange(guide.from, guide.to)} · МСК</h3>
          {targetMills !== null && baseMills !== null ? (
            <>
              <div className="guide-formula">
                <span>Обычная неделя<b>{compact(baseMills)}</b></span>
                <span>Шаг роста<b>+{compact(targetMills - baseMills)}</b></span>
                <span>Ориентир<b>{compact(targetMills)}</b></span>
              </div>
              <p>В зачёт идут продажи в сменах после комиссии площадки. Ориентир меняется только вместе с графиком или страницами. На выплаты не влияет.</p>
            </>
          ) : (
            <p>{guide.flexible ? "Дни недели не закреплены. Диапазон основан на ваших рабочих неделях." :
              "Для точного ориентира пока мало похожих смен. Диапазон даёт примерный порядок суммы."} Процент выполнения не считаем.</p>
          )}
        </section>
        {first && (
          <section>
            <h3>{countShifts(slots.length)} · {time(minutes(slots))} по графику</h3>
            {same && <p>{first.pages.join(" · ")}</p>}
            {slots.map((slot) => (
              <div className="guide-slot" key={slot.start}>
                <span>{formatWeekdayDay(slot.start)}</span>
                <span>{shiftHours(slot)}</span>
                <b>{slot.estimateMills !== null && targetMills !== null ? "≈ " + compact(slot.estimateMills) : ""}</b>
                {!same && <small>{slot.pages.join(" · ")}</small>}
              </div>
            ))}
            {targetMills !== null && <p>Ожидаем около {time(expected)} работы с учётом обычных перерывов. Часы на параллельных страницах считаются один раз.</p>}
          </section>
        )}
        {targetMills !== null && first && (
          <section>
            <h3>Темп продаж</h3>
            {same && first.rateMills !== null && first.growthRateMills !== null && (
              <p>{countShifts(first.sample)} за {first.weeks} {plural(first.weeks, "неделю", "недели", "недель")} · {formatMills(first.rateMills)} → {formatMills(first.growthRateMills)} в час</p>
            )}
            <p>Берём медиану недельных продаж за час на тех же страницах в похожие часы за 6 полных недель. Ставим ориентир на уровне сильной половины недель, максимум на 5% выше базы.</p>
            <p>Для коротких смен учитываем, на какие часы приходились покупки и активность фанов.</p>
          </section>
        )}
        {comparison && (
          <section>
            <h3>Продажи PPV в час</h3>
            <p>Две последние пятёрки похожих смен · {comparison.pages.join(" · ")}</p>
            {[comparison.previous, comparison.recent].map((p) => (
              <div className="guide-slot" key={p.from}>
                <span>{formatDayRange(p.from, p.to)}</span>
                <span>{p.ppv} {plural(p.ppv, "покупка", "покупки", "покупок")}</span>
                <b>{formatMills(p.ppvPerHourMills)}</b>
              </div>
            ))}
          </section>
        )}
      </div>
    </Modal>
  );
}

export function GuideBody({ guide, shifts, onEdit }: {
  guide: WeeklyGuide | undefined; shifts: Stats["shifts"]; onEdit: () => void;
}) {
  const [opened, open] = useState(false);
  if (!guide || guide.mode === "no_schedule" || guide.mode === "learning") {
    return (
      <div className="goalbody">
        <div className="goallabel">
          {!guide ? "Ориентир пока недоступен" : guide.mode === "no_schedule" ?
            "На эту неделю нет смен в графике" : "Собираем историю похожих смен"}
        </div>
        <button type="button" className="rGoalCaption" onClick={onEdit}>Задать личную цель <ChevronRight size={14} /></button>
      </div>
    );
  }
  const { from, to, targetMills, baseMills, range, bestWeekMills, slots } = guide;
  const earned = shifts.filter((s) => s.date >= from && s.date <= to).reduce((sum, s) => sum + s.salesNetMills, 0);
  const left = targetMills === null ? null : millsToNumber(displayedDifferenceMills(targetMills, earned));
  const record = bestWeekMills !== null && earned > bestWeekMills;
  return (
    <>
      <div className="goalbody">
        <div className="goallabel">
          {formatDayRange(from, to)}{slots.length > 0 && <> · {countShifts(slots.length)} · {time(minutes(slots))}</>}
        </div>
        {targetMills !== null && left !== null && (
          <>
            <div className="goalvalues">
              {earned > 0 ? <><strong>{compact(earned)}</strong><span>из {compact(targetMills)}</span></> :
                <><strong>{compact(targetMills)}</strong>{baseMills !== null && targetMills > baseMills &&
                  <span className="guide-plus">+{compact(targetMills - baseMills)} к базе</span>}</>}
            </div>
            <progress aria-label="Продажи в сменах за календарную неделю" max={targetMills} value={Math.max(0, Math.min(earned, targetMills))} />
            <div className="goaltail">
              <span>{record ? <><Trophy size={15} /> Рекорд за 7 недель</> : left <= 0 ? <><Check size={16} /> Ориентир достигнут</> :
                earned > 0 ? "Осталось " + compact(left) : "Продажи в сменах"}</span>
              <b>{left <= 0 ? Math.max(100, Math.floor(100 * earned / targetMills)) : Math.floor(100 * earned / targetMills)}%</b>
            </div>
          </>
        )}
        {range && (
          <>
            <div className="goalvalues guide-range"><strong>{compact(range.lowMills)}–{compact(range.highMills)}</strong></div>
            <div className="goallabel">Примерный диапазон · в сменах {compact(earned)}</div>
          </>
        )}
        <button type="button" className="rGoalCaption" onClick={() => open(true)}>Как рассчитано <ChevronRight size={14} /></button>
      </div>
      {guide.comparison && <Growth comparison={guide.comparison} />}
      {opened && <Calculation guide={guide} close={() => open(false)} />}
    </>
  );
}
