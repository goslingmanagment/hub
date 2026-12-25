import { useState } from "react";
import { PageHeader } from "@/components/ui/PageHeader";
import { Badge, ErrorState, SearchInput, Segmented, TableSkeleton } from "@agency_hub_core/ui";
import { useRoutePageLabel } from "@/components/layout/usePageFilter";
import type { PagePromoResponse } from "@agency_hub_core/contracts";
import { usePagePromo } from "@/api/page-promo";
import { ChartTable } from "@agency_hub_core/ui/console/charts/ChartTable";
import { StackedBarChart } from "@/components/shared/StackedBarChart";
import { formatBusinessDateShort, formatCount, formatDate, formatDayRange, formatMills } from "@agency_hub_core/look/format";
import { decodeRouteSegment } from "@/lib/navigation";
import { ruPlural } from "@agency_hub_core/look/plural";
import { formatMonth } from "@/components/creator-stats/creator-stats-model";

type Promo = PagePromoResponse;

const LINK_COLORS = ["var(--ui-series-1)", "var(--ui-series-2)", "var(--ui-series-3)", "var(--ui-series-4)", "var(--ui-series-5)"];

function money(value: number | null): string {
  return value === null ? "—" : formatMills(value);
}

function count(value: number | null): string {
  return value === null ? "—" : formatCount(value);
}

function day(iso: string | null): string {
  return iso ? formatDate(iso, { includeYear: true }) : "—";
}

function topPercent(value: number): string {
  return `топ\u00A0${value.toLocaleString("ru-RU", { maximumFractionDigits: 2 })}\u00A0%`;
}

function duration(days: number | null): string {
  if (days === null) return "—";
  if (days === 365) return "12 месяцев";
  if (days % 30 === 0) {
    const months = Math.round(days / 30);
    return `${months} ${ruPlural(months, "месяц", "месяца", "месяцев")}`;
  }
  return `${days} ${ruPlural(days, "день", "дня", "дней")}`;
}

function plus(value: number | null, one: string, few: string, many: string): string | null {
  if (value === null || value === 0) return null;
  return `${value > 0 ? "+" : ""}${formatCount(value)} ${ruPlural(Math.abs(value), one, few, many)}`;
}

function Growth({ growth }: { growth: Promo["trackingLinks"][number]["last7"] }) {
  if (growth === null) return <span className="text-ink-3">—</span>;
  const first = plus(growth.follows, "фоллов", "фоллова", "фолловов");
  const more = [
    plus(growth.subscriptions, "подписка", "подписки", "подписок"),
    growth.grossMills ? `+${formatMills(growth.grossMills)}` : null,
  ].filter(Boolean);
  const parts = first ? [first, more.join(", ")] : more;
  if (parts.every((part) => !part)) return <span className="text-ink-3">без изменений</span>;
  return parts.filter(Boolean).map((part, index) => (
    <div key={index} className={index === 0 ? "md:whitespace-nowrap" : "cell-sub md:whitespace-nowrap"}>{part}</div>
  ));
}

/** Subscriptions a day over the last 90 days: the five links that brought the most, the rest together. */
function linkDays(days: Promo["trackingDays"], links: Promo["trackingLinks"]) {
  if (days.length === 0) return null;
  const totals = new Map<string, number>();
  for (const row of days) totals.set(row.linkRef, (totals.get(row.linkRef) ?? 0) + (row.subscriptions ?? 0));
  const top = [...totals.entries()].filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([ref]) => ref);
  if (top.length === 0) return null;
  const label = new Map(links.map((link) => [link.linkRef, link.label ?? "без названия"]));
  const first = new Date(`${days[0]!.day}T00:00:00Z`).getTime();
  const last = new Date(`${days.at(-1)!.day}T00:00:00Z`).getTime();
  const rows: Array<Record<string, string | number>> = [];
  for (let at = first; at <= last; at += 86_400_000) {
    const point: Record<string, string | number> = { day: new Date(at).toISOString().slice(0, 10), other: 0 };
    for (const ref of top) point[ref] = 0;
    rows.push(point);
  }
  const byDay = new Map(rows.map((row) => [row.day as string, row]));
  for (const row of days) {
    const point = byDay.get(row.day);
    if (point === undefined) continue;
    const key = top.includes(row.linkRef) ? row.linkRef : "other";
    point[key] = (point[key] as number) + (row.subscriptions ?? 0);
  }
  const series = [
    ...top.map((ref, index) => ({ key: ref, label: label.get(ref) ?? ref, color: LINK_COLORS[index]! })),
    ...(rows.some((row) => (row.other as number) > 0) ? [{ key: "other", label: "Остальные", color: "var(--ui-series-6)" }] : []),
  ];
  return { rows, series };
}

function TrackingLinks({ links, days }: { links: Promo["trackingLinks"]; days: Promo["trackingDays"] }) {
  const [find, setFind] = useState("");
  const [order, setOrder] = useState<"paid" | "subs" | "clicks">("subs");
  const field = order === "paid" ? "grossMills" : order === "subs" ? "subscriptions" : "clicks";
  const live = links.filter((link) => link.missingSince === null);
  const found = links.filter((link) => [link.label, link.linkRef].join(" ").toLowerCase().includes(find.trim().toLowerCase()));
  const shown = found.filter((link) => live.includes(link)).sort((a, b) => (b[field] ?? -1) - (a[field] ?? -1));
  // A deleted link leaves the table; the days it brought stay in the chart.
  const refs = new Set(found.map((link) => link.linkRef));
  const chart = linkDays(days.filter((row) => refs.has(row.linkRef)), found);
  return (
    <section className="ui-card" aria-labelledby="promo-tracking-title">
      <div className="ui-card__head">
        <div>
          <h2 id="promo-tracking-title" className="ui-card__title">Трекинг-ссылки <span className="hub-count">{shown.length}</span></h2>
          <p className="ui-card__desc">Итоги с момента создания. Fansly показывает доход по ссылкам до комиссии.</p>
        </div>
        <SearchInput placeholder="Название или номер ссылки" value={find} onChange={setFind} />
      </div>
      {live.length === 0 ? <div className="ui-card__body"><p className="text-14 text-ink-2">Трекинг-ссылок нет.</p></div> : (
        <>
          {chart && (
            <div className="ui-card__body flex flex-col gap-2 pt-0">
              <h3 className="card-subtitle">Подписки по дням{chart.series.length > 5 ? " · пять ведущих ссылок и остальные" : ""}</h3>
              <StackedBarChart data={chart.rows} xKey="day" series={chart.series} xTickFormatter={formatBusinessDateShort} valueFormatter={(value) => formatCount(value)} height={220} />
              <ChartTable
                rows={chart.rows}
                rowKey={(row) => String(row.day)}
                caption="Подписки по ссылкам за день"
                columns={[
                  { key: "day", label: "День", value: (row) => formatBusinessDateShort(String(row.day)) },
                  ...chart.series.map((series) => ({ key: series.key, label: series.label, num: true, value: (row: Record<string, string | number>) => formatCount(Number(row[series.key] ?? 0)) })),
                ]}
              />
            </div>
          )}
          <div className="promo-sort">
            <span>Сначала больше</span>
            <Segmented label="Сортировка ссылок" value={order} onChange={setOrder} options={[
              { value: "subs", label: "Подписок" }, { value: "paid", label: "Дохода" }, { value: "clicks", label: "Кликов" },
            ]} />
          </div>
          <div className="ui-table-wrap">
            <table className="ui-table ui-table--top promo-mobile">
              <thead>
                <tr>
                  <th scope="col">Ссылка</th>
                  <th scope="col" className="ui-table__num">Клики</th>
                  <th scope="col" className="ui-table__num">Фолловы</th>
                  <th scope="col" className="ui-table__num">Подписки</th>
                  <th scope="col" className="ui-table__num">До комиссии</th>
                  <th scope="col">За 7 дней</th>
                  <th scope="col">За 30 дней</th>
                </tr>
              </thead>
              <tbody>
                {shown.length === 0 && <tr><td colSpan={7}>Таких ссылок нет</td></tr>}
                {shown.map((link) => (
                  <tr key={link.linkRef}>
                    <td>
                      <div>{link.label ?? "без названия"}{link.linkType === 1 && <Badge className="ml-2">Fansly</Badge>}</div>
                      {link.createdAt && <div className="cell-sub">с {day(link.createdAt)}</div>}
                    </td>
                    <td className="ui-table__num" data-field="Клики">
                      <div>{count(link.clicks)}</div>
                      {link.claims !== null && <div className="cell-sub">визитов {formatCount(link.claims)}</div>}
                    </td>
                    <td className="ui-table__num" data-field="Фолловеры">{count(link.follows)}</td>
                    <td className="ui-table__num" data-field="Подписки">{count(link.subscriptions)}</td>
                    <td className="ui-table__num" data-field="До комиссии">{money(link.grossMills)}</td>
                    <td data-field="За 7 дней"><Growth growth={link.last7} /></td>
                    <td data-field="За 30 дней"><Growth growth={link.last30} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  );
}

function GiftLinks({ links }: { links: Promo["giftLinks"] }) {
  const active = links.filter((link) => link.missingSince === null && link.status === 1);
  const ended = links.length - active.length;
  return (
    <section className="ui-card" aria-labelledby="promo-gift-title">
      <div className="ui-card__head">
        <div>
          <h2 id="promo-gift-title" className="ui-card__title">Подарочные ссылки</h2>
          <p className="ui-card__desc">Скидочные и бесплатные ссылки на подписку. Активных {active.length}, завершённых или удалённых {ended}.</p>
        </div>
      </div>
      {active.length === 0 ? <div className="ui-card__body"><p className="text-14 text-ink-2">Активных подарочных ссылок нет.</p></div> : (
        <div className="ui-table-wrap">
          <table className="ui-table ui-table--top promo-mobile">
            <thead><tr><th scope="col">Ссылка</th><th scope="col" className="ui-table__num">Цена</th><th scope="col">Срок</th><th scope="col" className="ui-table__num">Использовано</th><th scope="col">Действует</th></tr></thead>
            <tbody>
              {active.map((link) => (
                <tr key={link.linkRef}>
                  <td>
                    <div>{link.label ?? "без названия"}</div>
                    {link.newSubscribersOnly && <div className="cell-sub">только новым</div>}
                  </td>
                  <td className="ui-table__num" data-field="Цена">
                    <div>{link.priceMills === 0 ? "бесплатно" : money(link.priceMills)}</div>
                    {link.originalPriceMills !== null && link.originalPriceMills !== link.priceMills && <div className="cell-sub line-through">{money(link.originalPriceMills)}</div>}
                  </td>
                  <td data-field="Срок">{duration(link.durationDays)}</td>
                  <td className="ui-table__num" data-field="Использовано">{count(link.uses)}{link.maxUses ? ` из ${formatCount(link.maxUses)}` : ""}</td>
                  <td data-field="Действует">{link.startsAt && link.endsAt ? formatDayRange(link.startsAt, link.endsAt) : link.endsAt ? `до ${day(link.endsAt)}` : "без срока"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function Tiers({ tiers }: { tiers: Promo["tiers"] }) {
  const live = tiers.filter((tier) => tier.missingSince === null);
  return (
    <section className="ui-card" aria-labelledby="promo-tiers-title">
      <div className="ui-card__head">
        <div>
          <h2 id="promo-tiers-title" className="ui-card__title">Цены и промо</h2>
          <p className="ui-card__desc">Уровни подписки, цены на 1–12 месяцев и скидки на них.</p>
        </div>
      </div>
      <div className="ui-card__body promo-tiers">
        {live.length === 0 ? <p className="text-14 text-ink-2">Уровней подписки Fansly не прислал.</p> : live.map((tier) => (
          <div key={tier.tierRef}>
            <p className="font-semibold">
              {tier.name ?? "Уровень"}
              {tier.maxSubscribers ? <span className="cell-sub"> · до {formatCount(tier.maxSubscribers)} подписчиков</span> : null}
            </p>
            {tier.benefits.length > 0 && <p className="cell-sub">{tier.benefits.join(" · ")}</p>}
            <table className="promo-plans">
              <tbody>
                {tier.plans.filter((plan) => plan.missingSince === null).map((plan) => (
                  <tr key={plan.planRef}>
                    <td>{duration(plan.durationDays)}</td>
                    <td className="ui-table__num">{money(plan.priceMills)}</td>
                    <td className="cell-sub">
                      {plan.promotions.map((promo, index) => (
                        <span key={promo.promoRef ?? index} className="block">
                          {[
                            `Промо ${money(promo.priceMills)}${promo.durationDays ? ` на ${duration(promo.durationDays)}` : ""}`,
                            promo.startsAt && promo.endsAt ? formatDayRange(promo.startsAt, promo.endsAt) : null,
                            promo.newSubscribersOnly ? "только новым" : null,
                            promo.maxUses ? `до ${formatCount(promo.maxUses)} раз` : null,
                            promo.description,
                          ].filter(Boolean).join(", ")}
                        </span>
                      ))}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ))}
      </div>
    </section>
  );
}

function Rank({ months, current }: { months: Promo["months"]; current: Promo["currentRank"] }) {
  const ranked = months.filter((row) => row.topPercent !== null && row.topPercent > 0).slice(0, 18);
  return (
    <section className="ui-card" aria-labelledby="promo-rank-title">
      <div className="ui-card__head">
        <div>
          <h2 id="promo-rank-title" className="ui-card__title">Место среди авторов</h2>
          <p className="ui-card__desc">Топ X % авторов Fansly: чем меньше, тем выше страница.</p>
        </div>
      </div>
      {ranked.length === 0 && current?.topPercent == null ? <div className="ui-card__body"><p className="text-14 text-ink-2">Fansly не прислал места.</p></div> : (
        <>
          {current?.topPercent != null && (
            <p className="px-(--hub-pad) pb-4 text-15">
              Последние 30 дней: {topPercent(current.topPercent)}, {money(current.netMills)} после комиссии, {money(current.grossMills)} до комиссии
            </p>
          )}
          <div className="ui-table-wrap">
            <table className="ui-table ui-table--top promo-mobile">
              <thead><tr><th scope="col">Месяц</th><th scope="col">Место</th><th scope="col" className="ui-table__num">После комиссии</th><th scope="col" className="ui-table__num">До комиссии</th></tr></thead>
              <tbody>
                {ranked.map((row) => (
                  <tr key={`${row.year}-${row.month}`}>
                    <td className="md:whitespace-nowrap">{formatMonth(row.year, row.month)}</td>
                    <td className="md:whitespace-nowrap" data-field="Место">{topPercent(row.topPercent!)}</td>
                    <td className="ui-table__num" data-field="После комиссии">{money(row.netMills)}</td>
                    <td className="ui-table__num ui-table__muted" data-field="До комиссии">{money(row.grossMills)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  );
}

/** «Продвижение» of a Fansly page: links, prices and promotions, the rank. Reads only (§9.5). */
export function PromoFansly() {
  const pageLabel = useRoutePageLabel() ?? "";
  const query = usePagePromo(decodeRouteSegment(pageLabel));
  if (!query.data) {
    return query.isError ? <ErrorState onRetry={query.refetch} /> : <div className="stack"><TableSkeleton rows={6} columns={7} /><TableSkeleton rows={3} columns={5} /></div>;
  }
  const data = query.data;
  return (
    <div className="stack pc-promo">
      <PageHeader fresh={{ at: query.dataUpdatedAt, refreshing: query.isFetching, onRefresh: () => void query.refetch() }} />
      <TrackingLinks key={pageLabel} links={data.trackingLinks} days={data.trackingDays} />
      <GiftLinks links={data.giftLinks} />
      <div className="stack items-start min-[1480px]:grid-cols-[1.1fr_1fr]">
        <Tiers tiers={data.tiers} />
        <Rank months={data.months} current={data.currentRank} />
      </div>
    </div>
  );
}
