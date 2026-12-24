import type { ReactNode } from "react";
import { Navigate, Outlet, createBrowserRouter, useLocation, type Params, type RouteObject } from "react-router";
import { WORKBOARD_OLD_PATHS, workboardOldAddress } from "@agency_hub_core/ui/old-addresses";
import { useWorkboardNav } from "@/shared/nav";
import { boardHome } from "@/shared/start";
import type { Part } from "@/shared/part";
import type { WholePage } from "@/shared/rows/start";
import { CHATTER, TEAM, knownViewer, useMe, viewerComing, viewerOf, type Viewer } from "@/shared/useMe";
import { AuthGate } from "./AuthGate.js";
import { loadAhead } from "./lostChunk.js";
import { NotFoundScreen } from "./NotFound.js";
import { RoleGate, TeamGate } from "./RoleGate.js";
import { keepCode, withReads } from "./screenCode.js";
import { FrameOutline, ScreenFallback, Shell } from "./Shell.js";

import { readWaitingAhead } from "../screens/waiting/ahead.js";
import { TeamWaiting } from "../screens/waiting/team.js";
import { frameDocument, previewId, routerBase } from "./document.js";
import { PreviewBar } from "./Preview.js";

/**
 * A route's `handle`: what makes a new instance of its screen besides the route
 * (Shell keys the screen's error boundary by both). Without it, every address
 * of the route is one screen that stays mounted — the tabs of Что продаёт; the
 * person's card is one screen per person (its tabs keep it), the review one per
 * shift.
 */
export interface ScreenHandle {
  screenKey?: (params: Params) => string;
  detailTitle?: string;
}

let router: ReturnType<typeof createBrowserRouter> | null = null;
/** The page came with its rows: who opened it is known from the first line, and nothing but code is on its way. */
let whole = false;

/**
 * A screen whose parts come by themselves (shared/part.tsx): on a move inside the app the screen before stays until they
 * are here too, so no placeholder flashes between the two. On a page just opened there is no screen before: nothing waits,
 * unless the page is whole — its first drawing is the screen itself (main.tsx).
 */
async function withParts<T>(Component: T, parts: (viewer: Viewer, opened?: URLSearchParams) => Pick<Part<never>, "load">[]) {
  const moving = router?.state.initialized === true;
  const viewer = moving ? knownViewer() : whole ? await viewerComing() : null;
  // One that does not come the screen asks for again when it draws it.
  if (viewer !== null) await Promise.all(parts(viewer, moving ? undefined : new URLSearchParams(window.location.search)).map((one) => loadAhead(one.load)));
  return { Component };
}

/** «Ждут вас»: the team's code behind the entry, and the reads, go beside the entry and not one after another. */
function openWaitingAhead(viewer: Viewer | null) {
  if (viewer?.role == null || ![...TEAM, ...CHATTER].includes(viewer.role)) return;
  if (viewer.leadsTeam) void TeamWaiting.load();
  readWaitingAhead(viewer);
}

/**
 * `/` is «Сегодня» for every role (products plan §2.3), with whatever the address carried — and «Начало» for a newcomer
 * with a step still open (it leaves once every step is done).
 */
function HomeRedirect() {
  const location = useLocation();
  const { role } = useMe();
  const pathname = boardHome(role, useWorkboardNav());
  // The placeholder stays while the home's code is on its way.
  return (
    <>
      <ScreenFallback />
      {pathname !== null && <Navigate to={{ pathname, search: location.search }} replace />}
    </>
  );
}

/** The bare address of a whole page: where it leads is known before anything is drawn (`HomeRedirect` asks the same). */
function openHome({ me, nav }: WholePage) {
  const { pathname, search, hash } = window.location;
  if (!["", "/"].includes(pathname.slice(routerBase.length))) return;
  const home = boardHome(viewerOf(me).role, { data: nav, isPending: false });
  if (home !== null) window.history.replaceState(null, "", routerBase + home + search + hash);
}

/**
 * The team's screens, the owner's and team leads' (spec §3–4), one folder per
 * group under src/screens/, each loaded on first visit. Deep pages: Разбор
 * смены `/shifts/:userId/:shiftStart`.
 */
const teamScreens: RouteObject[] = [
  // The team's tabs of «Продажи» (a chatter's session never reaches their operations): «Возврат фанов», «Рассылки».
  { path: "sales/win-back", lazy: () => import("../screens/sales/team.js").then((m) => ({ Component: m.WinBackScreen })) },
  { path: "sales/mass", lazy: () => import("../screens/sales/team.js").then((m) => ({ Component: m.MassScreen })) },
  // «Деньги» of the owner (it was «Выплаты» at `/payouts`, which leads here): «Долги», «Отчёты» and «Общаки»; Hub answers the
  // owner's session alone.
  { path: "money/debts", lazy: () => import("../screens/payouts/index.js").then((m) => ({ Component: m.PayoutsScreen })) },
  { path: "money/reports", lazy: () => import("../screens/payouts/index.js").then((m) => ({ Component: m.PayoutsScreen })) },
  { path: "money/pots", lazy: () => import("../screens/pots/index.js").then((m) => ({ Component: m.PotsScreen })) },
];

/**
 * «Команда» (products plan §2.3, it was «Люди» at `/people`): the team at work, for whoever leads a team (TeamGate) —
 * the owner, a team lead, a chatter who leads by the records. The person's card `/team/:ref[/sales|schedule]`: a
 * person's code, or a login's number that lands on its person.
 */
const leadScreens: RouteObject[] = [
  { path: "team", lazy: () => import("../screens/team/TeamScreen.js").then((m) => ({ Component: m.TeamScreen })) },
  // «Новички» (products package W): each newcomer's first week; a static path before a person's card.
  { path: "team/newcomers", lazy: () => import("../screens/team/Newcomers.js").then((m) => ({ Component: m.NewcomersScreen })) },
  {
    path: "team/:ref/:tab?",
    handle: { detailTitle: "Карточка сотрудника", screenKey: (params) => params.ref ?? "" } satisfies ScreenHandle,
    lazy: () => import("../screens/team/PersonRoute.js").then((m) => ({ Component: m.PersonScreen })),
  },
];

/**
 * A chatter's own part of Workboard (owner, 2026-11-10): their shifts with their reports, sales only — no pay, nobody
 * else's; and a newcomer's «Начало» (package J).
 */
const chatterScreens: RouteObject[] = [
  { path: "start", lazy: () => import("../screens/start/index.js").then((m) => ({ Component: m.StartScreen })) },
];

/**
 * The «Отчёт» board (package R): a shift's report, the person's own to hand in, someone else's to read (the owner, a
 * team lead, a colleague; Hub decides). The whole window, without Workboard's frame. `/report` — the person's own
 * shift that needs them most. Its frame for the extension (`/frame/report`) is outside the sign-in gate (`router`).
 */
const boardScreens: RouteObject[] = [
  { path: "report", lazy: () => import("../screens/report/index.js").then((m) => ({ Component: m.ReportScreen })) },
  {
    path: "report/:shiftId",
    handle: { screenKey: (params) => params.shiftId ?? "" } satisfies ScreenHandle,
    lazy: () => import("../screens/report/index.js").then((m) => ({ Component: m.ReportScreen })),
  },
];

/**
 * An old address of Workboard: where it leads now, with what it carried (packages/ui/src/old-addresses.ts). The
 * screen it lands on checks the role, as for anyone who opened it there.
 */
function OldAddress() {
  const location = useLocation();
  const to = workboardOldAddress(location) ?? { pathname: "/", search: location.search, hash: "" };
  return <Navigate to={to} state={location.state as unknown} replace />;
}

/** An unknown sales tab still opens the first one with the same period and page. */
function SalesRedirect() {
  const { search } = useLocation();
  return <Navigate to={{ pathname: "/sales/price", search }} replace />;
}

/**
 * Кастомы (package I): everyone's — the lead and the owner see every order, a
 * team lead and a chatter the orders of their pages (Hub decides).
 */
const everyoneScreens: RouteObject[] = [
  // The source itself checks full login, page grants and a live working assignment.
  { path: "reactivation", lazy: () => import("../screens/fans/pulse/index.js").then((m) => ({ Component: m.PulseScreen })) },
  // «Сегодня» (products package W): the home of every role — the person's own day, and the teams they lead.
  { path: "today", lazy: () => import("../screens/today/index.js").then((m) => withParts(m.TodayScreen, m.todayParts)) },
  // «Ждут вас» (it was Решения at `/decisions`, which leads here): every role's; whoever leads a team gets the team's
  // list behind the lead boundary (screens/waiting/entry.tsx), anyone else their own.
  { path: "waiting", lazy: withReads(
    () => import("../screens/waiting/entry.js").then((m) => withParts(m.WaitingEntry, m.waitingParts)),
    () => void viewerComing().then(openWaitingAhead),
  ) },
  // «Смены» and «Разбор смены» (products package T): the team's, a chatter's too — Hub cuts every read to the viewer's
  // teams (services/teams.ts); a chatter reaches them from «Смены» → «Команда».
  // One «Смены» (products package W): a chatter's «Мои» (their shifts with their reports; `/my/shifts` leads here) and
  // «Команда» (the team's journal); the owner and a team lead read the journal of their teams, `?mine=1` their own.
  { path: "shifts", lazy: () => import("../screens/shifts/entry.js").then((m) => withParts(m.ShiftsEntry, m.shiftsParts)) },
  { path: "shifts/mine", lazy: () => import("../screens/shifts/entry.js").then((m) => withParts(m.MineEntry, m.shiftsParts)) },
  { path: "shifts/team", lazy: () => import("../screens/shifts/index.js").then(async (m) => ({ Component: (await m.shiftsReady()).default })) },
  // «Отчёты» (owner, 2026-11-19): every report of the teams' shifts, as Hub counts each for the reader.
  { path: "shifts/reports", lazy: () => import("../screens/shift-reports/index.js").then((m) => ({ Component: m.ShiftReportsScreen })) },
  { path: "shifts/schedule", lazy: () => import("../screens/shifts/Schedule.js").then((m) => ({ Component: m.ScheduleScreen })) },
  {
    path: "shifts/:userId/:shiftStart",
    handle: { detailTitle: "Разбор смены", screenKey: (params) => `${params.userId ?? ""}/${params.shiftStart ?? ""}` } satisfies ScreenHandle,
    lazy: () => import("../screens/review/index.js").then((m) => ({ Component: m.ReviewScreen })),
  },
  // «Продажи» (products plan §2.3): every role's; Hub cuts each read to the viewer's teams (a tab of the owner's alone
  // says so itself: «Рассылки»).
  { path: "sales/price", lazy: () => import("../screens/sales/PriceTab.js").then((m) => ({ Component: m.PriceTab })) },
  { path: "sales/speed", lazy: () => import("../screens/sales/SpeedTab.js").then((m) => ({ Component: m.SpeedTab })) },
  { path: "sales/list", lazy: () => import("../screens/sales/ListTab.js").then((m) => ({ Component: m.ListTab })) },
  { path: "sales/greetings", lazy: () => import("../screens/sales/GreetingsTab.js").then((m) => ({ Component: m.GreetingsTab })) },
  { path: "sales/:tab", element: <SalesRedirect /> },
  // «Деньги»: the address opens the role's tab; «Мои деньги» is the person's own, behind their right «видит свои деньги».
  { path: "money", lazy: () => import("../screens/money/index.js").then((m) => ({ Component: m.MoneyHome })) },
  { path: "money/mine", lazy: () => import("../screens/money/index.js").then((m) => ({ Component: m.MineScreen })) },
  // «Обучение» (products plan §2.3): the agent's pages the owner approved (the owner: every page, to approve).
  { path: "learn", lazy: () => import("../screens/learn/index.js").then((m) => ({ Component: m.LearnScreen })) },
  {
    path: "learn/:slug",
    handle: { detailTitle: "Материал", screenKey: (params) => params.slug ?? "" } satisfies ScreenHandle,
    lazy: () => import("../screens/learn/index.js").then((m) => ({ Component: m.LearnPageScreen })),
  },
  // «Фаны» (products package M): moved from the console; Hub answers by the viewer's teams.
  { path: "fans", lazy: () => import("../screens/fans/index.js").then((m) => ({ Component: m.FansScreen })) },
  { path: "fans/subscribers", lazy: () => import("../screens/fans/lists.js").then((m) => ({ Component: m.FansSubscribersScreen })) },
  { path: "fans/followers", lazy: () => import("../screens/fans/lists.js").then((m) => ({ Component: m.FansFollowersScreen })) },
  { path: "fans/gone", lazy: () => import("../screens/fans/lists.js").then((m) => ({ Component: m.FansGoneScreen })) },
  { path: "fans/by-spend", lazy: () => import("../screens/fans/lists.js").then((m) => ({ Component: m.FansBySpendScreen })) },
  { path: "fans/by-spend/:bucketKey", lazy: () => import("../screens/fans/lists.js").then((m) => ({ Component: m.FansBySpendListScreen })) },
  {
    path: "fans/:pageLabel/:platform/:platformUserId",
    handle: { detailTitle: "Карточка фана", screenKey: (params) => `${params.pageLabel ?? ""}/${params.platform ?? ""}/${params.platformUserId ?? ""}` } satisfies ScreenHandle,
    lazy: () => import("../screens/fans/card.js").then((m) => ({ Component: m.FanScreen })),
  },
  { path: "fans/:platform/:platformUserId", lazy: () => import("../screens/fans/card.js").then((m) => ({ Component: m.FanAnyPage })) },
  { path: "customs", lazy: () => import("../screens/customs/entry.js").then((m) => ({ Component: m.CustomsEntry })) },
  // «Аккаунт и устройства» (the console's /account until 12.11): everyone's own, from the name menu; a narrow session
  // gets the way to the password there instead of the devices and the password.
  { path: "account", ...(previewId !== null ? { element: <Navigate replace to="/today" /> }
    : { lazy: () => import("../screens/account/index.js").then((m) => ({ Component: m.AccountScreen })) }) },
  {
    path: "customs/:code",
    handle: { detailTitle: "Заказ", screenKey: (params) => params.code ?? "" } satisfies ScreenHandle,
    lazy: () => import("../screens/customs/entry.js").then((m) => ({ Component: m.CustomOrderEntry })),
  },
];

/**
 * A group of screens behind its guard. While the code of a page just opened is on its way, its placeholder stands in the
 * group's place: the frame and the sign-in around it are drawn, and `me` is asked, without waiting for the screen.
 */
const behind = (gate: ReactNode, children: RouteObject[]): RouteObject => ({ HydrateFallback: ScreenFallback, element: gate, children: keepCode(children) });

/**
 * Every address, each group behind its role guard (RoleGate): a screen of the
 * team never mounts for a chatter, nor a chatter's for the team — one rule
 * here, not one per screen. A new chatter screen is one line of `chatterScreens`
 * and one item of the menu (Shell.tsx).
 */
const screens: RouteObject[] = [
  { index: true, element: <HomeRedirect /> },
  behind(<RoleGate roles={TEAM} />, teamScreens),
  behind(<TeamGate />, leadScreens),
  behind(<RoleGate roles={CHATTER} />, chatterScreens),
  behind(<RoleGate roles={[...TEAM, ...CHATTER]} />, everyoneScreens),
  // The specimen of packages/ui: the demo and dev servers only, never a production build.
  ...(import.meta.env.DEV
    ? [{ path: "__specimen", HydrateFallback: ScreenFallback, lazy: () => import("../screens/specimen/SpecimenScreen.js").then((m) => ({ Component: m.SpecimenScreen })) }]
    : []),
  { path: "*", element: <NotFoundScreen /> },
];

const frameScreens: RouteObject[] = [
    // The extension's frame: no sign-in gate, never `me`; its requests go over the extension's port.
    { path: "frame/report", lazy: () => import("../screens/report/index.js").then((m) => ({ Component: m.FrameReportScreen })) },
    // Package R5: «Записать кастом» and «Спросить» from the extension's fan panel, in the same frame, the same way.
    { path: "frame/custom", lazy: () => import("../screens/customs/frame.js").then((m) => ({ Component: m.FrameCustomScreen })) },
    { path: "frame/ask", lazy: () => import("../screens/waiting/frame.js").then((m) => ({ Component: m.FrameAskScreen })) },
    // The launcher's «Кастомы»: Workboard's customs facts screen over the site, the same way.
    { path: "frame/customs", lazy: () => import("../screens/customs/frame.js").then((m) => ({ Component: m.FrameCustomsScreen })) },
];

export function createWorkboardRouter(page: WholePage | null) {
  whole = page !== null;
  const options = { basename: routerBase || "/" };
  // Only ChatGoose loads these documents. Never mount the website or its session gate inside a frame.
  if (frameDocument) return createBrowserRouter(frameScreens.map((route) => ({ ...route, HydrateFallback: ScreenFallback })), options);
  if (page !== null) openHome(page);
  router = createBrowserRouter([
    // Old addresses lead to new ones, whoever opens them (packages/ui/src/old-addresses.ts, one table).
    ...WORKBOARD_OLD_PATHS.map((path) => ({ path, element: <OldAddress /> })),
    // The board's demo pages (scenarios, the extension's part): the demo and dev servers only, never a production build.
    ...(import.meta.env.DEV
      ? [
        { path: "__report", HydrateFallback: ScreenFallback, lazy: () => import("../screens/report/demo.js").then((m) => ({ Component: m.ReportDemoIndex })) },
        { path: "__report/host", HydrateFallback: ScreenFallback, lazy: () => import("../host/demo.js").then((m) => ({ Component: m.HostDemo })) },
        { path: "__report/frame", HydrateFallback: ScreenFallback, lazy: () => import("../screens/report/demo.js").then((m) => ({ Component: m.ReportDemoFrame })) },
      ]
      : []),
    {
      element: (
        <AuthGate waiting={<ScreenFallback />}>
          {previewId !== null && <PreviewBar />}
          <Outlet />
        </AuthGate>
      ),
      children: [behind(<RoleGate roles={[...TEAM, ...CHATTER]} />, boardScreens)],
    },
    {
      element: (
        <AuthGate waiting={<FrameOutline />}>
          <Shell />
        </AuthGate>
      ),
      children: screens,
    },
  ], options);
  return router;
}
