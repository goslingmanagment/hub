import { isHubBeta } from "@/lib/hubEdition";
import { useBetaLayout } from "@/lib/useBetaLayout";
import { Suspense, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowUpRight, ChevronRight, CircleHelp } from "lucide-react";
import { useOfapiStatus } from "@/api/waiting";
import { Link, Outlet, useLocation, useNavigate, useSearchParams } from "react-router";
import { useAuthMe } from "@/api/queries";
import { Notice } from "@/components/ui/Notice";
import { SectionTabs, type SectionTabItem } from "@/components/ui/SectionTabs";
import { ScreenFrameContext, type ScreenFrame as ScreenFrameValue } from "@/components/ui/screenFrame";
import {
  headerPeriodOf,
  matchScreen,
  pageFilterOf,
  sectionById,
  tabOfScreen,
  tabRow,
  visibleSectionTabs,
  type Crumb,
  type Role,
  type Screen,
  type Section,
  type SectionTab,
} from "@agency_hub_core/ui/screens";
import { scopedTraffic, trafficBackLink } from "@/lib/trafficNavigation";
import { workboardHere } from "@/lib/navigation";
import { PageScopeGate } from "./PageScopeGate.js";
import { PageFilterChip } from "./PageFilterChip.js";
import { PeriodControl, PeriodMissingNote } from "./PeriodControl.js";
import { usePageFilter, usePageFilterSync } from "./usePageFilter.js";
import { BetaScreen, useListCrumb } from "./ListHistory.js";

export function ScreenFallback() {
  return <div role="status" className="py-16 text-center text-sm text-text-muted">Загружаем экран…</div>;
}

/** Tabs inside a section carry the page and the period of the current address. */
function linkTo(target: Screen, current: URLSearchParams): string {
  const query = new URLSearchParams();
  const { mode } = pageFilterOf(target);
  const page = current.get("page") ?? current.get("scope");
  if (page && (mode === "any" || mode === "one")) query.set("page", page);
  const period = current.get("period");
  if (period && target.period?.class === "shared") query.set("period", period);
  const text = query.toString();
  return text ? `${target.path}?${text}` : trafficBackLink(target.path);
}

function Crumbs({ crumbs }: { crumbs: readonly Crumb[] }) {
  const destination = useListCrumb();
  return (
    <nav aria-label="Где вы находитесь" className="page-crumbs">
      {crumbs.filter((crumb, index) => !isHubBeta || !crumb.to || crumb.to !== crumbs[index + 1]?.to).map((crumb, index) => (
        <span key={`${crumb.label}-${index}`} className="inline-flex items-center gap-1">
          {index > 0 && <ChevronRight size={14} aria-hidden="true" />}
          {crumb.to ? <Link {...destination(trafficBackLink(crumb.to))}>{crumb.label}</Link> : <span>{crumb.label}</span>}
        </span>
      ))}
    </nav>
  );
}

/** A small words-only row of the screens inside a tab. */
function SubRow({ sectionTab, role, screen, search }: { sectionTab: SectionTab; role: Role; screen: Screen; search: URLSearchParams }) {
  const row = tabRow(sectionTab, role);
  const items: SectionTabItem[] = row.map((item) => ({ to: linkTo(item, search), label: item.label }));
  const current = row.findIndex((item) => item.id === screen.id);
  return <SectionTabs sub label={sectionTab.label} items={items} current={current >= 0 ? items[current]?.to : undefined} />;
}

/**
 * The section's places elsewhere, named beside its tabs: another section of Hub, or a Workboard screen (another
 * product: a page load on the team's name).
 */
function OutsideLinks({ outside, role }: { outside: NonNullable<Section["outside"]>; role: Role }) {
  const { page } = usePageFilter();
  const { pathname } = useLocation();
  if (outside.site === "hub") {
    // Another section of Hub itself: a link inside the console.
    return (
      <span className="section-outside">
        {isHubBeta && page && (pathname === "/stats" || pathname.startsWith("/stats/")) && (
          <Link className="section-tab" to={scopedTraffic("/traffic/sources", page)}>Трафик страницы <ArrowUpRight size={14} aria-hidden /></Link>
        )}
        {outside.links.map((link) => <Link key={link.to} className="section-tab" to={link.to} title={link.title}>{link.label}</Link>)}
      </span>
    );
  }
  // A Workboard screen: another product, a page load on the team's name, the same tab.
  const links = outside.links.filter((link) => !link.ownerOnly || role === "owner");
  if (links.length === 0) return null;
  return (
    <span className="section-outside">
      {links.map((link) => <a key={link.to} className="section-tab" href={workboardHere(link.to)} title={link.title}>{link.label}{isHubBeta && <ArrowUpRight size={14} aria-hidden />}</a>)}
    </span>
  );
}

function SectionRow({ section, role, screen, search }: { section: Section; role: Role; screen: Screen; search: URLSearchParams }) {
  const tabs = visibleSectionTabs(section, role);
  const currentTab = tabOfScreen(section, screen.id);
  const itemOf = (item: SectionTab): SectionTabItem => ({ to: linkTo(tabRow(item, role)[0]!, search), label: item.label });
  const currentTo = currentTab && tabs.includes(currentTab) ? itemOf(currentTab).to : undefined;
  return (
    <>
      <SectionTabs
        label={section.title}
        items={tabs.filter((item) => !item.more).map(itemOf)}
        more={tabs.filter((item) => item.more).map(itemOf)}
        current={currentTo}
        end={section.outside ? <OutsideLinks outside={section.outside} role={role} /> : undefined}
      />
      {currentTab && <SubRow sectionTab={currentTab} role={role} screen={screen} search={search} />}
    </>
  );
}

/** One navigation row leaves the full width for administration tables. Use
 * the screen registry for access and URLs, including entries without a deep page. */
function AdminRow({ section, role, screen, search }: { section: Section; role: Role; screen: Screen; search: URLSearchParams }) {
  const wide = useBetaLayout("(min-width: 1560px)");
  const tabs = visibleSectionTabs(section, role);
  const items = tabs.flatMap((tab) => tabRow(tab, role).map((target) => ({
    id: target.id,
    to: linkTo(target, search),
    label: target.id === "settings-limits" ? "Лимиты ИИ" : target.id === "settings-personas" ? "Персоны ИИ" : target.label,
  })));
  const primary = section.id === "system" ? ["system-collection", "system-failures", "system-history-requests", "system-state", "system-reports"] : items.map((item) => item.id);
  const other = items.filter((item) => !primary.includes(item.id));
  return (
    <SectionTabs label={section.title}
      current={items.find((item) => item.id === screen.id)?.to}
      items={[...primary.flatMap((id) => items.filter((item) => item.id === id)), ...(wide ? other : [])]}
      more={wide ? [] : other}
    />
  );
}

function Help({ why }: { why: string }) {
  const [open, setOpen] = useState(false);
  return (
    <span className="hub-help"
      onBlur={() => setOpen(false)}
      onKeyDown={(event) => { if (event.key === "Escape") setOpen(false); }}>
      <button type="button" aria-label="Об этом разделе" aria-expanded={open} onClick={() => setOpen(!open)}>
        <CircleHelp size={17} aria-hidden />
      </button>
      {open && <span role="status">{why}</span>}
    </span>
  );
}

/** Settings and System: a list on the left, a select on a narrow screen. */
function SideMenu({ section, role, screen, search, children }: {
  section: Section;
  role: Role;
  screen: Screen;
  search: URLSearchParams;
  children: ReactNode;
}) {
  const navigate = useNavigate();
  const ofapi = useOfapiStatus(role);
  const tabs = visibleSectionTabs(section, role);
  const currentTab = tabOfScreen(section, screen.id);
  const entries = tabs.flatMap((item) => (item.listedInSideMenu
    ? tabRow(item, role).map((target) => ({ to: linkTo(target, search), label: `${item.label}: ${target.label}`, tab: item, screen: target }))
    : [{ to: linkTo(tabRow(item, role)[0]!, search), label: item.label, tab: item, screen: tabRow(item, role)[0]! }]));
  const currentEntry = entries.find((entry) => entry.screen.id === screen.id) ?? entries.find((entry) => entry.tab.id === currentTab?.id);

  // A section closed to this role: its refusal stands alone, beside no empty column.
  if (entries.length === 0) return <>{children}</>;

  return (
    <div className="side-nav-layout">
      <nav aria-label={`Разделы: ${section.label}`} className="side-nav">
        <ul className="side-nav-list">
          {tabs.map((item) => {
            const isCurrent = item.id === currentTab?.id;
            const first = tabRow(item, role)[0]!;
            return (
              <li key={item.id}>
                <Link to={linkTo(first, search)} className="side-nav-link" aria-current={isCurrent && !item.listedInSideMenu ? "page" : undefined}>
                  {item.label}
                  {item.note && ofapi === "off" && <span className="side-nav-note">{item.note}</span>}
                </Link>
                {item.listedInSideMenu && isCurrent && (
                  <ul className="side-nav-sub">
                    {tabRow(item, role).map((target) => (
                      <li key={target.id}>
                        <Link to={linkTo(target, search)} className="side-nav-link" aria-current={target.id === screen.id ? "page" : undefined}>
                          {target.label}
                        </Link>
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            );
          })}
        </ul>
      </nav>
      <div className="min-w-0">
        <label className="side-nav-select mb-6">
          <span className="field-label">Раздел</span>
          <select className="select" value={currentEntry?.to ?? ""} onChange={(event) => navigate(event.target.value)}>
            {entries.map((entry) => <option key={entry.to} value={entry.to}>{entry.label}</option>)}
          </select>
        </label>
        {currentTab && !currentTab.listedInSideMenu && <SubRow sectionTab={currentTab} role={role} screen={screen} search={search} />}
        {children}
      </div>
    </div>
  );
}

function FilterNotices() {
  const filter = usePageFilter();
  const notices: ReactNode[] = [];
  if (filter.rejected) {
    // What is on the screen instead: one page, or every page. A screen that waits
    // for a choice shows neither yet, and its table says so.
    const shown = filter.page !== null
      ? ` Показана ${filter.page}.`
      : filter.mode === "one" ? "" : " Показаны все страницы.";
    notices.push(
      <Notice key="rejected" tone="warning" role="status">
        Страница «{filter.rejected}» не найдена или недоступна.{shown}
      </Notice>,
    );
  } else if (filter.substituted !== null && !isHubBeta) {
    notices.push(
      <Notice key="substituted" role="status">Статистика только по одной странице. Показана {filter.substituted}.</Notice>,
    );
  }
  return notices.length > 0 ? <div className="screen-notices">{notices}</div> : null;
}

/**
 * The frame of every screen of the console: crumbs on a deep screen, the header
 * that stays over the scroll (the title, the screen's button, the period, the
 * page chip), one sentence of why, the dates, the section's tabs and the screen.
 * Reads one table, packages/ui/src/screens.ts.
 */
export function ScreenFrame() {
  usePageFilterSync();
  const location = useLocation();
  const [search] = useSearchParams();
  const { data: auth } = useAuthMe();
  const role = auth?.user.role ?? "team_lead";
  const match = matchScreen(location.pathname);
  const [titleSlot, setTitleSlot] = useState<HTMLElement | null>(null);
  const [subtitleSlot, setSubtitleSlot] = useState<HTMLElement | null>(null);
  const [actionsSlot, setActionsSlot] = useState<HTMLElement | null>(null);
  const [windowSlot, setWindowSlot] = useState<HTMLElement | null>(null);
  const filter = usePageFilter();

  // Changing a filter keeps the current row. A different screen starts at
  // its heading, before its own anchor or return-to-row effect takes over.
  const previousPath = useRef(location.pathname);
  useLayoutEffect(() => {
    if (isHubBeta && previousPath.current !== location.pathname) {
      previousPath.current = location.pathname;
      window.scrollTo({ top: 0, behavior: "instant" });
    }
  }, [location.pathname]);

  const deep = match?.screen.deep === true;
  const frame = useMemo<ScreenFrameValue>(() => ({
    mode: deep ? "deep" : "section",
    slots: { title: titleSlot, subtitle: subtitleSlot, actions: actionsSlot, window: windowSlot },
  }), [actionsSlot, deep, subtitleSlot, titleSlot, windowSlot]);

  const trafficDirectory = isHubBeta && match?.screen.id === "traffic-sources";
  const browserTitle = trafficDirectory ? ["Трафик", search.get("scope")].filter(Boolean).join(" · ") + " — Hub"
    : match ? `${match.screen.title}${filter.page ? ` · ${filter.page}` : ""} — Hub` : "Hub";
  // A layout effect: a deep screen's own name (a passive effect in PageHeader) comes after it.
  useLayoutEffect(() => {
    document.title = browserTitle;
  }, [browserTitle]);

  if (!match) return <Outlet />;
  const { screen, params } = match;
  const section = sectionById(screen.section);
  const crumbs = screen.crumbs?.(params);
  const why = screen.id === "hub-waiting"
    ? "В счётчике только ваши решения, срочные риски и блокировки. На контроле — просрочки, проверки и свежие сбои. Старые сигналы доступны в уведомлениях. Задачи команды собраны отдельно."
    : screen.why;
  const title = screen.section === "stats" ? "Статистика страниц" : section?.title ?? screen.title;
  const body = (
    <>
      <FilterNotices />
      <PageScopeGate>
        <Suspense fallback={<ScreenFallback />}>
          <Outlet />
        </Suspense>
      </PageScopeGate>
    </>
  );

  if (!isHubBeta) return (
    <ScreenFrameContext.Provider value={frame}>
      <div className="min-w-0">
        {crumbs && <Crumbs crumbs={crumbs} />}
        <div className="page-bar">
          {/* The deep screen's own name lands here; until it is known, the screen's kind. */}
          <h1 key={deep ? "deep" : "section"} ref={setTitleSlot} className="page-title empty:before:content-[attr(data-fallback)]" data-fallback={screen.title}>
            {deep ? null : section?.title ?? screen.title}
          </h1>
          <div className="page-controls">
            <div ref={setActionsSlot} className="page-actions" />
            {headerPeriodOf(screen) && <PeriodControl />}
            <PageFilterChip />
          </div>
        </div>
        <div className="page-meta">
          <p key={deep ? "deep" : "section"} ref={setSubtitleSlot} className="page-subtitle">{deep ? null : screen.why}</p>
          <div className="page-window">
            <PeriodMissingNote />
            <span ref={setWindowSlot} />
          </div>
        </div>
        {section?.nav === "tabs" && !deep && (
          <SectionRow section={section} role={role} screen={screen} search={search} />
        )}
        {section?.nav === "side" && !deep
          ? <SideMenu section={section} role={role} screen={screen} search={search}>{body}</SideMenu>
          : body}
      </div>
    </ScreenFrameContext.Provider>
  );

  return (
    <ScreenFrameContext.Provider value={frame}>
      <BetaScreen key={`${auth?.user.id}:${role}`} id={screen.id} section={screen.section}>
        {crumbs && <Crumbs crumbs={crumbs} />}
        <div className="page-bar">
          {/* The deep screen's own name lands here; until it is known, the screen's kind. */}
          <div className="hub-heading">
            {deep
              ? <h1 key="deep" ref={setTitleSlot} className="page-title empty:before:content-[attr(data-fallback)]" data-fallback={screen.title} />
              : <h1 key="section" className="page-title">{title}</h1>}
            {!deep && why && screen.id !== "home" && !trafficDirectory && <Help key={screen.id} why={why} />}
          </div>
          <div className="page-controls">
            <div ref={setActionsSlot} className="page-actions" />
            {headerPeriodOf(screen) && <PeriodControl />}
            <PageFilterChip />
            {filter.substituted && !filter.rejected && (
              <span className="hub-auto-page" role="status" title="Статистика доступна по одной странице. Выбрана автоматически">
                Автовыбор<span className="sr-only"> страницы · {filter.substituted}</span>
              </span>
            )}
          </div>
        </div>
        <div className="page-meta">
          {deep && <p ref={setSubtitleSlot} className="page-subtitle" />}
          <div className="page-window">
            <PeriodMissingNote />
            <span ref={setWindowSlot} />
          </div>
        </div>
        {section?.nav === "tabs" && !deep && (
          <SectionRow section={section} role={role} screen={screen} search={search} />
        )}
        {section?.nav === "side" && !deep && <AdminRow section={section} role={role} screen={screen} search={search} />}
        {body}
      </BetaScreen>
    </ScreenFrameContext.Provider>
  );
}

