import { useState } from "react";
import { Link } from "react-router";
import { ArrowUpRight, Check, ChevronRight, Palmtree } from "lucide-react";
import { Mountain, Trophy } from "@agency_hub_core/ui/icons";
import type { WeeklyGuide } from "@agency_hub_core/contracts";
import { displayedDifferenceMills, millsToNumber } from "@agency_hub_core/shared";
import { Modal } from "@agency_hub_core/ui";
import { formatDay, formatDayRange, formatMills, formatTimeOfDay, formatWeekdayDay, formatDuration } from "@agency_hub_core/look/format";
import { ruPlural } from "@agency_hub_core/look/plural";
import { shiftPath, useBackState } from "@/shared/links";
import { goalPercent } from "@/shared/format";
import type { Stats } from "@/shared/personalMetrics";
import "./weekly-guide.css";

type Comparison = NonNullable<WeeklyGuide["comparison"]>;
const compact = (mills: number) => formatMills(mills).replace(/\.00$/, "");
const countShifts = (n: number) => n + " " + ruPlural(n, "смена", "смены", "смен");
const minutes = (slots: WeeklyGuide["slots"]) => slots.reduce((n, s) => n + (Date.parse(s.end) - Date.parse(s.start)) / 60_000, 0);
const shiftHours = (slot: Pick<WeeklyGuide["slots"][number], "start" | "end">) => formatTimeOfDay(slot.start) + "–" + formatTimeOfDay(slot.end);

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
            <>PPV за {countShifts(recent.shifts)} · {recent.ppv} {ruPlural(recent.ppv, "покупка", "покупки", "покупок")}</>}
      </div>
      <small>{formatMills(before)} → {formatMills(after)} в час</small>
      {highlight && (
        <Link className="guide-look" state={back} to={shiftPath(highlight.userId, highlight.startedAt)
          + "?review=chats&span=" + highlight.fromMinute + "-" + highlight.toMinute}>
          <span>Разобрать {highlight.purchases} {ruPlural(highlight.purchases, "покупку", "покупки", "покупок")} · {formatDay(highlight.startedAt)}</span>
          <ArrowUpRight size={15} />
        </Link>
      )}
    </div>
  );
}

function Adjustments({ guide }: { guide: WeeklyGuide }) {
  if (!guide.leaves?.length && !guide.swaps?.length) return null;
  return (
    <section>
      <h3>Изменения графика</h3>
      {guide.leaves?.map((row) => <p key={row.from}>Отпуск · {formatDayRange(row.from, row.to)} · без смен</p>)}
      {guide.swaps?.map((swap) => (
        <p key={swap.start + swap.end + swap.kind}>
          {swap.kind === "cover" ? "Вы подменяете" : "Вас подменяют"} · {formatWeekdayDay(swap.start)} · {shiftHours(swap)} · {swap.pages.join(" · ")}
        </p>
      ))}
    </section>
  );
}

function Calculation({ guide, close }: { guide: WeeklyGuide; close: () => void }) {
  const { slots, targetMills, baseMills, comparison, forecast, stretch } = guide;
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
                <span>База по графику<b>{compact(baseMills)}</b></span>
                <span>Шаг роста<b>+{compact(targetMills - baseMills)}</b></span>
                <span>Ориентир<b>{compact(targetMills)}</b></span>
              </div>
              <p>Учитываем продажи в сменах после комиссии площадки. Ориентир меняется только вместе с графиком или страницами. На выплаты не влияет.</p>
            </>
          ) : (
            <p>{guide.flexible ? "Дни недели не закреплены. Диапазон основан на ваших рабочих неделях." :
              "Для точного ориентира пока мало похожих смен. Диапазон даёт примерный порядок суммы."} Процент выполнения не считаем.</p>
          )}
        </section>
        {stretch && (
          <section className="guide-next-method">
            <h3><Mountain size={17} /> Сильная неделя · {compact(stretch.targetMills)}</h3>
            {stretch.repeatedRateMills !== null && stretch.rateMills !== null && (
              <p>В трёх из десяти последних похожих смен вы продавали минимум на {formatMills(stretch.repeatedRateMills)} в час. Для этой цели хватит {formatMills(stretch.rateMills)} в час.</p>
            )}
            <p>Берём темп третьей по результату смены из последних десяти и проходим половину пути от ориентира до него. Дополнительная цель максимум на 25% выше основной.</p>
          </section>
        )}
        <Adjustments guide={guide} />
        {forecast && (
          <section>
            <h3>Прогноз · {countShifts(forecast.shifts)} · {formatDuration(forecast.minutes)}</h3>
            <p>{forecast.pages.join(" · ")}</p>
            <p>Выходы за {forecast.weeklyCounts.length} {ruPlural(forecast.weeklyCounts.length, "неделю", "недели", "недель")} по порядку · {forecast.weeklyCounts.join(" / ")}. Берём медиану и округляем до целых смен. Дни заранее не назначаем.</p>
            {forecast.availableDays < 7 && <p>Для плавающих смен доступно {forecast.availableDays} из 7 дней. Число выходов уменьшено пропорционально до округления.</p>}
            {forecast.perShiftMills !== null && <p>Около {compact(forecast.perShiftMills)} за смену · {formatDuration(forecast.expectedMinutes)} работы за неделю с обычными перерывами.</p>}
          </section>
        )}
        {first && (
          <section>
            <h3>{countShifts(slots.length)} · {formatDuration(minutes(slots))} по графику</h3>
            {same && <p>{first.pages.join(" · ")}</p>}
            {slots.map((slot) => (
              <div className="guide-slot" key={slot.start}>
                <span>{formatWeekdayDay(slot.start)}</span>
                <span>{shiftHours(slot)}</span>
                <b>{slot.estimateMills !== null && targetMills !== null ? "≈ " + compact(slot.estimateMills) : ""}</b>
                {!same && <small>{slot.pages.join(" · ")}</small>}
              </div>
            ))}
            {targetMills !== null && <p>Ожидаем около {formatDuration(expected)} работы с учётом обычных перерывов. Часы на параллельных страницах считаются один раз.</p>}
          </section>
        )}
        {targetMills !== null && (
          <section>
            <h3>Темп продаж</h3>
            {forecast && forecast.rateMills !== null && forecast.growthRateMills !== null && (
              <p>{countShifts(forecast.sample)} · {formatMills(forecast.rateMills)} → {formatMills(forecast.growthRateMills)} в час</p>
            )}
            {same && first.rateMills !== null && first.growthRateMills !== null && (
              <p>{countShifts(first.sample)} за {first.weeks} {ruPlural(first.weeks, "неделю", "недели", "недель")} · {formatMills(first.rateMills)} → {formatMills(first.growthRateMills)} в час</p>
            )}
            <p>Берём медиану недельных продаж за час на тех же страницах в похожие часы за 6 полных недель. Ставим ориентир на уровне сильной половины недель, максимум на 5% выше базы.</p>
            {first?.coveragePercent !== undefined && slots.every((s) => s.coveragePercent === first.coveragePercent)
              ? <p>Страницы передаются в разное время. По покупкам и активности фанов на доступные часы приходится около {first.coveragePercent}% обычного объёма продаж. Эта поправка уже учтена в обеих суммах.</p>
              : <p>Если одну из страниц передаёте раньше, учитываем только её часть смены по времени покупок и активности фанов.</p>}
          </section>
        )}
        {comparison && (
          <section>
            <h3>Продажи PPV в час</h3>
            <p>Две последние пятёрки похожих смен · {comparison.pages.join(" · ")}</p>
            {[comparison.previous, comparison.recent].map((p) => (
              <div className="guide-slot" key={p.from}>
                <span>{formatDayRange(p.from, p.to)}</span>
                <span>{p.ppv} {ruPlural(p.ppv, "покупка", "покупки", "покупок")}</span>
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
  if (guide?.mode === "no_schedule" && guide.leaves?.length) {
    return (
      <div className="guide-leave">
        <Palmtree size={22} />
        <strong>Отпуск</strong>
        <span>{guide.leaves.map((row) => formatDayRange(row.from, row.to)).join(" · ")}</span>
        <p>На этой неделе смен нет. Когда вернётесь, ориентир появится автоматически.</p>
      </div>
    );
  }
  if (!guide || guide.mode === "no_schedule" || guide.mode === "learning") {
    return (
      <div>
        <div className="wb-goal__label">
          {!guide ? "Ориентир пока недоступен" : guide.mode === "no_schedule" ?
            "На эту неделю нет смен в графике" : "Собираем историю похожих смен"}
        </div>
        <button type="button" className="wb-goal-more" onClick={onEdit}>Задать личную цель <ChevronRight size={14} /></button>
      </div>
    );
  }
  const { from, to, targetMills, baseMills, range, bestWeekMills, slots, stretch, forecast } = guide;
  const count = slots.length + (forecast?.shifts ?? 0);
  const duration = minutes(slots) + (forecast?.minutes ?? 0);
  const earned = shifts.filter((s) => s.date >= from && s.date <= to).reduce((sum, s) => sum + s.salesNetMills, 0);
  const left = targetMills === null ? null : millsToNumber(displayedDifferenceMills(targetMills, earned));
  const record = bestWeekMills !== null && earned > bestWeekMills;
  return (
    <>
      <div>
        <div className="wb-goal__label">
          {formatDayRange(from, to)}{count > 0 && <> · {forecast && "≈ "}{countShifts(count)} · {formatDuration(duration)}</>}
          {forecast && <span className="guide-prediction">Прогноз по выходам</span>}
        </div>
        {targetMills !== null && left !== null && (
          <>
            <div className="wb-goal__sum">
              {earned > 0 ? <><strong>{compact(earned)}</strong><span>из {compact(targetMills)}</span></> :
                <><strong>{compact(targetMills)}</strong>{baseMills !== null && targetMills > baseMills &&
                  <span className="guide-plus">+{compact(targetMills - baseMills)} к базе</span>}</>}
            </div>
            <progress aria-label="Продажи в сменах за календарную неделю" max={targetMills} value={Math.max(0, Math.min(earned, targetMills))} />
            <div className="wb-goal__tail">
              <span>{record ? <><Trophy size={15} /> Рекорд за 7 недель</> : left <= 0 ? <><Check size={16} /> Ориентир достигнут</> :
                earned > 0 ? "Осталось " + compact(left) : "Продажи в сменах"}</span>
              <b>{goalPercent(earned, targetMills)}</b>
            </div>
          </>
        )}
        {range && (
          <>
            <div className="wb-goal__sum guide-range"><strong>{compact(range.lowMills)}–{compact(range.highMills)}</strong></div>
            <div className="wb-goal__label">Примерный диапазон · в сменах {compact(earned)}</div>
          </>
        )}
        {stretch && (
          <div className={"guide-next" + (earned >= stretch.targetMills ? " is-done" : "")}>
            {earned >= stretch.targetMills ? <Check size={16} /> : <Mountain size={16} />}
            <span>Сильная неделя</span>
            <b>{compact(stretch.targetMills)}</b>
          </div>
        )}
        <button type="button" className="wb-goal-more" onClick={() => open(true)}>Как рассчитано <ChevronRight size={14} /></button>
      </div>
      {guide.comparison && <Growth comparison={guide.comparison} />}
      {opened && <Calculation guide={guide} close={() => open(false)} />}
    </>
  );
}
