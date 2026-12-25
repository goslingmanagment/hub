import { Suspense, useLayoutEffect, useRef } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { ArrowUpRight } from "lucide-react";
import { routerPath } from "@/lib/hubEdition";
import { rememberTraffic } from "@/lib/trafficNavigation";
import { useDashboardShell } from "@/components/layout/DashboardShellContext";
import { NoAnswerPanel } from "@/components/shared/StatusPanel";
import { TableSkeleton } from "@/components/shared/TableSkeleton";
import { SectionTabs } from "@/components/ui/SectionTabs";
import { named } from "@/routes/screens/shared";
import { ModelDirectory } from "./ModelDirectory";
import { OnlyFansTraffic } from "./OnlyFansTraffic";
import { FanslyTraffic } from "./FanslyTraffic";
import { Empty } from "./elements";
import { useRestore } from "./useRestore";
import {
  DIRECTORY, directoryHref, groupPages, supported, target, type Patch,
} from "./directory";
import "./reports.css";
import "./directory.css";
import "./page-report.css";

const TrafficSourcesPage = named(() => import("../TrafficSourcesPage"), "TrafficSourcesPage");
const ALL = DIRECTORY + "?all=1";

export function TrafficDirectory() {
  const { pages, pageCatalogState, retryPageCatalog } = useDashboardShell();
  const { search } = useLocation();
  const navigate = useNavigate();
  const params = new URLSearchParams(search);
  const scope = params.get("scope");
  const all = params.has("all") && !scope;
  const models = groupPages(pages);
  const selected = pages.find((item) => item.label === scope && supported(item)) ?? null;
  const previous = useRef<string | null>(null);
  const container = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (pageCatalogState !== "ready") return;
    const label = selected?.label ?? null;
    const last = previous.current;
    previous.current = label;
    const row = container.current?.querySelector<HTMLAnchorElement>(".tc-account[aria-current]");
    if (label && row) {
      // The sticky link can already be pinned after switching accounts.
      // Its wrapper still marks the actual beginning of the report.
      row.closest(".tc-choice")?.scrollIntoView({ block: "start" });
    } else if (last && !label) {
      if (document.activeElement?.closest(".tc-filters")) return;
      const match = container.current?.querySelector<HTMLAnchorElement>(`.tc-account[data-page="${CSS.escape(last)}"]`);
      if (match) {
        match.focus({ preventScroll: true });
        match.scrollIntoView({ block: "nearest" });
      } else window.scrollTo({ top: 0, behavior: "instant" });
    } else {
      window.scrollTo({ top: 0, behavior: "instant" });
    }
  }, [selected?.label, pageCatalogState]);
  useRestore("directory", !scope);

  function update(patch: Patch) {
    navigate(target(new URLSearchParams(window.location.search), patch), { replace: true, preventScrollReset: true });
  }
  const report = selected && (
    <div key={selected.label} className="tc-report" id="tc-report">
      {selected.platform === "fansly"
        ? <FanslyTraffic account={selected} params={params} update={update} />
        : <OnlyFansTraffic account={selected} params={params} update={update} />}
      <div className="tc-more">
        {selected.platform === "fansly" && (
          <Link to={`/stats?page=${encodeURIComponent(selected.label)}`}>
            Статистика Fansly<ArrowUpRight size={14} aria-hidden />
          </Link>
        )}
        <Link to={`/traffic/promo?page=${encodeURIComponent(selected.label)}`}>
          Продвижение · {selected.label}<ArrowUpRight size={14} aria-hidden />
        </Link>
        <Link to="/traffic">Сводка агентства<ArrowUpRight size={14} aria-hidden /></Link>
      </div>
    </div>
  );
  return (
    <div onClickCapture={(event) => {
      const anchor = event.target instanceof Element ? event.target.closest("a") : null;
      if (anchor?.origin !== window.location.origin) return;
      const path = routerPath(anchor.pathname);
      if (path !== DIRECTORY && path.startsWith("/traffic")) rememberTraffic(search);
    }}>
      <SectionTabs sub label="Источники" current={all ? ALL : DIRECTORY}
        items={[{ to: DIRECTORY, label: "По страницам" }, { to: ALL, label: "Все источники" }]} />
      {all ? <Suspense fallback={<TableSkeleton rows={8} columns={3} />}><TrafficSourcesPage /></Suspense> : (
        <div className="tc-shell" ref={container}>
          {pageCatalogState === "loading" ? <TableSkeleton rows={5} columns={3} />
            : pageCatalogState === "error" ? <NoAnswerPanel retry={retryPageCatalog} />
            : !models.length ? <div className="card"><Empty title="Нет доступных страниц" /></div>
            : <>
              {scope && !selected && <div className="tr-message">
                <span>Для этой страницы нет статистики трафика. Выберите другую страницу.</span>
                <Link to={directoryHref(params)}>Закрыть</Link>
              </div>}
              <ModelDirectory models={models} selected={selected} params={params} update={update}>
                {report}
              </ModelDirectory>
            </>}
        </div>
      )}
    </div>
  );
}
