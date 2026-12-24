import { FAN_PULSE_QUEUES } from "./spender-retention.ts";
import { businessDateToUtcStart, diffBusinessDays, isValidBusinessDateString, moscowDayOfMs, parseBusinessDate } from "./time.ts";

/**
 * Workboard's page that comes with its first answers inside (`workboardBoot`, apps/runtime/src/api/workboard-document.ts):
 * the ONE table of what each address reads first. The server asks for these addresses itself and writes the answers into
 * the page; the client (apps/workboard/src/shared/bootFetch.ts) takes one only when a screen asks for exactly the same
 * address, so a row that drifts from its screen costs a read and shows nothing wrong. `tests/workboard-boot-plan.test.ts`
 * holds the rows to the screens' own windows and to the SDK's addresses.
 *
 * Any read may stand here, the ledger's too: the server asks as the person, with their own cookie, and a slow answer is
 * left to the screen.
 */

const BASE = "/workboard";

export const WORKBOARD_BOOT_LIVE = "/api/v1/workboard/live?wait=0";
export const WORKBOARD_BOOT_ME = "/api/v1/auth/me";
export const WORKBOARD_BOOT_NAV = "/api/v1/workboard/nav";
/** How the person arranged «Сегодня». */
export const WORKBOARD_BOOT_HOME = "/api/v1/account/home-preferences";
const NAV = WORKBOARD_BOOT_NAV;

/** The longest window of the shift and sales reads (contracts: CHATTER_STATS_MAX_DAYS, TEAM_SALES_MAX_DAYS). */
const READ_MAX_DAYS = 31;
/** The longest range an address may name (packages/ui/src/period.ts PERIOD_MAX_DAYS). */
const RANGE_MAX_DAYS = 366;

/** An address inside Workboard, without its base. */
export interface WorkboardBootAddress {
  path: string;
  search: URLSearchParams;
}

/** Who opened the page, as the screens see them (apps/workboard/src/shared/useMe.ts). */
export interface WorkboardBootViewer {
  /** Null — no Workboard screen is theirs (a content manager). */
  role: "owner" | "team_lead" | "chatter" | null;
  leads: boolean;
  canReactivate: boolean;
}

export interface WorkboardBootPlan {
  reads: string[];
  /** Vite's names (its manifest's keys) of the screen's further chunks, known once the viewer is. */
  chunks: string[];
}

/**
 * The address of a page that may carry its first answers; null — the plain page: the extension's frames (their data comes
 * over the port), the owner's «Глазами чаттера» (it reads as somebody else), the specimens and assets.
 * The same cut as the client's `documentAt` (apps/workboard/src/app/documentPath.ts).
 */
export function workboardBootAddress(url: string): WorkboardBootAddress | null {
  const [pathname = "", query = ""] = url.split("?", 2);
  if (pathname !== BASE && !pathname.startsWith(`${BASE}/`)) return null;
  const path = pathname.slice(BASE.length);
  const section = path.split("/")[1] ?? "";
  if (section === "frame" || section === "assets" || section.startsWith("__")) return null;
  if (/^\/preview(?:\/|$)/i.test(path)) return null;
  return { path: path.replace(/\/+$/, "") || "/", search: new URLSearchParams(query) };
}

/**
 * What the page comes with before anyone knows who opened it, in this order. The cursor of the live channel is for
 * Workboard's frame (`consumeBootLive`): the «Отчёт» board has none around it, and its own poll takes no cursor.
 */
export function workboardBootFirst({ path }: WorkboardBootAddress): string[] {
  return /^\/report(?:\/|$)/.test(path) ? [WORKBOARD_BOOT_ME] : [WORKBOARD_BOOT_LIVE, WORKBOARD_BOOT_ME];
}

/** The viewer from the answer of `me`. */
export function workboardBootViewer(me: {
  user: { role: string };
  teams?: { lead: readonly unknown[] } | undefined;
}): WorkboardBootViewer {
  const own = me.user.role;
  const role = own === "owner" || own === "team_lead" || own === "chatter" ? own : null;
  const leadsByRecords = (me.teams?.lead.length ?? 0) > 0;
  return {
    role,
    leads: role === "owner" || role === "team_lead" || leadsByRecords,
    canReactivate: role === "owner" || role === "chatter" || leadsByRecords,
  };
}

const read = (path: string, query: Record<string, string | number> = {}) => {
  const search = new URLSearchParams(Object.entries(query).map(([key, value]) => [key, String(value)])).toString();
  return search === "" ? path : `${path}?${search}`;
};

const addDays = (day: string, days: number) => new Date(businessDateToUtcStart(day, "UTC").getTime() + days * 86_400_000).toISOString().slice(0, 10);

/** The Monday of the week a Moscow day belongs to. */
export function mondayOf(day: string): string {
  const { year, month, day: date } = parseBusinessDate(day);
  return addDays(day, -((new Date(Date.UTC(year, month - 1, date)).getUTCDay() + 6) % 7));
}

/** The address's period, both days included, and how many days the shift reads ask for (`parsePeriod` + `shiftsWindow`). */
export function workboardPeriodOf(search: URLSearchParams, today: string): { from: string; to: string; days: number } {
  const week = (monday: string) => ({ from: monday, to: addDays(monday, 6), days: 7 });
  const named = search.get("week") ?? "";
  if (isValidBusinessDateString(named)) return week(mondayOf(named) > today ? mondayOf(today) : mondayOf(named));
  const days = Number(search.get("days"));
  if (days === 14 || days === 30) return { from: addDays(today, 1 - days), to: today, days };
  const from = search.get("from") ?? "";
  const asked = search.get("to") ?? "";
  if (isValidBusinessDateString(from) && isValidBusinessDateString(asked)) {
    const to = asked > today ? today : asked;
    if (from <= to) {
      const whole = Math.min(diffBusinessDays(from, to), RANGE_MAX_DAYS);
      return { from: addDays(to, 1 - whole), to, days: Math.min(whole, READ_MAX_DAYS) };
    }
  }
  return week(mondayOf(today));
}

const pageOf = (search: URLSearchParams): Record<string, string> => {
  const page = search.get("page");
  return page && page !== "all" ? { pageLabel: page } : {};
};

const shiftDays = ({ search }: WorkboardBootAddress, today: string) => {
  const { days, to } = workboardPeriodOf(search, today);
  return { days, until: to };
};

/** «Отчёты» of one person (`?person=`, a login of theirs). */
const personOf = (search: URLSearchParams): Record<string, number> => {
  const person = Number(search.get("person"));
  return Number.isInteger(person) && person > 0 ? { userId: person } : {};
};

/** Whether «Реактивация» opens one page or «Источники» (shared/reactivation.ts): ask for the pages alone, no counts. */
const pulseOpened = (search: URLSearchParams): boolean =>
  search.has("pulsePage") || search.has("source") || search.get("mode") === "sources";

/**
 * The first part of the page's queue (`partsQuery`, screens/fans/pulse/pageData.ts), when the address names a page. With
 * no queue in the address and nobody on «На смену» the screen asks for everyone instead: only the directory knows that.
 */
function pulseReads(search: URLSearchParams): string[] {
  const page = search.get("pulsePage");
  if (!page || search.has("source") || search.get("mode") === "sources") return [];
  const requested = search.get("queue");
  const queue = FAN_PULSE_QUEUES.find((name) => name === requested) ?? "shift";
  return [read(`/api/v1/fan-pulse/${encodeURIComponent(page)}`, { queue, limit: 50 })];
}

/** «Что продаёт»: the period's days as far back as Hub reads (`readWindow`, screens/sales/window.ts). */
function salesReads({ search }: WorkboardBootAddress, today: string, tab: "ppv" | "replies"): string[] {
  const period = workboardPeriodOf(search, today);
  const from = addDays(today, 1 - Math.min(diffBusinessDays(period.from, today), READ_MAX_DAYS));
  const to = period.to < today ? period.to : today;
  return to < from ? [] : [read(`/api/v1/team/sales/${tab}`, { from, to })];
}

/** A shift's start as its address says it: a Moscow minute, or an instant (`parseShiftKey`, shared/links.tsx). */
function shiftStart(key: string): string | null {
  try {
    const text = decodeURIComponent(key);
    const at = new Date(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(text) ? `${text}:00+03:00` : text);
    return Number.isNaN(at.getTime()) ? null : at.toISOString();
  } catch {
    return null;
  }
}

const screen = (name: string) => `src/screens/${name}.tsx`;

/** Static assets only. The extension's frames get no session, boot plan or API answers from a document. */
export function workboardFrameChunks(path: string): string[] {
  switch (path) {
    case "/workboard/frame/report": return [screen("report/index")];
    case "/workboard/frame/ask": return [screen("waiting/frame")];
    // Its form is a part of the board's code, behind the frame's own file.
    case "/workboard/frame/custom": return [screen("customs/frame"), screen("customs/index")];
    case "/workboard/frame/customs": return [screen("customs/frame")];
    // All of them: it is made long before anything is opened in it.
    case "/workboard/frame/host":
      return ["src/host/HostFrame.tsx", screen("report/index"), screen("waiting/frame"), screen("customs/frame"), screen("customs/index"), screen("customs/facts")];
    default: return [];
  }
}

interface BootScreen {
  at: RegExp;
  /** The chunks this address loads whoever opens it. */
  chunks: string[];
  plan(input: { address: WorkboardBootAddress; match: RegExpExecArray; viewer: WorkboardBootViewer; today: string }): WorkboardBootPlan;
}

/** Load the route while signing in, even when only the client knows which data to ask for. */
const route = (at: RegExp, name: string, ...reads: string[]): BootScreen => ({
  at,
  chunks: [screen(name)],
  plan: () => ({ reads: [NAV, ...reads], chunks: [] }),
});

const journal = [screen("shifts/index"), screen("shifts/StudioSales")];

const SCREENS: readonly BootScreen[] = [
  {
    // «Сегодня». Someone who leads a team and is not the owner has both parts (`?home=`, screens/today/index.tsx).
    at: /^\/(?:today)?$/,
    chunks: [screen("today/index"), screen("today/HomeHeader")],
    plan({ address: { search }, viewer: { role, leads }, today }) {
      const home = search.get("home");
      const mine = role !== "owner" && (home === "mine" || (role === "chatter" && home === null));
      return leads && !mine ? {
        // Owner.tsx always reads these seven days, even when the table shows a different period.
        reads: [
          NAV, "/api/v1/workboard/today", read("/api/v1/team/shift-sales", { days: 7, until: today, with: "numbers" }),
          read("/api/v1/matters", { state: "open", limit: 500 }), read("/api/v1/team/shift-reports", { days: 7, until: today, only: "totals" }),
        ],
        chunks: [...journal, screen("today/Team"), screen("today/Owner")],
      } : {
        reads: [
          NAV, "/api/v1/workboard/today", read("/api/v1/account/shift-journal", { days: 7 }), WORKBOARD_BOOT_HOME,
          "/api/v1/account/shift-live",
        ],
        chunks: [screen("today/Personal")],
      };
    },
  },
  {
    // «Смены»: a chatter's are their own, anyone else's the journal of their teams (screens/shifts/entry.tsx).
    at: /^\/shifts(?:\/mine)?$/,
    chunks: [screen("shifts/entry")],
    plan({ address, viewer, today }) {
      const window = shiftDays(address, today);
      return viewer.role === "chatter"
        ? {
          reads: [NAV, read("/api/v1/account/shift-journal", window), ...(window.until >= today ? ["/api/v1/account/shift-live"] : [])],
          chunks: [screen("my-shifts/index")],
        }
        : { reads: [NAV, read("/api/v1/team/shift-sales", { ...window, ...pageOf(address.search), with: "numbers" })], chunks: journal };
    },
  },
  {
    at: /^\/shifts\/team$/,
    chunks: journal,
    plan: ({ address, today }) => ({ reads: [NAV, read("/api/v1/team/shift-sales", { ...shiftDays(address, today), ...pageOf(address.search), with: "numbers" })], chunks: [] }),
  },
  route(/^\/shifts\/schedule$/, "shifts/Schedule", "/api/v1/workboard/today"),
  {
    // «Отчёты»: the same read whoever opens it; Hub cuts it to their teams and their own.
    at: /^\/shifts\/reports$/,
    chunks: [screen("shift-reports/index")],
    plan: ({ address, today }) => ({
      reads: [NAV, read("/api/v1/team/shift-reports", { ...shiftDays(address, today), ...pageOf(address.search), ...personOf(address.search) })],
      chunks: [],
    }),
  },
  {
    // «Разбор смены».
    at: /^\/shifts\/([1-9]\d{0,14})\/([^/]+)$/,
    chunks: [screen("review/index"), screen("review/studio/Preview"), screen("review/studio/Review")],
    plan({ match }) {
      const at = shiftStart(match[2]!);
      return { reads: at === null ? [NAV] : [NAV, read("/api/v1/team/shift-review/summary", { userId: match[1]!, at })], chunks: [] };
    },
  },
  {
    // `/sales` opens its first tab.
    at: /^\/sales(?:\/price)?$/,
    chunks: [screen("sales/PriceTab")],
    plan: ({ address, today }) => ({ reads: [NAV, ...salesReads(address, today, "ppv")], chunks: [] }),
  },
  {
    at: /^\/sales\/speed$/,
    chunks: [screen("sales/SpeedTab")],
    plan: ({ address, today }) => ({ reads: [NAV, ...salesReads(address, today, "replies")], chunks: [] }),
  },
  route(/^\/sales\/list$/, "sales/ListTab"),
  route(/^\/sales\/greetings$/, "sales/GreetingsTab"),
  route(/^\/sales\/(?:mass|win-back)$/, "sales/team"),
  {
    at: /^\/team$/,
    chunks: [screen("team/TeamScreen")],
    plan({ address: { search }, viewer, today }) {
      const { from, to } = workboardPeriodOf(search, today);
      const summary = viewer.leads && diffBusinessDays(from, to) <= READ_MAX_DAYS;
      return { reads: summary ? [NAV, read("/api/v1/team/people-summary", { from, to, ...pageOf(search) })] : [NAV], chunks: [] };
    },
  },
  route(/^\/team\/newcomers$/, "team/Newcomers"),
  route(/^\/team\/[^/]+(?:\/[^/]+)?$/, "team/PersonRoute"),
  route(/^\/fans$/, "fans/index", "/api/v1/fans/pages"),
  route(/^\/fans\/(?:subscribers|followers|gone|by-spend(?:\/[^/]+)?)$/, "fans/lists", "/api/v1/fans/pages"),
  route(/^\/fans\/[^/]+\/[^/]+(?:\/[^/]+)?$/, "fans/card"),
  // Money screens come with code alone so far; their first reads may be added like any other's.
  route(/^\/money(?:\/mine)?$/, "money/index"),
  route(/^\/money\/(?:debts|reports)$/, "payouts/index"),
  route(/^\/money\/pots$/, "pots/index"),
  route(/^\/learn(?:\/[^/]+)?$/, "learn/index"),
  route(/^\/start$/, "start/index"),
  route(/^\/account$/, "account/index"),
  {
    at: /^\/waiting$/,
    chunks: [screen("waiting/entry")],
    plan: ({ viewer: { leads } }) => leads
      ? { reads: [NAV, read("/api/v1/matters", { state: "open", limit: 500 }), "/api/v1/matters/waiting", "/api/v1/pages"], chunks: [screen("waiting/index")] }
      : { reads: [NAV, read("/api/v1/matters", { state: "open", limit: 500, view: "inbox" })], chunks: [] },
  },
  {
    at: /^\/customs(?:\/[^/]+)?$/,
    chunks: [screen("customs/entry")],
    plan: () => ({ reads: [NAV, "/api/v1/custom-orders"], chunks: [] }),
  },
  {
    // «Реактивация» (Пульс).
    at: /^\/reactivation$/,
    chunks: [screen("fans/pulse/index")],
    plan: ({ address: { search }, viewer }) => ({
      reads: viewer.canReactivate
        ? [NAV, pulseOpened(search) ? read("/api/v1/fan-pulse", { counts: "0" }) : "/api/v1/fan-pulse", ...pulseReads(search)]
        : [NAV],
      chunks: [],
    }),
  },
  {
    // The «Отчёт» board is the whole window: no menu around it, so no read for one.
    at: /^\/report(?:\/(\d{1,15}))?$/,
    chunks: [screen("report/index")],
    plan: ({ match }) => ({ reads: [match[1] === undefined ? "/api/v1/shift-reports/current" : `/api/v1/shift-reports/${Number(match[1])}`], chunks: [] }),
  },
];

const screenAt = (path: string) => {
  for (const one of SCREENS) {
    const match = one.at.exec(path);
    if (match) return { one, match };
  }
  return null;
};

/** Vite's names of the chunks an address loads whoever opens it: preloaded before the viewer is known. */
export function workboardBootChunks({ path }: WorkboardBootAddress): readonly string[] {
  return screenAt(path)?.one.chunks ?? [];
}

/** What the address's screen reads first for this viewer; any other screen of the frame, its menu alone. */
export function workboardBootPlan(address: WorkboardBootAddress, viewer: WorkboardBootViewer, now: number): WorkboardBootPlan {
  if (viewer.role === null) return { reads: [], chunks: [] };
  const found = screenAt(address.path);
  return found === null ? { reads: [NAV], chunks: [] }
    : found.one.plan({ address, match: found.match, viewer, today: moscowDayOfMs(now) });
}
