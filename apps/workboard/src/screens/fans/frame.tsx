import { Fragment, useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { RotateCw } from "lucide-react";
import { useSearchParams } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { Skeleton, Spinner, Tabs } from "@agency_hub_core/ui";
import { SaleChainTrigger } from "@agency_hub_core/ui/components/SaleChain";
import { useHalfMinute } from "@agency_hub_core/ui/components/ticker";
import { ofapiConfigQuery, ofapiStatusOf } from "@agency_hub_core/ui/console/ofapiStatus";
import { PeriodControl, PeriodMissingNote } from "@agency_hub_core/ui/console/PeriodControl";
import type { OfapiStatus } from "@agency_hub_core/ui/console/statusWords";
import { useScreenRow } from "@agency_hub_core/ui/console/useScreenRow";
import { formatAgo, formatTimeOfDay } from "@agency_hub_core/ui/format";
import { pageFilterOf, type Screen } from "@agency_hub_core/ui/screens";
import { fanPagesQuery } from "@/shared/reads";
import { kernel } from "@/shared/hub";
import type { BackTarget } from "@/shared/links";
import { PageFilter } from "@/shared/PageFilter";
import { ScreenHeader } from "@/shared/ScreenHeader";
import { usePageFilter as useAddressPage } from "@/shared/usePageFilter";
import { useMe } from "@/shared/useMe";
import "@agency_hub_core/ui/styles/console.css";
import "@agency_hub_core/ui/styles/console-pages.css";
import "./fans.css";

/**
 * Workboard's frame for «Фаны» (products package M): the screens moved from the console as they were, and read what
 * the console's frame gave them — the page filter, the page catalog, the header — from here. The pages listed are the
 * ones whose fans the viewer reads (`fanPages`: the pages of their teams, Hub decides); the period is the console's
 * (`?period=`, the options of the screen's row in packages/ui/src/screens.ts).
 */

/** The pages whose fans the viewer reads. */
export function useFanPages() {
  return useQuery(fanPagesQuery());
}

type CatalogPage = NonNullable<ReturnType<typeof useFanPages>["data"]>[number];

/** The console's shell context, as the moved screens ask it. */
export function useDashboardShell() {
  const pages = useFanPages();
  const list = useMemo(() => pages.data ?? [], [pages.data]);
  const findPageByLabel = useCallback(
    (label: string | undefined): CatalogPage | null => (label ? list.find((page) => page.label === label) ?? null : null),
    [list],
  );
  return {
    pages: list,
    findPageByLabel,
    pageCatalogState: pages.isLoading ? "loading" as const : pages.isError ? "error" as const : "ready" as const,
    retryPageCatalog: () => void pages.refetch(),
  };
}

/** The page filter as the moved screens read it: `?page=` when it is a page of the viewer's list. */
export function usePageFilter() {
  const { page: asked, setPage } = useAddressPage();
  const { pages, pageCatalogState } = useDashboardShell();
  const item = asked ? pages.find((page) => page.label === asked) ?? null : null;
  // While the list is read, the address is taken at its word; a label the list does not have is every page.
  const page = pageCatalogState === "loading" ? asked : item?.label ?? null;
  return {
    page,
    item: item ? { label: item.label, platform: item.platform, modelName: item.modelName, username: item.username } : null,
    select: setPage,
  };
}

/** The page named by the address (`?page=`), for a screen of one page. */
export function useRoutePageLabel(): string | undefined {
  return usePageFilter().page ?? undefined;
}

const FAN_TABS = [
  { to: "/fans", label: "Платящие", ids: ["fans", "fan", "fan-any-page"] },
  { to: "/fans/by-spend", label: "По сумме трат", ids: ["fans-by-spend", "fans-by-spend-list"] },
  { to: "/fans/subscribers", label: "Подписчики", ids: ["fans-subscribers"] },
  { to: "/fans/followers", label: "Фолловеры", ids: ["fans-followers"] },
  { to: "/fans/gone", label: "Ушли", ids: ["fans-gone"] },
] as const;

/** The tabs of «Фаны», carrying the page. */
export function FansTabs() {
  const [search] = useSearchParams();
  const page = search.get("page");
  const query = page ? `?${new URLSearchParams({ page }).toString()}` : "";
  return <Tabs label="Фаны" items={FAN_TABS.map((tab) => ({ to: { pathname: tab.to, search: query }, label: tab.label, end: tab.to === "/fans" }))} />;
}

/** How old Hub's own copy of a list is. The words are the button; «Обновляем…» answers a press alone. */
export interface PageFreshness {
  at: string;
  onRefresh: () => void;
  refreshing: boolean;
}

function CopyAge({ at, onRefresh, refreshing }: PageFreshness) {
  const now = useHalfMinute(true);
  const [pressed, setPressed] = useState(false);
  // The read the press began, or joined, is over.
  useEffect(() => (refreshing ? () => setPressed(false) : undefined), [refreshing]);
  const busy = pressed && refreshing;
  const taken = Date.parse(at);
  const press = () => {
    setPressed(true);
    onRefresh();
  };
  return (
    <button type="button" className="wb-fresh" onClick={press} disabled={busy} title="Обновить сейчас">
      {busy ? <Spinner /> : <RotateCw size={14} strokeWidth={1.75} aria-hidden />}
      {busy ? "Обновляем…" : `Обновлено в ${formatTimeOfDay(taken)}, ${formatAgo(taken, Math.max(now, taken))}`}
    </button>
  );
}

/** Each branch renders one header. Removing a temporary second header after scroll restoration moves the list. */
export function FansFrame({ children }: { children: ReactNode }) {
  return <div className="console-kit">{children}</div>;
}

/** The list or card title, period and page filter, freshness and the lists' tabs. */
export function PageHeader({ title, description, actions, window, fresh, back }: {
  title?: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  titleId?: string;
  window?: ReactNode;
  fresh?: PageFreshness | undefined;
  /** «←» of a deep screen, before the title as on every other deep screen (the fan's card: back to its list). */
  back?: BackTarget | undefined;
}) {
  const screen = useScreenRow();
  const { pages } = useDashboardShell();
  const { page: pageOf } = usePageFilter();
  const mode = screen ? pageFilterOf(screen).mode : "none";
  const card = screen?.id === "fan" || screen?.id === "fan-any-page";
  const filter = mode === "none" ? false : <PageFilter pages={onPlatforms(pages, screen)} everyPage={mode !== "one"} />;
  const backTarget = back ?? (screen?.id === "fans-by-spend-list" ? { to: `/fans/by-spend${pageQuery(pageOf)}`, label: "По сумме трат" } : null);
  // The line stands before its dates and «Обновлено …» are known (a no-break space): the tabs do not move when they come.
  const meta = description !== undefined || window !== undefined
    ? <span className="fan-header-meta">{description}{description && window ? " · " : null}<PeriodMissingNote />{window}</span>
    : card ? undefined : "\u00a0";
  return (
    <ScreenHeader
      title={title ?? screen?.title ?? "Фаны"}
      {...(typeof title !== "string" && screen ? { documentTitle: screen.title } : {})}
      actions={<>{actions}{screen?.period ? <PeriodControl /> : null}</>}
      pageFilter={filter}
      {...(meta !== undefined ? { meta } : {})}
      {...(fresh ? { aside: <CopyAge {...fresh} /> } : {})}
      {...(card || screen?.id === "fans-by-spend-list" ? {} : { tabs: <FansTabs /> })}
      {...(backTarget ? { back: backTarget } : {})}
    />
  );
}

function pageQuery(page: string | null): string {
  return page ? `?${new URLSearchParams({ page }).toString()}` : "";
}

/** The pages a screen of some platforms lists (Фолловеры: Fansly's). */
function onPlatforms(pages: readonly CatalogPage[], screen: Screen | null): CatalogPage[] {
  const platforms = screen?.platforms as readonly string[] | undefined;
  return platforms ? pages.filter((page) => platforms.includes(page.platform)) : [...pages];
}

/** A screen of one page opened without one: its header and the pick. */
export function OnePageGate({ children }: { children: ReactNode }) {
  const screen = useScreenRow();
  const { page } = usePageFilter();
  const { pages, pageCatalogState } = useDashboardShell();
  // A one-page list starts anew when its page changes: no row, panel or draft of another page survives.
  if (!screen || pageFilterOf(screen).mode !== "one") return <>{children}</>;
  if (page) return <Fragment key={page}>{children}</Fragment>;
  const offered = onPlatforms(pages, screen);
  return (
    <>
      {/* An empty meta line keeps the tabs where they stand once a page is chosen: no jump on the main path. */}
      <PageHeader description={" "} />
      {pageCatalogState === "loading"
        ? <Skeleton width={320} />
        : (
          // The same chooser as the header's, where the eye already is: no sentence sending the hand to the far corner.
          <div className="empty">
            <p className="empty-title">{offered.length === 0 ? (screen.platformsNote ?? "Нет страниц.") : "Этот список ведётся по одной странице"}</p>
            {offered.length > 0 && <div className="empty-actions"><PageFilter pages={offered} everyPage={false} /></div>}
          </div>
        )}
    </>
  );
}

/** A screen still loading. */
export function ScreenFallback() {
  return <div className="p-6"><Skeleton width={320} /></div>;
}

/** The viewer's flag of the OnlyFans API: the owner's alone is known; nothing is claimed for anyone else. */
export function useViewerOfapi(): { role: "owner" | "team_lead"; ofapi: OfapiStatus } {
  const { role } = useMe();
  const config = useQuery(ofapiConfigQuery(kernel, role));
  return { role: role === "owner" ? "owner" : "team_lead", ofapi: role === "owner" ? ofapiStatusOf(config.data) : "unknown" };
}

export { OfapiOffNotice } from "@agency_hub_core/ui/console/OfapiOffNotice";

/** Цепочка продажи from a fan's operation: the shared component on Workboard's client. */
export function ChainMoney({ pageLabel, transactionRef, children }: { pageLabel: string; transactionRef: string; children: ReactNode }) {
  return (
    <SaleChainTrigger key={`${pageLabel}:${transactionRef}`} load={(signal) => kernel.saleChain({ query: { pageLabel, transactionRef } }, { signal })} align="end">
      {children}
    </SaleChainTrigger>
  );
}

/** Who is looking, as the moved screens asked the console (`useAuthMe`). */
export function useAuthMe() {
  const me = useMe();
  return { data: me.user ? { user: me.user } : undefined };
}
