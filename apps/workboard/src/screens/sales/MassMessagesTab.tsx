import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { PageMassMessagesResponse } from "@agency_hub_core/contracts";
import { Badge, EmptyState, ErrorState, Pagination, Section, Segmented, TableSkeleton, cx } from "@agency_hub_core/ui";
import { formatCount, formatDate, formatMills } from "@agency_hub_core/look/format";
import { ruPlural } from "@agency_hub_core/look/plural";
import { listOffset } from "@agency_hub_core/ui/fanLinks";
import { useListParams } from "@agency_hub_core/ui/listParams";
import { kernel } from "@/shared/hub";
import { PageFilter } from "@/shared/PageFilter";
import { Tiles, TilesSkeleton } from "@/shared/Tiles";
import { useMe } from "@/shared/useMe";
import { usePageFilter } from "@/shared/usePageFilter";
import { usePages } from "@/shared/usePages";
import { pageMassMessagesQuery, type MassMessageList } from "./massMessagesData";
import { SalesHeader } from "./parts";

const LIMIT = 50;

const LISTS: ReadonlyArray<{ value: MassMessageList; label: string }> = [
  { value: "all", label: "Все" },
  { value: "live", label: "Текущие" },
  { value: "scheduled", label: "Запланированные" },
  { value: "deleted", label: "Удалённые" },
];

const LIST_NOTE: Readonly<Record<string, string>> = { scheduled: "запланирована", deleted: "удалена" };

/** `triggerType` as the automated-message editor names it (bundle 2026-10-29). */
const TRIGGERS: Readonly<Record<number, string>> = {
  0: "Выключено",
  3: "Новый фолловер",
  15: "Новый подписчик",
  15002: "Новый подписчик по подарочной ссылке",
  15010: "Продление подписки",
  15012: "Продление по подарочной ссылке",
  7001: "Новые чаевые",
};

function percent(part: number | null, whole: number | null): string | null {
  if (part === null || whole === null || whole === 0) return null;
  return `${Math.round((part / whole) * 100)} %`;
}

/** Fansly serves an automated message's delay and cooldown in milliseconds: `delayMs`, or the old field that holds the
 *  same raw number under a seconds name (a row an older writer stored). */
function millisOf(ms: number | null | undefined, raw: number | null): number | null {
  return ms ?? raw;
}

function delay(ms: number | null): string {
  if (ms === null || ms < 1000) return "сразу";
  const seconds = Math.round(ms / 1000);
  if (seconds % 86_400 === 0) {
    const days = seconds / 86_400;
    return `${days} ${ruPlural(days, "день", "дня", "дней")}`;
  }
  if (seconds % 3_600 === 0) return `${seconds / 3_600} ч`;
  if (seconds % 60 === 0) return `${seconds / 60} мин`;
  return `${seconds} с`;
}

function money(value: number | null): string {
  return value === null ? "—" : formatMills(value);
}

/** One text cell: two lines, a click opens all of it. */
function TextCell({ text }: { text: string | null }) {
  const [open, setOpen] = useState(false);
  if (!text) return <span className="sales-quiet">без текста</span>;
  return (
    <button type="button" className={cx("mass-text", !open && "sales-clamp")} aria-expanded={open} onClick={() => setOpen((value) => !value)}>
      {text}
    </button>
  );
}

function Automations({ items }: { items: PageMassMessagesResponse["automations"] }) {
  const active = (items ?? []).filter((item) => item.missingSince === null);
  return (
    <Section title="Автосообщения" description="Что страница пишет сама: на подписку, фоллов, продление, чаевые.">
      {!items ? <TableSkeleton rows={3} columns={4} /> : active.length === 0 ? <p className="sales-sub">Автосообщений нет.</p> : (
        <div className="ui-table-wrap">
          <table className="ui-table mass-table">
            <thead><tr><th scope="col">Когда</th><th scope="col">Задержка</th><th scope="col">Пауза</th><th scope="col">Текст</th></tr></thead>
            <tbody>
              {active.map((item) => (
                <tr key={item.automationRef}>
                  <td>
                    <div>{item.triggerType === null ? "—" : TRIGGERS[item.triggerType] ?? "Другое событие"}</div>
                    {item.tierName && <div className="sales-sub">уровень {item.tierName}</div>}
                  </td>
                  <td>{delay(millisOf(item.delayMs, item.delaySeconds))}</td>
                  <td>{millisOf(item.cooldownMs, item.cooldownSeconds) ? delay(millisOf(item.cooldownMs, item.cooldownSeconds)) : <span className="sales-quiet">—</span>}</td>
                  <td className="mass-auto">
                    <span className="whitespace-pre-wrap">{item.messageText ?? ""}</span>
                    {item.attachmentCount > 0 && <> <Badge>вложений: {item.attachmentCount}</Badge></>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Section>
  );
}

/** «Рассылки»: what mass messages brought, and what the page writes by itself. Reads only (§9.7). */
function MassMessagesPage({ page }: { page: string }) {
  const { search, update } = useListParams();
  const raw = search.get("list");
  const list: MassMessageList = LISTS.some((item) => item.value === raw) ? raw as MassMessageList : "all";
  const offset = listOffset(search.get("offset"));
  const query = useQuery(pageMassMessagesQuery(kernel, page, list, LIMIT, offset));
  const data = query.data;

  return (
    <>
      {query.isPending && <TilesSkeleton count={3} sub />}
      {data && (
        <div className="mass-totals">
          <Tiles label="Итого по рассылкам" tiles={[
            { label: "Заработали", value: formatMills(data.totals.salesNetMills), sub: `${formatCount(data.totals.salesCount)} ${ruPlural(data.totals.salesCount, "продажа", "продажи", "продаж")}, чаевые ${formatMills(data.totals.tipsMills)}` },
            { label: "Отправлено", value: formatCount(data.totals.sent), sub: `${formatCount(data.total)} ${ruPlural(data.total, "рассылка", "рассылки", "рассылок")}` },
            { label: "Прочитали", value: formatCount(data.totals.read), sub: percent(data.totals.read, data.totals.sent) ?? "—" },
          ]} />
          <p className="sales-sub">После комиссии, как в статистике рассылок Fansly.</p>
        </div>
      )}
      <Section title="Массовые рассылки" actions={<Segmented label="Список" value={list} onChange={(next) => update({ list: next === "all" ? null : next })} options={LISTS} />}>
        {query.isPending && <TableSkeleton rows={8} columns={7} />}
        {!data && query.isError && <ErrorState onRetry={query.refetch} />}
        {data && (
          <>
            <div className="ui-table-wrap">
              <table className={cx("ui-table mass-table", query.isFetching && "ui-table--refreshing")}>
                <thead>
                  <tr>
                    <th scope="col">Дата</th>
                    <th scope="col">Текст</th>
                    <th scope="col" className="ui-table__num">Отправлено</th>
                    <th scope="col" className="ui-table__num">Прочитали</th>
                    <th scope="col">Предложение</th>
                    <th scope="col" className="ui-table__num">Продаж</th>
                    <th scope="col" className="ui-table__num">Заработали</th>
                  </tr>
                </thead>
                <tbody>
                  {data.rows.length === 0 && <tr className="ui-table__empty"><td colSpan={7}><EmptyState compact title="Рассылок в этом списке нет" /></td></tr>}
                  {data.rows.map((row) => {
                    const at = row.scheduledFor ?? row.createdAt;
                    const offer = [row.offeredMedia > 0 ? `медиа ${row.offeredMedia}` : null, row.offeredBundles > 0 ? `наборы ${row.offeredBundles}` : null].filter(Boolean).join(", ");
                    return (
                      <tr key={`${row.list}:${row.broadcastRef}`}>
                        <td>
                          <div>{at ? formatDate(at) : "—"}</div>
                          {list === "all" && LIST_NOTE[row.list] && <div className="sales-sub">{LIST_NOTE[row.list]}</div>}
                        </td>
                        <td className="mass-words"><TextCell text={row.text} /></td>
                        <td className="ui-table__num">{row.sent === null ? "—" : formatCount(row.sent)}</td>
                        <td className="ui-table__num">
                          <div>{row.read === null ? "—" : formatCount(row.read)}</div>
                          {percent(row.read, row.sent) && <div className="sales-sub">{percent(row.read, row.sent)}</div>}
                        </td>
                        <td>
                          {offer === "" ? <span className="sales-quiet">—</span> : (
                            <>
                              <div className="ui-table__nowrap">{offer}</div>
                              {row.minPriceMills !== null && <div className="sales-sub">{row.minPriceMills === row.maxPriceMills ? money(row.minPriceMills) : `${money(row.minPriceMills)}–${money(row.maxPriceMills)}`}</div>}
                            </>
                          )}
                        </td>
                        <td className="ui-table__num">{row.salesCount === null ? "—" : formatCount(row.salesCount)}</td>
                        <td className="ui-table__num">
                          <div>{money(row.salesNetMills)}</div>
                          {row.salesPendingMills ? <div className="sales-sub">в холде {money(row.salesPendingMills)}</div> : null}
                          {row.tipsMills ? <div className="sales-sub">чаевые {money(row.tipsMills)}</div> : null}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {data.total > 0 && <Pagination offset={offset} limit={LIMIT} total={data.total} onPageChange={(next) => update({ offset: next === 0 ? null : String(next) })} />}
          </>
        )}
      </Section>
      {(data || query.isPending) && <Automations items={data?.automations} />}
    </>
  );
}

/** «Продажи → Рассылки»: one Fansly page's, the owner's (Hub answers the owner alone). */
export function MassMessagesTab() {
  const { isOwner } = useMe();
  const { page } = usePageFilter();
  const pages = usePages();
  const fansly = (pages.data ?? []).filter((item) => item.platform === "fansly");
  return (
    <>
      <SalesHeader period={false} pageFilter={<PageFilter pages={fansly} everyPage={false} />} meta="Рассылки Hub собирает только у страниц Fansly." />
      <div className="wb-content">
        {!isOwner
          ? <EmptyState title="Рассылки видит владелец." />
          : page
            ? <MassMessagesPage key={page} page={page} />
            : <EmptyState title="Рассылки ведутся по одной странице Fansly" action={<PageFilter pages={fansly} everyPage={false} />} />}
      </div>
    </>
  );
}
