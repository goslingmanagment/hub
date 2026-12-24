import { Link } from "react-router";
import { ArrowDownRight, ArrowUpRight, ArrowRight, UsersRound, UserRoundCheck } from "lucide-react";
import type { OverviewRevenueResponse } from "@agency_hub_core/contracts";
import { formatSignedMills } from "@/lib/format";
import { scopedTraffic } from "@/lib/trafficNavigation";
import { Initials } from "@/components/ui/Initials";
import { FreeAudienceLink, PaidSubscribersLink } from "./PageSources";
import type { OfapiStatus } from "@/lib/statusWords";
import { buildPageRoute, buildPageCollectionRoute, buildPageSectionRoute } from "@/lib/navigation";
import type { PeriodOption } from "@/stores/periodStore";
import { biggestMovers, type PageRow } from "./presentation.js";

/** Only show real changes. A day without a decline doesn't need a vacant tile. */
export function Movers({ report, period }: { report: OverviewRevenueResponse; period: PeriodOption }) {
  if (!report.comparison || period === "today") return null;
  const { growth, decline } = biggestMovers(report.pages);
  if (!growth && !decline) return null;
  return (
    <div className="home-movers">
      {([growth, decline] as const).map((page, index) => {
        if (!page || page.deltaNetMills == null) return null;
        const Icon = index === 0 ? ArrowUpRight : ArrowDownRight;
        const label = index === 0 ? "Самый большой рост" : "Самое большое снижение";
        return (
          <Link to={buildPageRoute(page.pageLabel, { period })} key={page.pageId} data-move={index} title={label}>
            <Icon size={16} aria-hidden />
            <span className="sr-only">{label}</span>
            <span>{page.pageLabel}</span> <b>{formatSignedMills(page.deltaNetMills)}</b>
          </Link>
        );
      })}
    </div>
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
