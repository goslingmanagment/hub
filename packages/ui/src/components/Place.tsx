import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Link, useLocation } from "react-router";
import {
  Banknote,
  ChartColumn,
  ChevronsUpDown,
  ClipboardList,
  RotateCcw,
  House,
  Inbox,
  LogOut,
  Monitor,
  Newspaper,
  Package,
  PanelLeftClose,
  PanelLeftOpen,
  Search,
  Sun,
  TrendingUp,
  Users,
  Wallet,
  X,
  type LucideIcon,
} from "lucide-react";
import {
  BookOpen,
  CalendarClock,
  Flag,
  Heart,
  Megaphone,
  Menu as Burger,
  Moon,
  Settings,
  Smartphone,
  Wrench,
} from "../icons.js";
import { Menu, type MenuEntry } from "./Menu.js";
import { useFocusScope } from "./focus.js";
import { Leave } from "./leave.js";
import { PALETTE_ARIA_SHORTCUT, PALETTE_SHORTCUT, isPaletteShortcut } from "../paletteShortcut.js";
import { roleWord, type MenuCountView, type ProductLink } from "../place.js";
import { NAME_MENU_ACCOUNT, type MenuCount, type MenuIcon, type MenuItem, type ScreenApp } from "../screens.js";
import { THEME_OPTIONS, useThemeStore, type ThemePreference } from "../theme.js";

/**
 * A product's frame (products plan §2.1): one sidebar for Hub and for Workboard,
 * the same component with the product's own name, colours (place.css, `--place-*`)
 * and menu — the brand line that opens the products' switcher when the person has
 * more than one, the search field, the product's menu of screens.ts, the product's
 * tools, the account at the foot. An item of the app drawing it is a router link;
 * an item of the other product is a page load to its own name. It folds to its
 * icons; below 768 px it is a drawer behind ☰ in a strip over the screen, with a
 * dock of the main items under it.
 */

const ICONS: Readonly<Record<MenuIcon, LucideIcon>> = {
  House,
  Inbox,
  Wallet,
  Heart,
  RotateCcw,
  ChartColumn,
  Newspaper,
  Megaphone,
  ClipboardList,
  CalendarClock,
  Users,
  TrendingUp,
  Banknote,
  Package,
  Flag,
  Settings,
  Wrench,
  BookOpen,
};

const THEME_ICON: Readonly<Record<ThemePreference, LucideIcon>> = { system: Monitor, light: Sun, dark: Moon };

/** What the app drawing the frame says about itself. */
export interface PlaceHere {
  /** The app: its own items are router links. */
  app: ScreenApp;
  /** Its router's basename on the host: "" for the console, "/workboard" for Workboard. */
  basename: string;
}

export interface PlaceAccount {
  name: string;
  role: string | null;
  signOut: () => void;
  signingOut?: boolean;
  /** The server did not confirm the sign-out: said under the account, never a silent stay. */
  signOutFailed?: boolean;
  /** «Аккаунт и устройства» (Workboard's `/workboard/account`): devices, password, the person's AI spend. */
  onAccount?: () => void;
}

/** The menu folded to its icons, as this browser left it. */
export interface PlaceFold {
  /** The choice's name in localStorage. */
  key: string;
  /** Folded in a window under 1100 px until the person chooses. */
  narrow?: boolean;
}

interface PlaceSidebarProps {
  here: PlaceHere;
  /** The brand line: the product's name (place.ts `productName`). */
  brand: string;
  /** The product's home, an address of this app (place.ts `productHome`). */
  home: string;
  /** The products' switcher under the brand line (place.ts `productLinks`); empty: the brand is a link home. */
  products: readonly ProductLink[];
  /** The product's own tools between the menu and the account; folded, their box is 51 px wide (place.css). */
  tools: ReactNode;
  /** Visual breaks in the same list, without introducing a second menu registry. */
  groupStarts: readonly string[];
  menu: { upper: readonly MenuItem[]; lower: readonly MenuItem[] };
  /** The item the address lights (screens.ts `menuItemAt`). */
  current: string | null;
  /** An item's address with what it carries (place.ts `carriedHref` for the other app's items). */
  hrefOf: (item: MenuItem) => string;
  counts: Partial<Record<MenuCount, MenuCountView | null>>;
  /** Read-only previews have no account actions. */
  account: PlaceAccount | null;
}

/** A link of the frame: to an address of the app drawing it a router link, to the other app a page load. */
function PlaceLink({ here, app, href, className, current, label, title, children }: {
  here: PlaceHere;
  /** The app at `href`. */
  app: ScreenApp;
  href: string;
  className: string;
  current?: boolean;
  label?: string;
  title?: string;
  children: ReactNode;
}) {
  const aria = { title, "aria-current": current ? ("page" as const) : undefined, "aria-label": label };
  if (app === here.app) {
    const to = here.basename && (href === here.basename || href.startsWith(`${here.basename}/`)) ? href.slice(here.basename.length) || "/" : href;
    return <Link to={to} className={className} {...aria}>{children}</Link>;
  }
  return <a href={href} className={className} {...aria}>{children}</a>;
}

function Mark() {
  return (
    <svg className="ui-side__mark" viewBox="0 0 32 32" aria-hidden>
      <rect width="32" height="32" rx="8" />
      <rect x="7.5" y="8" width="4.5" height="16" rx="1.5" className="ui-side__bar" />
      <rect x="13.75" y="8" width="4.5" height="11" rx="1.5" className="ui-side__bar" opacity=".82" />
      <rect x="20" y="8" width="4.5" height="7" rx="1.5" className="ui-side__bar" opacity=".64" />
    </svg>
  );
}

/** The product's name, a link to its home. */
function Brand({ here, brand, home }: { here: PlaceHere; brand: string; home: string }) {
  return (
    <PlaceLink here={here} app={here.app} href={home} className="ui-side__brand" label={`${brand}: на главную`}>
      <Mark />
      <span>{brand}</span>
    </PlaceLink>
  );
}

/**
 * The product's name that opens the list of the person's products (one step, no second sign-in): the products, then
 * quieter the outside tools. The current one is ticked.
 */
function Switcher({ brand, products }: { brand: string; products: readonly ProductLink[] }) {
  const main = products.filter((product) => !product.quiet);
  const quiet = products.filter((product) => product.quiet);
  const go = (href: string) => () => window.location.assign(href);
  const items: MenuEntry[] = [
    { group: "Продукты" },
    ...main.map((product) => ({ label: product.label, checked: product.current, onSelect: go(product.href) })),
    ...(quiet.length > 0 ? [{ separator: true as const }, { group: "Инструменты" }] : []),
    ...quiet.map((product) => ({ label: product.label, onSelect: go(product.href) })),
  ];
  return (
    <Menu
      label="Продукты"
      align="start"
      items={items}
      renderTrigger={({ ref, ...trigger }) => (
        <button ref={ref} type="button" className="ui-side__brand ui-side__brand--switch" aria-label={`${brand}: другие продукты`} {...trigger}>
          <Mark />
          <span>{brand}</span>
          <ChevronsUpDown size={16} strokeWidth={1.75} aria-hidden className="ui-side__chevron" />
        </button>
      )}
    />
  );
}

/** A menu item's number: nothing while it is read or at zero; a quiet «?» when it could not be checked. */
function ItemCount({ view, label }: { view: MenuCountView | null | undefined; label: string }) {
  if (!view || (view.value === 0 && !view.unknown)) return null;
  const said = [
    view.value > 0 ? `${label}: ${view.value}` : null,
    view.unknown ? (view.value > 0 ? "не всё удалось проверить, может быть больше" : "не удалось проверить, это не ноль") : null,
  ].filter((part): part is string => part !== null).join(". ");
  return (
    <span className="ui-side__count" aria-label={said} title={said}>
      {view.value > 0 && <span className="ui-side__number">{view.value > 99 ? "99+" : view.value}</span>}
      {view.unknown && <span className="ui-side__unknown" aria-hidden>?</span>}
    </span>
  );
}

function Items({ items, props }: { items: readonly MenuItem[]; props: PlaceSidebarProps }) {
  const rows: ReactNode[] = [];
  for (const item of items) {
    const Icon = ICONS[item.icon];
    if (rows.length && props.groupStarts.includes(item.id)) {
      rows.push(<div key={"before-" + item.id} className="ui-side__rule" role="separator" />);
    }
    rows.push(
      <PlaceLink key={item.id} here={props.here} app={item.app} title={item.label} href={props.hrefOf(item)} className="ui-side__item" current={props.current === item.id}>
        <Icon size={18} strokeWidth={1.75} aria-hidden className="ui-side__icon" />
        <span className="ui-side__label">{item.label}</span>
        {item.count && <ItemCount view={props.counts[item.count]} label={item.label} />}
      </PlaceLink>,
    );
  }
  return <>{rows}</>;
}

function Account({ account }: { account: PlaceAccount }) {
  const theme = useThemeStore((state) => state.theme);
  const setTheme = useThemeStore((state) => state.setTheme);
  const items: MenuEntry[] = [
    ...(account.onAccount ? [{ label: NAME_MENU_ACCOUNT.label, icon: Smartphone, onSelect: account.onAccount }, { separator: true as const }] : []),
    { group: "Тема" },
    ...THEME_OPTIONS.map((option) => ({
      label: option.label,
      icon: THEME_ICON[option.value],
      checked: theme === option.value,
      onSelect: () => setTheme(option.value),
    })),
    { separator: true },
    { label: account.signingOut ? "Выходим…" : "Выйти", icon: LogOut, disabled: account.signingOut === true, onSelect: account.signOut },
  ];
  return (
    <div className="ui-side__foot">
      <Menu
        label={account.onAccount ? "Аккаунт, тема и выход" : "Тема и выход"}
        align="start"
        items={items}
        renderTrigger={({ ref, ...trigger }) => (
          <button ref={ref} type="button" className="ui-side__account" aria-label={`${account.name}: ${account.onAccount ? "аккаунт, тема и выход" : "тема и выход"}`} {...trigger}>
            <span className="ui-side__avatar" aria-hidden>{account.name.slice(0, 1).toUpperCase()}</span>
            <span className="ui-side__who">
              <span className="ui-side__name">{account.name}</span>
              {account.name !== roleWord(account.role) && <span className="ui-side__role">{roleWord(account.role)}</span>}
            </span>
            <ChevronsUpDown size={16} strokeWidth={1.75} aria-hidden className="ui-side__chevron" />
          </button>
        )}
      />
      {account.signOutFailed && <p role="alert" className="ui-side__alert">Выход не подтверждён. Повторите попытку.</p>}
    </div>
  );
}

const narrowWindow = () => window.matchMedia("(max-width: 1099px)");
function onNarrow(changed: () => void) {
  const media = narrowWindow();
  media.addEventListener("change", changed);
  return () => media.removeEventListener("change", changed);
}

/** Read at the first drawing, so the menu's place is as wide from the first frame. Without `fold` the menu stays whole. */
function useFold(fold: PlaceFold | undefined): [folded: boolean, toggle: () => void] {
  const narrow = useSyncExternalStore(onNarrow, () => narrowWindow().matches, () => false);
  const [chosen, setChosen] = useState(() => {
    try {
      const saved = fold ? localStorage.getItem(fold.key) : null;
      // «yes»: the word Hub kept it by first.
      return saved === null ? null : saved === "1" || saved === "yes";
    } catch {
      return null;
    }
  });
  const folded = chosen ?? (narrow && fold?.narrow === true);
  function toggle() {
    setChosen(!folded);
    try {
      if (fold) localStorage.setItem(fold.key, folded ? "0" : "1");
    } catch {
      /* Per tab only. */
    }
  }
  return [folded, toggle];
}

function FoldButton({ folded, onToggle }: { folded: boolean; onToggle: () => void }) {
  const label = folded ? "Развернуть меню" : "Свернуть меню";
  const Icon = folded ? PanelLeftOpen : PanelLeftClose;
  return (
    <button type="button" className="ui-side__fold" title={label} aria-label={label} aria-expanded={!folded} onClick={onToggle}>
      <Icon size={17} aria-hidden />
    </button>
  );
}

/** The sidebar itself: brand, search, the menu above and under the rule, the tools, the account. */
function PlaceSidebar(props: PlaceSidebarProps & { onSearch: () => void; foldButton?: ReactNode }) {
  const { menu } = props;
  return (
    <aside className="ui-side">
      {props.products.length > 1 ? <Switcher brand={props.brand} products={props.products} /> : <Brand here={props.here} brand={props.brand} home={props.home} />}
      <button type="button" className="ui-side__search" onClick={props.onSearch} aria-keyshortcuts={PALETTE_ARIA_SHORTCUT} title={`Найти (${PALETTE_SHORTCUT})`}>
        <Search size={16} strokeWidth={1.75} aria-hidden />
        <span>Поиск</span>
        <kbd className="ui-side__key">{PALETTE_SHORTCUT}</kbd>
      </button>
      <nav aria-label="Разделы" className="ui-side__nav">
        <Items items={menu.upper} props={props} />
        {menu.lower.length > 0 && (
          <>
            <div className="ui-side__rule" role="separator" />
            <Items items={menu.lower} props={props} />
          </>
        )}
      </nav>
      {props.foldButton}
      <div className="ui-side__tools">{props.tools}</div>
      {props.account && <Account account={props.account} />}
    </aside>
  );
}

/** The sidebar on a phone: over the screen from the left, closed by ✕, Escape, a tap on an item or beside it, or a new address. */
function Drawer({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  useFocusScope(panel, true, { initial: "box" });
  useEffect(() => {
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const wide = window.matchMedia("(min-width: 768px)");
    const onWide = () => {
      if (wide.matches) onClose();
    };
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") onClose();
    }
    wide.addEventListener("change", onWide);
    window.addEventListener("keydown", onKey);
    return () => {
      document.body.style.overflow = overflow;
      wide.removeEventListener("change", onWide);
      window.removeEventListener("keydown", onKey);
    };
  }, [onClose]);
  return (
    <>
    <Leave of={box} move="side" inner=".ui-place__panel" />
    <div ref={box} className="ui-place__drawer">
      <div className="ui-place__veil" aria-hidden onClick={onClose} />
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-label="Меню"
        tabIndex={-1}
        className="ui-place__panel"
        // The router took the click of one of its links (a new tab's it leaves alone): the menu has done its part, before
        // the screen's code is here.
        onClick={(event) => {
          if (event.defaultPrevented && event.target instanceof Element && event.target.closest("a") !== null) onClose();
        }}
      >
        {children}
        <button type="button" className="ui-place__close" aria-label="Закрыть меню" onClick={onClose}>
          <X size={18} strokeWidth={1.75} aria-hidden />
        </button>
      </div>
    </div>
    </>
  );
}

export interface PlaceFrameProps extends PlaceSidebarProps {
  /** Direct links on a phone, restricted to items already in the menu. */
  dock: readonly string[];
  /** Absent: the menu does not fold. */
  fold?: PlaceFold;
  /** The search (the app's palette) is open: ⌘K closes it again. */
  searchOpen: boolean;
  setSearchOpen: (open: boolean) => void;
  /** The screen's column: the app's own <main>. */
  children: ReactNode;
}

/**
 * The frame before the app knows who opened it: the same columns with the product's name alone, so the menu and the
 * screen come into places that are there already.
 */
export function PlaceOutline({ brand, fold, children }: { brand: string; fold?: PlaceFold; children: ReactNode }) {
  const [folded] = useFold(fold);
  const name = <div className="ui-side__brand"><Mark /><span>{brand}</span></div>;
  return (
    <div className="ui-place" data-folded={folded || undefined}>
      <aside className="ui-side">{name}</aside>
      <div className="ui-place__column">
        <div className="ui-strip">
          <span className="ui-strip__button"><Burger size={20} strokeWidth={1.75} aria-hidden /></span>
          {name}
        </div>
        {children}
      </div>
    </div>
  );
}

/**
 * The whole frame: the sidebar on the left (sticky, full height), the screen
 * on the right; ⌘K opens the app's search from anywhere.
 */
export function PlaceFrame({ searchOpen, setSearchOpen, children, dock, fold, ...sidebar }: PlaceFrameProps) {
  const location = useLocation();
  const [folded, toggleFold] = useFold(fold);
  const [drawer, setDrawer] = useState(false);
  const searchOpenNow = useRef(searchOpen);
  searchOpenNow.current = searchOpen;
  useEffect(() => setDrawer(false), [location.key]);
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (!isPaletteShortcut(event)) return;
      event.preventDefault();
      setDrawer(false);
      setSearchOpen(!searchOpenNow.current);
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [setSearchOpen]);
  const openSearch = () => {
    setDrawer(false);
    setSearchOpen(true);
  };
  const closeDrawer = () => setDrawer(false);
  return (
    <div className="ui-place" data-folded={folded || undefined}>
      <PlaceSidebar {...sidebar} onSearch={openSearch} foldButton={fold && <FoldButton folded={folded} onToggle={toggleFold} />} />
      <div className="ui-place__column">
        <div className="ui-strip">
          <button type="button" className="ui-strip__button" aria-label="Открыть меню" onClick={() => setDrawer(true)}>
            <Burger size={20} strokeWidth={1.75} aria-hidden />
          </button>
          <Brand here={sidebar.here} brand={sidebar.brand} home={sidebar.home} />
          <button type="button" className="ui-strip__button ui-strip__search" aria-label="Найти" onClick={openSearch}>
            <Search size={18} strokeWidth={1.75} aria-hidden />
          </button>
        </div>
        {children}
        <nav className="ui-place__dock" aria-label="Быстрый доступ">
          <Items items={sidebar.menu.upper.filter((item) => dock.includes(item.id))} props={{ ...sidebar, groupStarts: [] }} />
          <button type="button" className="ui-side__item" onClick={() => setDrawer(true)}>
            <Burger size={18} strokeWidth={1.75} aria-hidden /> Меню
          </button>
        </nav>
      </div>
      {drawer && (
        <Drawer onClose={closeDrawer}>
          <PlaceSidebar {...sidebar} onSearch={openSearch} />
        </Drawer>
      )}
    </div>
  );
}
