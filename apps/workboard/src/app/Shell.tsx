import { Suspense, useState, type ReactNode } from "react";
import { Navigate, Outlet, useLocation, useMatches, useNavigate, type UIMatch } from "react-router";
import { ErrorState, Skeleton } from "@agency_hub_core/ui";
import { PlaceFrame } from "@agency_hub_core/ui/components/Place";
import { crossHref, productLinks, productName } from "@agency_hub_core/ui/place";
import { menuItemAt, productMenu, type MenuItem } from "@agency_hub_core/ui/screens";
import { NO_SILENT_SIGNIN } from "@agency_hub_core/ui/sites";
import { kernel, queryClient, signInHref } from "@/shared/hub";
import { carryParams } from "@/shared/links";
import { useOwnName, useWaitingCount } from "@/shared/identity";
import { boardHome, startOpen, useAccountStart } from "@/shared/start";
import { usePulsePages, useSourceLinks } from "@/shared/reactivation";
import { useHasLearn } from "@/shared/learn";
import { useMe } from "@/shared/useMe";
import { RestoredPeriod, useRestoredPeriod } from "@/shared/usePeriod";
import { useScrollMemory } from "@/shared/scroll";
import { ErrorBoundary } from "./ErrorBoundary.js";
import { useNavPrefetch } from "./navPrefetch.js";
import { WorkboardPalette } from "./Palette.js";
import type { ScreenHandle } from "./routes.js";
import { PRODUCT_BASE, studio, previewId } from "./edition.js";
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

/** A screen's place while its code loads: the header's height and a sheet. */
export function ScreenFallback() {
  return (
    <div className="wb-fallback" aria-busy>
      <Skeleton width={180} height={28} radius={6} />
      <Skeleton height={320} radius={12} />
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
  const [searchOpen, setSearchOpen] = useState(false);
  // «Начало» is listed while a newcomer has a step open (the address still opens it).
  const start = useAccountStart();
  // «Обучение»: listed while the viewer has a page there (the owner, a published one; anyone else, an approved one).
  const learn = useHasLearn();
  const sources = useSourceLinks(user?.id, me.canReactivate);
  const pulse = usePulsePages(user?.id, studio && me.canReactivate);
  const reactivation = me.canReactivate && (!!sources.data?.sources.length || (studio && !pulse.isError && !!pulse.data?.pages.length));
  // «Деньги»: the agency owner's always (not the test team's: it has no money); anyone else's only while their right
  // «видит свои деньги» is on.
  const money = me.fullOwner || (!me.isOwner && me.ownMoney);
  const menu: { upper: MenuItem[]; lower: MenuItem[] } = role === null ? { upper: [], lower: [] } : productMenu("workboard", role, { newcomer: startOpen(start.data), leads: me.leadsTeam, reactivation, money, learn });
  const waiting = useWaitingCount(menu.upper.some((item) => item.count === "waiting"), role === "owner");
  const ownName = useOwnName();
  const own = carryParams(location.search).toString();
  const origin = window.location.origin;
  const hrefOf = (item: MenuItem) => (item.app === "workboard" ? `${item.to}${own ? `?${own}` : ""}` : crossHref(item.app, item.to, origin));
  const current = menuItemAt(`${PRODUCT_BASE}${location.pathname}`);
  const intentOf = useNavPrefetch(own, role !== null && role !== "chatter", current);
  if (!user || role === null) return null;
  const chatter = role === "chatter";
  const preview = previewId !== null;
  const edition = { hasSources: !!sources.data?.sources.length, canPreview: studio && me.fullOwner };
  return (
    // The chatter's phone rules of the screens (app.css `[data-part="chatter"]`) hang on this wrapper.
    <div className="wb-frame" data-part={chatter ? "chatter" : undefined}>
      {searchOpen && <WorkboardPalette role={role} onClose={() => setSearchOpen(false)} />}
      <PlaceFrame
        here={{ app: "workboard", basename: PRODUCT_BASE }}
        brand={productName("workboard")}
        home={PRODUCT_BASE + (boardHome(role, start) ?? "/")}
        products={preview ? [] : productLinks(me.data?.products, "workboard", origin)}
        search={!chatter || studio}
        {...(studio && { groupStarts: ["fans", "money"], searchLabel: "Поиск", dock: ["today", "waiting", "shifts"] })}
        tools={preview ? <PreviewFoot /> : <EditionSwitch {...edition} />}
        menu={menu}
        current={current}
        hrefOf={hrefOf}
        intentOf={intentOf}
        counts={{ waiting }}
        account={preview ? null : { name: ownName ?? user.username, role: accountRole, signOut, onAccount: () => navigate("/account") }}
        searchOpen={searchOpen}
        setSearchOpen={setSearchOpen}
      >
        {preview ? <PreviewBar /> : studio && <BoardBar role={role} {...edition} />}
        {children}
      </PlaceFrame>
    </div>
  );
}

/** Signed out: the sign-in page does not ask the other name (no silent sign-back-in). */
function signOut() {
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
