import { Link, useSearchParams } from "react-router";
import { ArrowRight, UsersRound, UserRoundCheck } from "lucide-react";
import type { OverviewRevenueResponse } from "@agency_hub_core/contracts";
import { MoneyDelta } from "@agency_hub_core/ui/console/Delta";
import { Stat } from "@agency_hub_core/ui/console/StatGrid";
import { ALL_PAGES_PARAM } from "@agency_hub_core/ui/console/pageParam";
import { scopedTraffic } from "@/lib/trafficNavigation";
import { Initials } from "@/components/ui/Initials";
import { FreeAudienceLink, PaidSubscribersLink } from "./PageSources";
import type { OfapiStatus } from "@agency_hub_core/ui/console/statusWords";
import { buildPageCollectionRoute, buildPageSectionRoute } from "@/lib/navigation";
import type { PeriodOption } from "@agency_hub_core/ui/console/periodStore";
import { biggestMovers, type PageRow, type RevenuePage } from "./presentation.js";

/** Select the page below the agency chart without changing the remembered page filter. */
export function Movers({ report, period }: { report: OverviewRevenueResponse; period: PeriodOption }) {
  const [search] = useSearchParams();
  const { growth, decline } = biggestMovers(report.pages);

  function mover(page: RevenuePage | undefined, full: string, short: string, empty: string) {
    const label = <><span className="home-long">{full}</span><span className="home-short">{short}</span></>;
    if (!report.comparison || !page) {
      return <Stat label={label} value="—" meta={report.comparison ? empty : "Нет сравнения"} />;
    }
    const next = new URLSearchParams(search);
    const chart = `page:${page.pageLabel}`;
    next.set("period", period);
    next.set("page", ALL_PAGES_PARAM);
    next.set("chart", chart);
    const available = page.status !== "deleted";
    return (
      <Stat
        label={label}
        value={<span className="summary-page" data-selected={search.get("chart") === chart}
          title={available ? `Открыть график ${page.pageLabel}` : undefined}>{page.pageLabel}</span>}
        meta={<MoneyDelta mills={page.deltaNetMills} pct={page.deltaPct} />}
        {...(available ? { to: `?${next}#model-charts` } : {})}
      />
    );
  }

  return (
    <>
      {mover(growth, "Больше всего выросла", "Наибольший рост", "Роста нет")}
      {mover(decline, "Больше всего снизилась", "Наибольший спад", "Снижения нет")}
    </>
  );
}

export function PageSummary({ page, backTo, ofapi, period }: { page: PageRow; backTo: string; ofapi: OfapiStatus; period: PeriodOption }) {
  const fansly = (page.platform ?? page.catalog?.platform) === "fansly";
  const name = page.modelName ?? page.pageLabel;
  return (
    <aside className="card home-audience">
      <div className="home-identity"><Initials name={name} />
        <div><h2 className="card-title">{name}</h2><span>{page.pageLabel} · {fansly ? "Fansly" : "OnlyFans"}</span></div>
      </div>
      <div className="home-audience-metric"><UserRoundCheck size={18} />Платные <b><PaidSubscribersLink page={page} backTo={backTo} ofapi={ofapi} /></b></div>
      <div className="home-audience-metric"><UsersRound size={18} />{fansly ? "Фолловеры" : "Бесплатные"} <b><FreeAudienceLink page={page} backTo={backTo} ofapi={ofapi} /></b></div>
      {page.status !== "deleted" && (
        <div className="home-shortcuts">
          {(fansly || (page.platform ?? page.catalog?.platform) === "onlyfans") && (
            <Link to={scopedTraffic("/traffic/sources", page.pageLabel)}>Трафик страницы <ArrowRight size={14} /></Link>
          )}
          {fansly && <Link to={`/stats?${new URLSearchParams({ page: page.pageLabel })}`}>Статистика Fansly <ArrowRight size={14} /></Link>}
          <Link to={buildPageSectionRoute(page.pageLabel, "promo")}>Продвижение <ArrowRight size={14} /></Link>
          <Link to={buildPageCollectionRoute(page.pageLabel)}>Сбор данных <ArrowRight size={14} /></Link>
        </div>
      )}
      <Link to={`/?period=${period}&page=all`} className="link">Все страницы <ArrowRight size={14} /></Link>
    </aside>
  );
}
