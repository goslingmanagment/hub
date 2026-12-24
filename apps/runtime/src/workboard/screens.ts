import { CHATTER_STATS_MAX_DAYS } from "@agency_hub_core/contracts";
import { businessDateToUtcStart, diffBusinessDays, isValidBusinessDateString, mondayOf } from "@agency_hub_core/shared";

/**
 * Workboard's addresses as Hub reads them when it sends the page (api/workboard-document.ts): which of them may carry a
 * snapshot, the period one names and the chunks its screen is made of. A chunk that is not here is loaded by the page
 * itself, a moment later.
 */

const BASE = "/workboard";

/** The longest range an address may name (packages/ui/src/period.ts PERIOD_MAX_DAYS). */
const RANGE_MAX_DAYS = 366;

/** An address inside Workboard, without its base. */
export interface WorkboardAddress {
  path: string;
  search: URLSearchParams;
}

/** Who opened the page, as the screens see them (apps/workboard/src/shared/useMe.ts). */
interface WorkboardOpener {
  /** Null — no Workboard screen is theirs (a content manager). */
  role: "owner" | "team_lead" | "chatter" | null;
  leads: boolean;
}

/**
 * The address of a page that may carry a snapshot; null — the plain page: the extension's frames (their data comes over
 * the port), the owner's «Глазами чаттера» (it reads as somebody else), the specimens and assets.
 * The same cut as the client's `documentAt` (apps/workboard/src/app/documentPath.ts).
 */
export function workboardAddressOf(url: string): WorkboardAddress | null {
  const [pathname = "", query = ""] = url.split("?", 2);
  if (pathname !== BASE && !pathname.startsWith(`${BASE}/`)) return null;
  const path = pathname.slice(BASE.length);
  const section = path.split("/")[1] ?? "";
  if (section === "frame" || section === "assets" || section.startsWith("__")) return null;
  if (/^\/preview(?:\/|$)/i.test(path)) return null;
  return { path: path.replace(/\/+$/, "") || "/", search: new URLSearchParams(query) };
}

/** Who opened it, from the answer of `me`. */
export function workboardOpenerOf(me: { user: { role: string }; teams?: { lead: readonly unknown[] } | undefined }): WorkboardOpener {
  const own = me.user.role;
  const role = own === "owner" || own === "team_lead" || own === "chatter" ? own : null;
  return { role, leads: role === "owner" || role === "team_lead" || (me.teams?.lead.length ?? 0) > 0 };
}

const addDays = (day: string, days: number) => new Date(businessDateToUtcStart(day, "UTC").getTime() + days * 86_400_000).toISOString().slice(0, 10);

/** The address's period, both days included, and how many days of it the shifts are read for (`parsePeriod`, packages/ui/src/period.ts). */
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
      return { from: addDays(to, 1 - whole), to, days: Math.min(whole, CHATTER_STATS_MAX_DAYS) };
    }
  }
  return week(mondayOf(today));
}

const screen = (name: string) => `src/screens/${name}.tsx`;
const JOURNAL = [screen("shifts/index"), screen("shifts/StudioSales")];

/** The extension's frame of this path: the chunks of its screen. */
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

const TODAY = /^\/(?:today)?$/;

/** Whether «Сегодня» at this address is the person's own day. Whoever leads a team and is not the owner has both parts (`?home=`, screens/today/index.tsx). */
const ownDay = (search: URLSearchParams, { role, leads }: WorkboardOpener): boolean => {
  const home = search.get("home");
  return !leads || (role !== "owner" && (home === "mine" || (role === "chatter" && home === null)));
};

/** The page is somebody's own «Сегодня»: it comes with how they arranged it. */
export const workboardOwnDay = ({ path, search }: WorkboardAddress, opener: WorkboardOpener): boolean =>
  opener.role !== null && TODAY.test(path) && ownDay(search, opener);

interface ScreenChunks {
  at: RegExp;
  /** Whoever opens it, by Vite's names (its manifest's keys). */
  chunks: readonly string[];
  /** The further ones, once it is known who did. */
  of?(opener: WorkboardOpener, search: URLSearchParams): readonly string[];
}

/** The first that matches. */
const SCREENS: readonly ScreenChunks[] = [
  {
    at: TODAY,
    chunks: [screen("today/index"), screen("today/HomeHeader")],
    of: (opener, search) => (ownDay(search, opener) ? [screen("today/Personal")] : [...JOURNAL, screen("today/Team"), screen("today/Owner")]),
  },
  // «Смены»: a chatter's are their own, anyone else's the journal of their teams (screens/shifts/entry.tsx).
  { at: /^\/shifts(?:\/mine)?$/, chunks: [screen("shifts/entry")], of: ({ role }) => (role === "chatter" ? [screen("my-shifts/index")] : JOURNAL) },
  { at: /^\/shifts\/team$/, chunks: JOURNAL },
  { at: /^\/shifts\/schedule$/, chunks: [screen("shifts/Schedule")] },
  { at: /^\/shifts\/reports$/, chunks: [screen("shift-reports/index")] },
  { at: /^\/shifts\/[1-9]\d{0,14}\/[^/]+$/, chunks: [screen("review/index"), screen("review/studio/Preview"), screen("review/studio/Review")] },
  { at: /^\/sales(?:\/price)?$/, chunks: [screen("sales/PriceTab")] },
  { at: /^\/sales\/speed$/, chunks: [screen("sales/SpeedTab")] },
  { at: /^\/sales\/list$/, chunks: [screen("sales/ListTab")] },
  { at: /^\/sales\/greetings$/, chunks: [screen("sales/GreetingsTab")] },
  { at: /^\/sales\/(?:mass|win-back)$/, chunks: [screen("sales/team")] },
  { at: /^\/team$/, chunks: [screen("team/TeamScreen")] },
  { at: /^\/team\/newcomers$/, chunks: [screen("team/Newcomers")] },
  { at: /^\/team\/[^/]+(?:\/[^/]+)?$/, chunks: [screen("team/PersonRoute")] },
  { at: /^\/fans$/, chunks: [screen("fans/index")] },
  { at: /^\/fans\/(?:subscribers|followers|gone|by-spend(?:\/[^/]+)?)$/, chunks: [screen("fans/lists")] },
  { at: /^\/fans\/[^/]+\/[^/]+(?:\/[^/]+)?$/, chunks: [screen("fans/card")] },
  { at: /^\/money(?:\/mine)?$/, chunks: [screen("money/index")] },
  { at: /^\/money\/(?:debts|reports)$/, chunks: [screen("payouts/index")] },
  { at: /^\/money\/pots$/, chunks: [screen("pots/index")] },
  { at: /^\/learn(?:\/[^/]+)?$/, chunks: [screen("learn/index")] },
  { at: /^\/start$/, chunks: [screen("start/index")] },
  { at: /^\/account$/, chunks: [screen("account/index")] },
  { at: /^\/waiting$/, chunks: [screen("waiting/entry")], of: ({ leads }) => (leads ? [screen("waiting/index")] : []) },
  { at: /^\/customs(?:\/[^/]+)?$/, chunks: [screen("customs/entry")] },
  { at: /^\/reactivation$/, chunks: [screen("fans/pulse/index")] },
  { at: /^\/report(?:\/\d{1,15})?$/, chunks: [screen("report/index")] },
];

/** The chunks an address loads whoever opens it: preloaded before that is known. */
export const workboardChunksOf = ({ path }: WorkboardAddress): readonly string[] => SCREENS.find(({ at }) => at.test(path))?.chunks ?? [];

/** The chunks its screen loads for whoever opened it. */
export const workboardChunksFor = ({ path, search }: WorkboardAddress, opener: WorkboardOpener): readonly string[] =>
  (opener.role === null ? [] : SCREENS.find(({ at }) => at.test(path))?.of?.(opener, search) ?? []);
