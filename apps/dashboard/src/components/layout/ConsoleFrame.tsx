import type { ReactNode } from "react";
import { Monitor, Sun } from "lucide-react";
import { Moon } from "@agency_hub_core/ui/icons";
import { useThemeStore, THEME_OPTIONS } from "@agency_hub_core/ui/theme";
import { useLocation } from "react-router";
import { useOwnerInbox } from "@/api/ownerInbox";
import { PlaceFrame } from "@agency_hub_core/ui/components/Place";
import type { Product } from "@agency_hub_core/contracts";
import { carriedHref, consoleDays, crossHref, productHome, productLinks, productName } from "@agency_hub_core/ui/place";
import { matchScreen, menuItemAt, productMenu, type MenuItem } from "@agency_hub_core/ui/screens";
import { usePeopleIndex } from "@/api/people";
import { useLogout } from "@/api/auth";
import { contentopsScreen } from "@/lib/contentops";
import { ACCOUNT_SCREEN, SIGNED_OUT_LOGIN, workboardHere } from "@/lib/navigation";
import { ALL_PAGES_PARAM, pageFromSearch } from "@agency_hub_core/ui/pageParam";
import { isPeriodKey, periodParam } from "@agency_hub_core/ui/screenPeriod";
import { clearDashboardSession } from "@/lib/queryClient";
import { usePageFilterStore } from "@/stores/pageFilterStore";
import { usePeriodStore } from "@agency_hub_core/ui/periodStore";

const DEMO = import.meta.env.MODE === "demo";

function Appearance() {
  const { theme, setTheme } = useThemeStore();
  return (
    <div className="hub-appearance" role="group" aria-label="Тема оформления">
      {THEME_OPTIONS.map(({ value, label }) => {
        const Icon = value === "system" ? Monitor : value === "light" ? Sun : Moon;
        return (
          <button type="button" key={value} title={label} aria-label={label} aria-pressed={theme === value} onClick={() => setTheme(value)}>
            <Icon size={16} />
          </button>
        );
      })}
    </div>
  );
}

/**
 * Hub's frame (packages/ui Place.tsx): Hub's name, its ink accent and its menu
 * from the one table; the name opens the switcher of the owner's products. An
 * item of the other product («Ждут вас», Workboard's list for now) carries the
 * page this console shows and its period when Workboard has it too (30 or 14
 * days), and goes to the team's name signed in.
 */
export function ConsoleFrame({ user, products, searchOpen, setSearchOpen, children }: {
  user: { id: number; username: string; role: string };
  /** `me.products`: the switcher's list. */
  products: readonly Product[] | undefined;
  searchOpen: boolean;
  setSearchOpen: (open: boolean) => void;
  children: ReactNode;
}) {
  const location = useLocation();
  const logout = useLogout();
  const remembered = usePageFilterStore((state) => state.page);
  const storedPeriod = usePeriodStore((state) => state.period);
  const { badge } = useOwnerInbox({ poll: true });
  // Named as every screen names people: the registry's person holding the login (Workboard's foot says the same).
  const people = usePeopleIndex(user.role);

  // What this screen shows: the page in the address (or every page by link), else the one picked by hand;
  // its period when it has the remembered one, else that one.
  const search = new URLSearchParams(location.search);
  const page = search.get("page") === ALL_PAGES_PARAM ? null : pageFromSearch(search) ?? remembered;
  const screen = matchScreen(location.pathname)?.screen;
  const raw = periodParam(search);
  const period = screen?.period?.class === "shared" && isPeriodKey(raw) ? raw : storedPeriod;
  const origin = window.location.origin;
  const hrefOf = (item: MenuItem) => {
    // The badge is agency-wide even when the previous view was a single page.
    if (item.app === "console" && item.to === "/waiting") return `${item.to}?page=${ALL_PAGES_PARAM}`;
    return item.app === "console" ? item.to : crossHref(item.app, carriedHref(item, { page, days: consoleDays(period) }), origin);
  };

  // The local switcher stays on the demo host. Tasks and Monitor are external
  // tools only. Hub's ContentOps hand-off explains where its demo tasks live.
  const places = productLinks(products, "hub", origin);
  const localPlaces = DEMO
    ? places.filter((place) => !place.quiet).map((place) => place.id === "contentops"
      ? { ...place, href: contentopsScreen("publications") } : place)
    : places;

  async function signOut() {
    if (logout.isPending) return;
    try {
      await logout.mutateAsync();
      clearDashboardSession();
      window.location.assign(SIGNED_OUT_LOGIN);
    } catch { /* The mutation keeps the failure; an unconfirmed sign-out is said under the account. */ }
  }

  return (
    <PlaceFrame
      here={{ app: "console", basename: "" }}
      brand={DEMO ? `${productName("hub")} Демо` : productName("hub")}
      home={productHome("hub")}
      products={localPlaces}
      menu={productMenu("hub", user.role)}
      groupStarts={["money", "applications"]}
      dock={["home", "waiting", "money", "stats"]}
      tools={<Appearance />}
      fold={{ key: "hub-side-fold", narrow: true }}
      current={menuItemAt(location.pathname)}
      hrefOf={hrefOf}
      counts={{ waiting: badge }}
      account={{
        name: people.nameOf(user.id, user.username),
        role: user.role,
        signOut: () => void signOut(),
        signingOut: logout.isPending,
        signOutFailed: logout.isError,
        // Workboard's screen: a page load, on the team's name.
        onAccount: () => window.location.assign(workboardHere(ACCOUNT_SCREEN)),
      }}
      searchOpen={searchOpen}
      setSearchOpen={setSearchOpen}
    >
      {children}
    </PlaceFrame>
  );
}
