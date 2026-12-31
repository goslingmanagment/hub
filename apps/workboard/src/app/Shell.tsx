import { Suspense, useMemo, useState, type ReactNode } from "react";
import { Navigate, Outlet, useLocation, useMatches, useNavigate, useNavigation, type UIMatch } from "react-router";
import { ErrorState, Skeleton } from "@agency_hub_core/ui";
import { PlaceFrame, PlaceOutline, type PlaceFold } from "@agency_hub_core/ui/components/Place";
import { crossHref, productLinks, productName } from "@agency_hub_core/ui/place";
import { menuItemAt, productMenu, type MenuItem } from "@agency_hub_core/ui/screens";
import { NO_SILENT_SIGNIN } from "@agency_hub_core/ui/sites";
import { kernel, queryClient, signInHref } from "@/shared/hub";
import { carryParams } from "@/shared/links";
import { navWaiting, useHomeAhead, useWorkboardNav } from "@/shared/nav";
import { useNewBuild } from "@/shared/newBuild";
import { boardHome } from "@/shared/start";
import { eraseKeptRows } from "@/shared/rows/keep";
import { RowsNote } from "@/shared/rows/RowsNote";
import { useMe } from "@/shared/useMe";
import { RestoredPeriod, useRestoredPeriod } from "@/shared/usePeriod";
import { useScrollMemory } from "@/shared/scroll";
import { ErrorBoundary } from "./ErrorBoundary.js";
import { useCodeAhead } from "./codeAhead.js";
import { WorkboardPalette } from "./Palette.js";
import type { ScreenHandle } from "./screenHandle.js";
import { PRODUCT_BASE, previewId, routerBase } from "./document.js";
import { PreviewBar, PreviewFoot } from "./Preview.js";
import { BoardBar } from "./BoardBar.js";
import { MenuTools } from "./MenuTools.js";

/**
 * What makes a new instance of the screen: its route, and for a deep page the
 * object it shows (`handle.screenKey`, routes.tsx). Tabs of one card or one
 * screen keep the screen — and its state — mounted.
 */
function useScreenKey(): string {
  const matches = useMatches() as UIMatch<unknown, ScreenHandle | undefined>[];
  const leaf = matches.at(-1);
  if (!leaf) return "";
  return `${leaf.id}:${leaf.handle?.screenKey?.(leaf.params) ?? ""}`;
}

/** A slow lazy import keeps the previous screen usable. Avoid flashing a loader on fast or same-page changes. */
function RouteProgress() {
  const navigation = useNavigation();
  if (!navigation.location || navigation.location.pathname === window.location.pathname) return null;
  return <div className="wb-route-progress" aria-hidden />;
}

/** A screen's place while its code loads: the header's height and a sheet. */
export function ScreenFallback() {
  return (
    <div className="wb-fallback" aria-busy>
      <Skeleton width={180} height={28} radius={6} />
      <Skeleton height={320} radius={12} />
    </div>
  );
}

/** Kept under its first name: another one would unfold the menu of everybody who folded it. A preview's menu does not fold. */
const FOLD: PlaceFold | undefined = previewId === null ? { key: "workboard-beta-compact" } : undefined;

/** The frame while nobody is known yet (AuthGate): its places, the bar over the screen included, so nothing moves when they fill. */
export function FrameOutline() {
  return (
    <div className="wb-frame">
      <PlaceOutline brand={productName("workboard")} fold={FOLD}>
        {previewId === null && <div className="wb-boardbar"><div /></div>}
        <main className="wb-main"><ScreenFallback /></main>
      </PlaceOutline>
    </div>
  );
}

/** The menu's sections that begin a group, and a phone's own row of the menu. */
const GROUP_STARTS = ["fans", "money"];
const DOCK = ["today", "waiting", "shifts"];

/**
 * Workboard's frame, every role's (products plan §2.3): the product's frame of packages/ui (Place.tsx) with
 * Workboard's name, its clay accent and its menu from the one table — the role changes what is in the menu, not the
 * frame. The name opens the switcher when the person has more than one product (`me.products`). Workboard's items
 * keep the period and the page of this screen.
 */
function WorkboardFrame({ children }: { children: ReactNode }) {
  const me = useMe();
  const { user, role } = me;
  const location = useLocation();
  const navigate = useNavigate();
  // Where the person is going, while the next screen's code is on its way: the menu answers the press itself, the bar over
  // the screen still speaks of the one that is there. The router's address of it has the app's base path in front.
  const going = useNavigation().location?.pathname.slice(routerBase.length);
  const [searchOpen, setSearchOpen] = useState(false);
  // The menu's one read: «Начало» is listed while a newcomer has a step open (the address still opens it), «Обучение» while
  // the viewer has a page there, «Возврат фанов» while they have a source or a page of «Пульс».
  const nav = useWorkboardNav();
  const reactivation = me.canReactivate && (!!nav.data?.sources || !!nav.data?.pulsePages);
  // «Деньги»: the owner's always; anyone else's only while their right «видит свои деньги» is on.
  const money = me.isOwner || me.ownMoney;
  const newcomer = nav.data?.newcomer === true;
  const learn = nav.data?.learn === true;
  const menu = useMemo(() => role === null ? { upper: [], lower: [] }
    : productMenu("workboard", role, { newcomer, leads: me.leadsTeam, reactivation, money, learn }),
  [role, newcomer, me.leadsTeam, reactivation, money, learn]);
  const waiting = navWaiting(nav);
  const own = carryParams(location.search).toString();
  const origin = window.location.origin;
  const hrefOf = (item: MenuItem) => (item.app === "workboard" ? `${item.to}${own ? `?${own}` : ""}` : crossHref(item.app, item.to, origin));
  const current = useMemo(() => menuItemAt(PRODUCT_BASE + location.pathname), [location.pathname]);
  const lit = useMemo(() => menuItemAt(PRODUCT_BASE + (going ?? location.pathname)), [going, location.pathname]);
  useCodeAhead([...menu.upper, ...menu.lower], me.isOwner);
  useHomeAhead(role === "chatter" || role === "team_lead" ? user?.id : undefined, previewId);
  if (!user || role === null) return null;
  const preview = previewId !== null;
  return (
    // The chatter's phone rules of the screens (app.css `[data-part="chatter"]`) hang on this wrapper.
    <div className="wb-frame" data-part={role === "chatter" ? "chatter" : undefined}>
      <RouteProgress />
      {searchOpen && <WorkboardPalette role={role} onClose={() => setSearchOpen(false)} />}
      <PlaceFrame
        here={{ app: "workboard", basename: PRODUCT_BASE }}
        brand={productName("workboard")}
        home={PRODUCT_BASE + (boardHome(role, nav) ?? "/")}
        products={preview ? [] : productLinks(me.data?.products, "workboard", origin)}
        groupStarts={GROUP_STARTS}
        dock={DOCK}
        fold={FOLD}
        tools={preview ? <PreviewFoot /> : <MenuTools canPreview={me.isOwner} />}
        menu={menu}
        current={lit}
        hrefOf={hrefOf}
        counts={{ waiting }}
        account={preview ? null : { name: nav.data?.ownName ?? user.username, role, signOut, onAccount: () => navigate("/account") }}
        searchOpen={searchOpen}
        setSearchOpen={setSearchOpen}
      >
        {preview ? <PreviewBar /> : <BoardBar role={role} sectionId={current} canPreview={me.isOwner} />}
        {!preview && <RowsNote floating />}
        {children}
      </PlaceFrame>
    </div>
  );
}

/** Signed out: the sign-in page does not ask the other name (no silent sign-back-in). */
function signOut() {
  eraseKeptRows();
  void kernel.logout().catch(() => undefined).finally(() => {
    queryClient.clear();
    window.location.assign(`${signInHref(import.meta.env.BASE_URL)}&${NO_SILENT_SIGNIN.param}=${NO_SILENT_SIGNIN.value}`);
  });
}

/**
 * Workboard: its frame (the sidebar on the left, sticky, full height) and the
 * screen on the right using all the width there is. A broken screen keeps the frame.
 */
export function Shell() {
  const location = useLocation();
  // A bare address opens the period last used in this tab (D3); the address then says it — a chatter's too.
  const restored = useRestoredPeriod();
  // «←» comes back to the same place of the page; a new screen opens at its top (D16).
  useScrollMemory();
  const screenKey = useScreenKey();
  useNewBuild(screenKey);
  const main = (
    <main className="wb-main">
      <RestoredPeriod.Provider value={restored}>
        {restored !== null && (
          <Navigate replace to={{ pathname: location.pathname, search: restored.toString(), hash: location.hash }} state={location.state as unknown} />
        )}
        <ErrorBoundary key={screenKey} resetKey={location.pathname} fallback={<div className="wb-content"><ErrorState title="Не удалось открыть экран" onRetry={() => window.location.reload()}>Что-то сломалось в самом экране. Перезагрузка обычно помогает; данные в Hub не тронуты.</ErrorState></div>}>
          <Suspense fallback={<ScreenFallback />}>
            <Outlet />
          </Suspense>
        </ErrorBoundary>
      </RestoredPeriod.Provider>
    </main>
  );
  return <WorkboardFrame>{main}</WorkboardFrame>;
}
