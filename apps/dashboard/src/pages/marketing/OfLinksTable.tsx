import { Fragment, useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { Link } from "react-router";
import type { OfLink } from "@agency_hub_core/contracts";
import { Badge, Disclosure, KeyValue } from "@agency_hub_core/ui";
import { formatAgo, formatCount } from "@agency_hub_core/look/format";
import { ruPlural } from "@agency_hub_core/look/plural";
import { linkPagePath } from "@/pages/traffic/trafficDays";
import {
  bindingView,
  differenceView,
  fansView,
  hubMoneyView,
  linkKindLabels,
  linkStateView,
  moscowDateTime,
  vendorMoneyView,
} from "./ofLinksView.js";

// «Ссылки OnlyFans»: one row per link, a chevron opens what OnlyFans itself
// counted. A table where the screen is wide, a list of cards where it is not
// (container query on the section).

function Sub({ children }: { children: ReactNode }) {
  return <span className="cell-sub block">{children}</span>;
}

function kindLine(link: OfLink): string {
  if (link.linkKind !== "trial" || link.trialDays === null) return linkKindLabels[link.linkKind];
  return `Пробная ссылка на ${link.trialDays} ${ruPlural(link.trialDays, "день", "дня", "дней")}`;
}

/** Grey whatever the state: the links froze with the API (fans-page.md §9.6). */
function StateCell({ link }: { link: OfLink }) {
  const state = linkStateView(link);
  return <>
    <Badge tone="off">{state.label}</Badge>
    {state.detail && <Sub>{state.detail}</Sub>}
    {!link.inLatestRun && <Sub>нет в последнем сборе</Sub>}
  </>;
}

function HubCell({ link }: { link: OfLink }) {
  const hub = hubMoneyView(link);
  return <>
    <span className={hub.amount === null ? "text-ink-3" : undefined}>{hub.amount ?? "нет данных"}</span>
    {hub.note && <Sub>{hub.note}</Sub>}
  </>;
}

function ChannelCell({ link }: { link: OfLink }) {
  const binding = bindingView(link);
  if (binding === null) return <span className="text-ink-3">без канала</span>;
  return <>
    <span>{binding.channel}</span>
    <Sub>{binding.contractor}</Sub>
    <Sub>{binding.dates}{binding.assumed && ", начало не подтверждено"}</Sub>
  </>;
}

/** The opened row: what OnlyFans counted, its recalculation, the difference, when, the number.
 *  On the page of one link (`withHub`): Hub's own figure too, and no number (the page has the link). */
export function LinkDetails({ link, now, withHub = false }: { link: OfLink; now: number; withHub?: boolean }) {
  const vendor = vendorMoneyView(link);
  const difference = differenceView(link);
  return (
    <KeyValue className="max-w-180" items={[
      { label: "Доход по OnlyFans", value: <>
        <span className={vendor.amount === null ? "text-ink-3" : undefined}>{vendor.amount ?? "нет данных"}</span>
        <Sub>{vendor.note}</Sub>
      </> },
      ...(withHub ? [{ label: "Доход по Hub", value: <HubCell link={link} /> }] : []),
      { label: "Пересчёт", value: vendor.recalculation ? <>
        {vendor.recalculation.when}: {vendor.recalculation.change}
        {vendor.recalculation.account && <Sub>{vendor.recalculation.account}</Sub>}
      </> : <span className="text-ink-3">не было</span> },
      { label: "Разница", value: <>
        {difference.amount ?? <span className="text-ink-3">—</span>}
        {difference.period && <Sub>{difference.period}</Sub>}
        {difference.figures && <Sub>{difference.figures}</Sub>}
        {difference.note && <Sub>{difference.note}</Sub>}
      </> },
      { label: "Данные на", value: `${moscowDateTime(link.observedAt)}, ${formatAgo(link.observedAt, now)}` },
      ...(withHub ? [] : [{
        label: "Номер ссылки",
        value: link.url ? <a className="ui-link" href={link.url} target="_blank" rel="noreferrer">{link.linkRef}</a> : link.linkRef,
      }]),
    ]} />
  );
}

export function OfLinksTable({ links, now }: { links: readonly OfLink[]; now: number }) {
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const keyOf = (link: OfLink) => `${link.pageId}:${link.linkKind}:${link.linkRef}`;
  const toggle = (key: string) => setOpen((previous) => {
    const next = new Set(previous);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  });
  return <div className="@container">
    <div className="ui-table-wrap hidden @min-[896px]:block">
      <table className="ui-table ui-table--top" data-of-links="table">
        <thead>
          <tr>
            <th scope="col">Ссылка</th>
            <th scope="col">Статус</th>
            <th scope="col" className="ui-table__num">Клики</th>
            <th scope="col" className="ui-table__num">Фаны</th>
            <th scope="col" className="ui-table__num">Доход по Hub</th>
            <th scope="col">Канал</th>
          </tr>
        </thead>
        <tbody>
          {links.map((link) => {
            const key = keyOf(link);
            const expanded = open.has(key);
            const fans = fansView(link);
            return <Fragment key={key}>
              <tr data-of-link={link.linkRef} className="cursor-pointer" onClick={() => toggle(key)}>
                <td>
                  <span className="inline-flex items-center gap-2 font-medium">
                    <button
                      type="button"
                      className="-m-0.5 inline-flex p-0.5"
                      aria-expanded={expanded}
                      aria-label="Подробнее о деньгах"
                      onClick={(event) => { event.stopPropagation(); toggle(key); }}
                    >
                      <ChevronRight size={16} aria-hidden="true" className={`text-ink-3 transition-transform ${expanded ? "rotate-90" : ""}`} />
                    </button>
                    {/* The name opens the page of the link. */}
                    <Link className="money-link" to={linkPagePath(link)} onClick={(event) => event.stopPropagation()}>{link.name ?? `Ссылка ${link.linkRef}`}</Link>
                  </span>
                  <span className="cell-sub block pl-6">{kindLine(link)}</span>
                </td>
                <td className="status-col"><StateCell link={link} /></td>
                <td className="ui-table__num">{formatCount(link.clicks)}</td>
                <td className="ui-table__num">{fans.value}<Sub>{fans.metric}</Sub></td>
                <td className="ui-table__num"><HubCell link={link} /></td>
                <td><ChannelCell link={link} /></td>
              </tr>
              {expanded && (
                <tr>
                  <td colSpan={6} className="bg-hover-soft pl-12"><LinkDetails link={link} now={now} /></td>
                </tr>
              )}
            </Fragment>;
          })}
        </tbody>
      </table>
    </div>
    <ul className="divide-y divide-line-soft @min-[896px]:hidden" data-of-links="list">
      {links.map((link) => {
        const fans = fansView(link);
        return <li key={keyOf(link)} data-of-link={link.linkRef} className="px-(--hub-pad) py-4">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <Link className="money-link font-medium" to={linkPagePath(link)}>{link.name ?? `Ссылка ${link.linkRef}`}</Link>
              <Sub>{kindLine(link)}</Sub>
            </div>
            <div className="shrink-0 text-right"><StateCell link={link} /></div>
          </div>
          <dl className="of-link-card-grid">
            <div><dt>Клики</dt><dd>{formatCount(link.clicks)}</dd></div>
            <div><dt>Фаны</dt><dd>{fans.value}<Sub>{fans.metric}</Sub></dd></div>
            <div><dt>Доход по Hub</dt><dd><HubCell link={link} /></dd></div>
            <div><dt>Канал</dt><dd><ChannelCell link={link} /></dd></div>
          </dl>
          <Disclosure summary="Подробнее"><LinkDetails link={link} now={now} /></Disclosure>
        </li>;
      })}
    </ul>
  </div>;
}
