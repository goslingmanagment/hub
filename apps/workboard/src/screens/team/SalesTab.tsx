import { Button, Card, EmptyState, ErrorState, Hint, RateBar, Skeleton } from "@agency_hub_core/ui";
import { formatCount, formatDayRange } from "@agency_hub_core/ui/format";
import { ruPlural } from "@agency_hub_core/ui/plural";
import { SaleKinds, TopFans } from "@/shared/SalesParts";
import { SkeletonLine } from "@/shared/SkeletonLine";
import { usePageFilter } from "@/shared/usePageFilter";
import { usePeriod } from "@/shared/usePeriod";
import { personSalesOf, usePersonRates, usePersonSold, type RateRow, type ReadState } from "./data.js";
import { capitalized, DELAY_WORDS, periodWords, PRICE_WORDS, shareOf, shareText } from "@agency_hub_core/ui/people/words";

/**
 * «Продажи» (spec §4.4): what the person's money is made of, the fans who
 * brought the most, which prices and which reply speeds sell — the last two
 * exactly as «Что продаёт» shows this chatter (X1: the same window, the same
 * comparison with everyone together, the same small-sample rule). Bars are
 * drawn to 100 %, so 14 % looks like 14 %.
 */
export function SalesTab({ userId, userIds, name }: {
  userId: number;
  /** Every login of the person (the statistics are the person's); absent — `userId` alone. */
  userIds?: readonly number[];
  name: string;
}) {
  const { period, today } = usePeriod();
  const { page } = usePageFilter();
  const { read, window, sold, fans, counting } = usePersonSold(userId, period);
  const rates = usePersonRates(userIds ?? [userId], period, today, page);

  if (window === null) {
    return (
      <Card>
        <EmptyState title="Период длиннее 31 дня">Продажи по фанам, ценам и скорости ответа Hub считает не больше чем за 31 день. Выберите период короче.</EmptyState>
      </Card>
    );
  }
  if (read.isPending) return <SalesSkeleton />;
  if (read.isError && sold === null) return <Card><ErrorState onRetry={() => void read.refetch()} retrying={read.isFetching} /></Card>;
  if (sold === null) {
    return (
      <Card>
        <EmptyState title="Продаж не найдено">{capitalized(periodWords(period))} у {name} не было смен на ваших страницах.</EmptyState>
      </Card>
    );
  }

  const sales = personSalesOf(sold, fans, page);
  const sent = (rates.byPrice ?? []).reduce((sum, row) => sum + row.base, 0);
  const replied = (rates.byDelay ?? []).reduce((sum, row) => sum + row.base, 0);
  if (sales.totalNetMills === 0 && rates.byPrice !== null && rates.byDelay !== null && sent === 0 && replied === 0) {
    return (
      <Card>
        <EmptyState title={`${capitalized(periodWords(period))} продаж не было`}>Здесь появятся деньги по видам, цены, скорость ответа и лучшие фаны.</EmptyState>
      </Card>
    );
  }
  // What the price and speed blocks are of, once: the person's numbers are every page's; part of an old period may be out of reach.
  const scope = [
    page ? `${name}: по всем страницам (Hub не делит чаттера по страницам), черта: команда на ${page}` : null,
    rates.window.clipped || !rates.window.exact ? `за ${formatDayRange(rates.window.from, rates.window.to)}: дальше Hub не читает` : null,
  ].filter(Boolean).join("; ");

  return (
    <div className="people-grid">
      <Card title="Из чего продажи" description={`${capitalized(periodWords(period))}${page ? `, страница ${page}` : ""}`}>
        <SaleKinds sales={sales} />
      </Card>
      <Card
        title="Лучшие фаны"
        description={sales.fans && sales.fans.written > 0
          ? <Hint content="На каждой странице фан считается один раз за период.">Писали {formatCount(sales.fans.written)} {ruPlural(sales.fans.written, "фану", "фанам", "фанам")}, {ruPlural(sales.fans.paid, "заплатил", "заплатили", "заплатили")} {formatCount(sales.fans.paid)}</Hint>
          : counting && page === null && sold.shifts > 0 ? <SkeletonLine width={220} /> : undefined}
      >
        <TopFans sales={sales} />
      </Card>
      {scope && <p className="people-note people-grid__wide">Цена и скорость ответа: {scope}.</p>}
      <Card title={<Hint content="Сколько из отправленных купили. Черта: вся команда, как в «Что продаёт».">Цена платных сообщений</Hint>}>
        <Rates
          rows={rates.byPrice}
          state={rates.price}
          min={rates.min.ppv}
          words={PRICE_WORDS}
          unit={["платного", "платных", "платных"]}
          empty="Личных платных сообщений не было."
          onRetry={rates.retry}
        />
      </Card>
      <Card
        title={<Hint content="Купил ли фан в течение суток после ответа, по тому, как быстро ответили. Ответы последних суток ещё не считаются.">Скорость ответа и покупки</Hint>}
      >
        <Rates
          rows={rates.byDelay}
          state={rates.speed}
          min={rates.min.replies}
          words={DELAY_WORDS}
          unit={["ответа", "ответов", "ответов"]}
          empty="Ответов ждущим фанам не было."
          onRetry={rates.retry}
        />
      </Card>
    </div>
  );
}

/** Each bucket: its words, a bar to 100 % with everyone's tick, the share — pale «4 из 14» on a small sample — and everyone's share in words. */
function Rates({ rows, state, min, words, unit, empty, onRetry }: {
  rows: readonly RateRow[] | null;
  state: ReadState;
  min: number;
  words: Readonly<Record<string, string>>;
  unit: readonly [string, string, string];
  empty: string;
  onRetry: () => void;
}) {
  if (state === "off") return <p className="people-note">Hub отдаёт эти числа только за последний 31 день.</p>;
  if (rows === null) {
    if (state === "failed") {
      return (
        <div className="people-rates-failed">
          <p className="people-note">Не пришли: Hub не ответил. Это не ноль.</p>
          <Button size="sm" onClick={onRetry}>Повторить</Button>
        </div>
      );
    }
    return (
      <div className="people-skeleton-lines" aria-busy>
        {Array.from({ length: 5 }, (_, line) => <Skeleton key={line} width="100%" height={20} />)}
      </div>
    );
  }
  if (rows.every((row) => row.base === 0)) return <p className="people-note">{empty}</p>;
  return (
    <ul className="people-rates">
      {rows.map((row) => {
        const team = shareOf(row.teamHits, row.teamBase);
        const mine = shareOf(row.hits, row.base);
        const label = words[row.key] ?? row.label;
        return (
          <li key={row.key} className="people-rate">
            <span className="people-rate__label">{label}</span>
            <RateBar
              hits={row.hits}
              of={row.base}
              min={min}
              compare={team}
              compareLabel="вся команда"
              empty="—"
              emptyHint="Таких не было"
              detail={team === null ? null : `команда ${shareText(team)}`}
              detailWidth={120}
              hint={mine === null ? undefined : `${label}: купили ${formatCount(row.hits)} из ${formatCount(row.base)} ${ruPlural(row.base, ...unit)}, ${shareText(mine)}${team === null ? "" : `; вся команда: ${shareText(team)}`}${row.base < min ? `. Меньше ${min}: мало, чтобы судить` : ""}`}
            />
          </li>
        );
      })}
    </ul>
  );
}

function SalesSkeleton() {
  return (
    <div className="people-grid" aria-busy>
      {Array.from({ length: 4 }, (_, index) => (
        <Card key={index} title={<Skeleton width={180} />}>
          <div className="people-skeleton-lines">
            {Array.from({ length: 5 }, (_, line) => <Skeleton key={line} width="100%" height={20} />)}
          </div>
        </Card>
      ))}
    </div>
  );
}
