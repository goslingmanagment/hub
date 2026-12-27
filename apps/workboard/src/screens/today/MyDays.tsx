import { ArrowLeft, ChevronRight, Flame, Medal } from "lucide-react";
import { Trophy } from "@agency_hub_core/ui/icons";
import { Link, useSearchParams } from "react-router";
import { Button, Card, LinkButton } from "@agency_hub_core/ui";
import type { AccountShiftNumbersResponse } from "@agency_hub_core/contracts";
import { formatDay, formatMills } from "@agency_hub_core/look/format";
import { shiftPath, useBackState } from "@/shared/links";
import { perHourMills, shiftPace } from "@/shared/metrics";
import { normsOfQuality } from "@/shared/shiftNorms";
import { TodaySales, type PersonalFolding } from "@/shared/sales/TodaySales";
import { columnsFor, contains, type DayRange, type JournalItem, type Summary } from "@/shared/sales/salesDays";
import { money, span } from "@/shared/format";
import { numbersOfRow } from "@/shared/shifts/ShiftNumbers";
import type { Stats } from "@/shared/personalMetrics";

/** Use the credited day from Hub, including off-shift sales. Only the shift part belongs in $/hour. */
function summary(stats: Stats, range: DayRange): Summary {
  const rows = stats.daily.filter((day) => contains(range, day.date));
  const workedMinutes = rows.reduce((acc, day) => acc + day.workedMinutes, 0);
  const salesNetMills = rows.reduce((acc, day) => acc + day.salesNetMills, 0);
  const shiftMills = salesNetMills - rows.reduce((acc, day) => acc + (day.withoutShiftNetMills ?? 0), 0);
  return {
    workedMinutes,
    salesNetMills,
    shiftMills,
    shifts: stats.shifts.filter((s) => contains(range, s.date)).length,
    perHourMills: perHourMills(shiftMills, workedMinutes),
  };
}

export function MyDays({
  folding,
  stats,
  previous,
  numbers,
  today,
}: {
  folding: PersonalFolding;
  stats: Stats;
  previous: Stats | undefined;
  numbers: AccountShiftNumbersResponse | undefined;
  today: string;
}) {
  const [query, change] = useSearchParams();
  if (!stats.daily.length) return null;
  const whole = { from: stats.daily[0]!.date, to: stats.daily.at(-1)!.date };
  const group = columnsFor(whole, today);
  const focused = query.get("dayOfShift");
  const section = group.find((c) => c.from === query.get("part") || (focused && contains(c, focused)));
  const expanded = group.some((c) => c.from !== c.to) && section;
  const range = expanded || whole;
  const columns = columnsFor(range, today);
  function open(part: string) {
    const next = new URLSearchParams(query);
    if (part) next.set("part", part);
    else next.delete("part");
    for (const key of ["dayOfShift", "above", "all", "journalRows"]) next.delete(key);
    change(next, { replace: true, preventScrollReset: true });
  }
  const journal: JournalItem[] = stats.shifts
    .filter((s) => contains(range, s.date))
    .map((s) => {
      const reading = numbersOfRow(numbers, s);
      const userId = s.userId ?? stats.user.userId;
      return {
        key: userId + ":" + s.startedAt,
        rowKey: "",
        userId,
        personName: "Я",
        date: s.date,
        pages: s.pages,
        startedAt: s.startedAt,
        endedAt: s.endedAt,
        workedMinutes: s.workedMinutes,
        ongoing: s.ongoing,
        pace: shiftPace(reading?.numbers),
        paceSeries: reading?.numbers.paceSeries ?? [],
        quality: reading?.quality ?? null,
        salesNetMills: s.salesNetMills,
        perHourMills: perHourMills(s.salesNetMills, s.workedMinutes),
      };
    });
  const total = expanded
    ? summary(stats, range)
    : { ...stats.totals, shiftMills: stats.totals.salesNetMills - (stats.totals.withoutShiftNetMills ?? 0) };
  const off = total.salesNetMills - total.shiftMills;
  const prev = !expanded && previous?.daily.length ? previous : null;
  return (
    <TodaySales
      personal={folding}
      range={range}
      journal={journal}
      columns={columns}
      offTotal={off}
      rows={[
        {
          key: "",
          personName: "Я",
          live: journal.some((s) => s.ongoing),
          total,
          cells: columns.map((c) => summary(stats, c)),
          previous: prev?.totals ?? null,
        },
      ]}
      usual={normsOfQuality(journal.flatMap((s) => (s.quality ? [s.quality] : [])))}
      previous={prev ? "К периоду " + span(prev.daily[0]!.date, prev.daily.at(-1)!.date) : ""}
      filters={
        <LinkButton size="sm" variant="ghost" className="dailyMyShifts" to={"/shifts/mine?from=" + range.from + "&to=" + range.to}>
          Мои смены <ChevronRight size={16} />
        </LinkButton>
      }
      explanation={
        <>
          <p>
            Продажи за день включают ваши продажи в смене и вне смены по правилу Hub. В час — только продажи в сменах за
            отработанное время.
          </p>
          <p>
            В сменах {money(total.shiftMills)} · вне смен {money(off)}.
          </p>
        </>
      }
      openDays={(part) => open(part.from)}
      notice={
        expanded && (
          <Button size="sm" variant="ghost" icon={ArrowLeft} className="dailyReturn" onClick={() => open("")}>Все 30 дней</Button>
        )
      }
    />
  );
}

export function Achievements({ stats, label }: { stats: Stats; label: string }) {
  const { back } = useBackState("Сегодня");
  const { bestShift, biggestSale, streakDays, longestStreakDays } = stats.records;
  const best = stats.shifts.find((shift) => shift.startedAt === bestShift?.startedAt);
  return (
    <Card title="Личные рекорды" actions={<small>{label}</small>}>
      <div className="wb-records">
        {best && (
          <Link to={shiftPath(best.userId ?? stats.user.userId, best.startedAt)} state={{ back }}>
            <Trophy size={20} />
            <span>Лучшая смена · {formatDay(best.startedAt)}</span>
            <b>{formatMills(best.salesNetMills)}</b>
          </Link>
        )}
        {biggestSale && (
          <div>
            <Medal size={20} />
            <span>Лучшая продажа · {formatDay(biggestSale.at)}</span>
            <b>{formatMills(biggestSale.netMills)}</b>
          </div>
        )}
        <div>
          <Flame size={20} />
          <span>Дней подряд · рекорд за два периода {longestStreakDays}</span>
          <b>{streakDays}</b>
        </div>
      </div>
    </Card>
  );
}
