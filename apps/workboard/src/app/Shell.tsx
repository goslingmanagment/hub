import { Suspense, useMemo, useState, type ReactNode } from "react";
import { Navigate, Outlet, useLocation, useMatches, useNavigate, useNavigation, type UIMatch } from "react-router";
import { ErrorState, Skeleton } from "@agency_hub_core/ui";
import { PlaceFrame, PlaceOutline } from "@agency_hub_core/ui/components/Place";
import { crossHref, productLinks, productName } from "@agency_hub_core/ui/place";
import { menuItemAt, productMenu, type MenuItem } from "@agency_hub_core/ui/screens";
import { NO_SILENT_SIGNIN } from "@agency_hub_core/ui/sites";
import { kernel, queryClient, signInHref } from "@/shared/hub";
import { carryParams } from "@/shared/links";
import { forgetMenu, navWaiting, useMenuHolds, useWorkboardNav } from "@/shared/nav";
import { boardHome } from "@/shared/start";
import { useMe } from "@/shared/useMe";
import { RestoredPeriod, useRestoredPeriod } from "@/shared/usePeriod";
import { useScrollMemory } from "@/shared/scroll";
import { ErrorBoundary } from "./ErrorBoundary.js";
import { useLiveBridge } from "./useLiveBridge.js";
import { useNavPrefetch } from "./navPrefetch.js";
import { useScreensAhead } from "./screenCode.js";
import { WorkboardPalette } from "./Palette.js";
import type { ScreenHandle } from "./routes.js";
import { PRODUCT_BASE, studio, previewId, routerBase } from "./edition.js";
import { PreviewBar, PreviewFoot } from "./Preview.js";
import { BoardBar, EditionSwitch } from "./EditionSwitch.js";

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

/** The frame while nobody is known yet (AuthGate): its places, the bar over the screen included, so nothing moves when they fill. */
export function FrameOutline() {
  return (
    <div className="wb-frame">
      <PlaceOutline brand={productName("workboard")}>
        {studio && previewId === null && <div className="wb-boardbar"><div /></div>}
        <main className="wb-main"><ScreenFallback /></main>
      </PlaceOutline>
    </div>
  );
}

/**
 * Workboard's frame, every role's (products plan §2.3): the product's frame of packages/ui (Place.tsx) with
 * Workboard's name, its clay accent and its menu from the one table — the role changes what is in the menu, not the
 * frame. The name opens the switcher when the person has more than one product (`me.products`). Workboard's items
 * keep the period and the page of this screen. The new board also offers keyboard search to chatters.
 */
function WorkboardFrame({ children }: { children: ReactNode }) {
  const me = useMe();
  const { user, role, accountRole } = me;
  const location = useLocation();
  const navigate = useNavigate();
  // Where the person is going, while the next screen's code is on its way: the menu answers the press itself, the bar over
  // the screen still speaks of the one that is there. The router's address of it has the app's base path in front.
  const going = useNavigation().location?.pathname.slice(routerBase.length);
  const [searchOpen, setSearchOpen] = useState(false);
  // The menu's one read: «Начало» is listed while a newcomer has a step open (the address still opens it), «Обучение» while
  // the viewer has a page there, «Возврат фанов» while they have a source or (the new board) a page of «Пульс».
  const nav = useWorkboardNav();
  const holds = useMenuHolds(nav);
  const hasSources = me.canReactivate && !!holds?.sources;
  const reactivation = hasSources || (studio && me.canReactivate && !!holds?.pulsePages);
  // «Деньги»: the agency owner's always (not the test team's: it has no money); anyone else's only while their right
  // «видит свои деньги» is on.
  const money = me.fullOwner || (!me.isOwner && me.ownMoney);
  const newcomer = holds?.newcomer === true;
  const learn = holds?.learn === true;
  const menu = useMemo(() => role === null ? { upper: [], lower: [] }
    : productMenu("workboard", role, { newcomer, leads: me.leadsTeam, reactivation, money, learn }),
  [role, newcomer, me.leadsTeam, reactivation, money, learn]);
  const waiting = navWaiting(nav);
  const own = carryParams(location.search).toString();
  const origin = window.location.origin;
  const hrefOf = (item: MenuItem) => (item.app === "workboard" ? `${item.to}${own ? `?${own}` : ""}` : crossHref(item.app, item.to, origin));
  const current = useMemo(() => menuItemAt(PRODUCT_BASE + location.pathname), [location.pathname]);
  const lit = useMemo(() => menuItemAt(PRODUCT_BASE + (going ?? location.pathname)), [going, location.pathname]);
  const intentOf = useNavPrefetch(own, role !== null && role !== "chatter", lit);
  useScreensAhead([...menu.upper, ...menu.lower]);
  if (!user || role === null) return null;
  const chatter = role === "chatter";
  const preview = previewId !== null;
  const edition = { hasSources, canPreview: studio && me.fullOwner };
  return (
    // The chatter's phone rules of the screens (app.css `[data-part="chatter"]`) hang on this wrapper.
    <div className="wb-frame" data-part={chatter ? "chatter" : undefined}>
      <RouteProgress />
      {searchOpen && <WorkboardPalette role={role} onClose={() => setSearchOpen(false)} />}
      <PlaceFrame
        here={{ app: "workboard", basename: PRODUCT_BASE }}
        brand={productName("workboard")}
        home={PRODUCT_BASE + (boardHome(role, nav) ?? "/")}
        products={preview ? [] : productLinks(me.data?.products, "workboard", origin)}
        search={!chatter || studio}
        {...(studio && { groupStarts: ["fans", "money"], searchLabel: "Поиск", dock: ["today", "waiting", "shifts"] })}
        tools={preview ? <PreviewFoot /> : <EditionSwitch {...edition} />}
        menu={menu}
        current={lit}
        hrefOf={hrefOf}
        intentOf={intentOf}
        counts={{ waiting }}
        account={preview ? null : { name: nav.data?.ownName ?? user.username, role: accountRole, signOut, onAccount: () => navigate("/account") }}
        searchOpen={searchOpen}
        setSearchOpen={setSearchOpen}
      >
        {preview ? <PreviewBar /> : studio && <BoardBar role={role} sectionId={current} {...edition} />}
        {children}
      </PlaceFrame>
    </div>
  );
}

/** Signed out: the sign-in page does not ask the other name (no silent sign-back-in). */
function signOut() {
  void kernel.logout().catch(() => undefined).finally(() => {
    queryClient.clear();
    forgetMenu();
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
  useLiveBridge(screenKey);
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
