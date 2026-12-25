import { Fragment, useEffect, useState, type ReactNode } from "react";
import { RotateCw } from "lucide-react";
import { useSearchParams } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { EmptyState, ErrorState, ScreenPeriodControl, Skeleton, Spinner, Tabs, usePeriodMissing } from "@agency_hub_core/ui";
import { SaleChainTrigger } from "@agency_hub_core/ui/components/SaleChain";
import { useHalfMinute } from "@agency_hub_core/ui/components/ticker";
import { ofapiConfigQuery, ofapiStatusOf } from "@agency_hub_core/ui/ofapiStatus";
import type { OfapiStatus } from "@agency_hub_core/ui/statusWords";
import { useScreenRow } from "@agency_hub_core/ui/useScreenRow";
import { formatAgo, formatTimeOfDay } from "@agency_hub_core/look/format";
import { pageFilterOf, type Screen } from "@agency_hub_core/ui/screens";
import { fanPagesQuery } from "@/shared/reads";
import { kernel } from "@/shared/hub";
import type { BackTarget } from "@/shared/links";
import { PageFilter } from "@/shared/PageFilter";
import { ScreenHeader } from "@/shared/ScreenHeader";
import { usePageFilter } from "@/shared/usePageFilter";
import { useMe } from "@/shared/useMe";
import "./fans.css";

/**
 * What every screen of «Фаны» stands in: the header with the tabs, the page filter and the period. The pages listed are
 * the ones whose fans the viewer reads (`fanPages`: the pages of their teams, Hub decides); the period is `?period=`,
 * its options in the screen's row of packages/ui/src/screens.ts.
 */

/** The pages whose fans the viewer reads. */
export function useFanPages() {
  return useQuery(fanPagesQuery());
}

type CatalogPage = NonNullable<ReturnType<typeof useFanPages>["data"]>[number];

/** `?page=` when it is one of the viewer's pages: its label and its row in their list. */
export function useFanPage() {
  const { page: asked, setPage } = usePageFilter();
  const pages = useFanPages();
  const item = pages.data?.find((page) => page.label === asked) ?? null;
  // While the list is read, the address is taken at its word; a label the list does not have is every page.
  return { page: pages.isLoading ? asked : item?.label ?? null, item, setPage };
}

const FAN_TABS = [
  { to: "/fans", label: "Платящие" },
  { to: "/fans/by-spend", label: "По сумме трат" },
  { to: "/fans/subscribers", label: "Подписчики" },
  { to: "/fans/followers", label: "Фолловеры" },
  { to: "/fans/gone", label: "Ушли" },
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

/**
 * The list or card title, period and page filter, freshness and the lists' tabs. Each branch of a screen draws one: a
 * second header taken away after the scroll is restored moves the list.
 */
export function PageHeader({ title, description, actions, window, fresh, back }: {
  title?: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  window?: ReactNode;
  fresh?: PageFreshness | undefined;
  /** «←» of a deep screen, before the title as on every other deep screen (the fan's card: back to its list). */
  back?: BackTarget | undefined;
}) {
  const screen = useScreenRow();
  const pages = useFanPages().data ?? [];
  const { page } = useFanPage();
  const missing = usePeriodMissing();
  const mode = screen ? pageFilterOf(screen).mode : "none";
  const card = screen?.id === "fan" || screen?.id === "fan-any-page";
  const filter = mode === "none" ? false : <PageFilter pages={onPlatforms(pages, screen)} everyPage={mode !== "one"} />;
  const backTarget = back ?? (screen?.id === "fans-by-spend-list" ? { to: `/fans/by-spend${pageQuery(page)}`, label: "По сумме трат" } : null);
  // The line stands before its dates and «Обновлено …» are known (a no-break space): the tabs do not move when they come.
  const meta = description || window || missing
    ? <>{description}{description && window ? " · " : null}{missing}{window}</>
    : card ? undefined : "\u00a0";
  return (
    <ScreenHeader
      title={title ?? screen?.title ?? "Фаны"}
      {...(typeof title !== "string" && screen ? { documentTitle: screen.title } : {})}
      actions={<>{actions}<ScreenPeriodControl className="fan-period" /></>}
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
  const { page } = useFanPage();
  const pages = useFanPages();
  // A one-page list starts anew when its page changes: no row, panel or draft of another page survives.
  if (!screen || pageFilterOf(screen).mode !== "one") return <>{children}</>;
  if (page) return <Fragment key={page}>{children}</Fragment>;
  const offered = onPlatforms(pages.data ?? [], screen);
  return (
    <>
      <PageHeader />
      <div className="wb-content">
        {pages.isLoading ? <Skeleton width={320} />
          : pages.isError ? <ErrorState onRetry={pages.refetch} />
          : offered.length === 0 ? <EmptyState title={screen.platformsNote ?? "Нет страниц."} />
          // The same chooser as the header's, where the eye already is: no sentence sending the hand to the far corner.
          : <EmptyState title="Этот список ведётся по одной странице" action={<PageFilter pages={offered} everyPage={false} />} />}
      </div>
    </>
  );
}

/** The viewer's flag of the OnlyFans API: the owner's alone is known; nothing is claimed for anyone else. */
export function useViewerOfapi(): OfapiStatus {
  const { role, isOwner } = useMe();
  const config = useQuery(ofapiConfigQuery(kernel, role));
  return isOwner ? ofapiStatusOf(config.data) : "unknown";
}

/** Цепочка продажи from a fan's operation: the shared component on Workboard's client. */
export function ChainMoney({ pageLabel, transactionRef, children }: { pageLabel: string; transactionRef: string; children: ReactNode }) {
  return (
    <SaleChainTrigger key={`${pageLabel}:${transactionRef}`} load={(signal) => kernel.saleChain({ query: { pageLabel, transactionRef } }, { signal })} align="end">
      {children}
    </SaleChainTrigger>
  );
}
