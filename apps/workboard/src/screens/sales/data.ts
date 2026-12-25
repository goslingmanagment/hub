/**
 * Что продаёт — the data layer (spec §4.5); «Цена» and «Скорость ответа» are shared/sales/priceSpeed.ts.
 *
 * An adapter over its operations, each asked for the Moscow days of the period (`from`–`to`, both included):
 *   - Возврат фанов: `teamWinBackResults` (≤ 90), `teamWinBackApproaches` (owner) and the
 *     one write here, `teamWinBackApproachSave` (the console's body and texts:
 *     apps/dashboard/src/pages/team/TeamWinBackPage.tsx:141-178, api/team.ts:89-98);
 *   - Приветствия и охват: `teamGreetings` (≤ 31), `teamEmptyHours` (≤ 31);
 *   - Список продаж: `teamSalesList`, a page of it at a time.
 *
 * Another period is drawn at once: what was shown stays, pale, while its answer comes (`keepShown`), and the answers one
 * press away are asked for before it (./ahead.ts).
 *
 * `readWindow` (shared/sales/window.ts) cuts the period to what Hub reads. The page filter narrows the pages here, in
 * the browser (Hub reads every page the viewer reaches); a chatter's numbers cover all pages (Hub has no chatter × page
 * split yet).
 *
 * Query keys start with "sales".
 */
import { infiniteQueryOptions } from "@tanstack/react-query";
import type { KernelOperationResponse, TeamSaleHomeFilterWire, TeamSalesListResponse } from "@agency_hub_core/contracts";
import { millsToNumber, sumMills } from "@agency_hub_core/shared";
import { addDays, type MoscowDay } from "@agency_hub_core/look/moscow";
import { kernel } from "@/shared/hub";
import { salesWindowQuery, type ReadWindow } from "@/shared/sales/window";

// ------------------------------------------------------------- Shared shapes

/** By what a list is cut: the address keeps it (`?by=chatters`). */
export type SalesBy = "pages" | "chatters";

/** A share and its sample: «24 % — 42 из 173». */
export interface Rate {
  hits: number;
  of: number;
}

export function share(rate: Rate): number | null {
  return rate.of > 0 ? rate.hits / rate.of : null;
}

// ------------------------------------------------------------------ Win-back

export interface WinBackCounts {
  /** The chatter picked the approach. */
  attempts: number;
  /** … and wrote to the fan within 48 hours: the funnel's base. */
  sent: number;
  /** Of the written, those 72 hours old, and of them the answered. */
  matured72h: number;
  replied72h: number;
  /** Of the written, those 7 days old, and of them the paying. */
  matured7d: number;
  bought7d: number;
  /** Of the written, those 30 days old, and what those fans paid in the 30 days (gross). */
  matured30d: number;
  spent30dMills: number;
}

export interface WinBackLine {
  key: string;
  kind: "approach" | "chatter";
  id: number;
  name: string;
  /** An approach: whether chatters see it now (null: the viewer may not read the list). A chatter: null. */
  active: boolean | null;
  /** An approach: its place in the extension's list, 1… (null: the list is not known). */
  order: number | null;
  /** An approach as the list has it (for the one write). */
  approach: Approach | null;
  counts: WinBackCounts;
  /** The other cut: an approach's chatters, a chatter's approaches. */
  parts: WinBackLine[];
}

export interface WinBackView {
  from: string;
  to: string;
  all: WinBackCounts;
  approaches: WinBackLine[];
  chatters: WinBackLine[];
}

type WinBackRow = KernelOperationResponse<"teamWinBackResults">["rows"][number];
export type Approach = KernelOperationResponse<"teamWinBackApproaches">["approaches"][number];

export const NO_COUNTS: WinBackCounts = { attempts: 0, sent: 0, matured72h: 0, replied72h: 0, matured7d: 0, bought7d: 0, matured30d: 0, spent30dMills: 0 };

function sumWinBack(rows: ReadonlyArray<WinBackCounts>): WinBackCounts {
  const total = { ...NO_COUNTS };
  for (const row of rows) {
    total.attempts += row.attempts;
    total.sent += row.sent;
    total.matured72h += row.matured72h;
    total.replied72h += row.replied72h;
    total.matured7d += row.matured7d;
    total.bought7d += row.bought7d;
    total.matured30d += row.matured30d;
  }
  total.spent30dMills = millsToNumber(sumMills(rows.map((row) => row.spent30dMills)));
  return total;
}

function countsOf(row: WinBackRow): WinBackCounts {
  return {
    attempts: row.attempts,
    sent: row.sent,
    matured72h: row.matured72h,
    replied72h: row.replied72h,
    matured7d: row.matured7d,
    bought7d: row.bought7d,
    matured30d: row.matured30d,
    spent30dMills: row.spent30dMills,
  };
}

/** Written, but their 7 days are not over: their purchase is not counted yet. Pure. */
export function ripening(counts: WinBackCounts): number {
  return Math.max(0, counts.sent - counts.matured7d);
}

/**
 * The results by approach and by chatter. With the owner's list every approach
 * of it has a row — one nobody picked in the period too (zeros), so the list
 * and its on/off live in the same table (spec r2) — with its place in the list.
 */
export function winBackView(rows: readonly WinBackRow[], approaches: readonly Approach[] | undefined, window: { from: string; to: string }): WinBackView {
  const listed = new Map((approaches ?? []).map((approach, index) => [approach.id, { approach, order: index + 1 }]));
  const group = (kind: "approach" | "chatter"): WinBackLine[] => {
    const byId = new Map<number, WinBackRow[]>();
    for (const row of rows) {
      const id = kind === "approach" ? row.approachId : row.userId;
      const list = byId.get(id);
      if (list) list.push(row);
      else byId.set(id, [row]);
    }
    const lines: WinBackLine[] = [...byId.entries()].map(([id, own]) => {
      const first = own[0]!;
      const known = kind === "approach" ? listed.get(id) : undefined;
      return {
        key: `${kind}:${id}`,
        kind,
        id,
        name: kind === "approach" ? known?.approach.label ?? first.approach : first.username,
        active: known ? known.approach.active : null,
        order: known?.order ?? null,
        approach: known?.approach ?? null,
        counts: sumWinBack(own.map(countsOf)),
        parts: own.map((row) => {
          const part = kind === "approach" ? undefined : listed.get(row.approachId);
          return {
            key: kind === "approach" ? `chatter:${row.userId}` : `approach:${row.approachId}`,
            kind: kind === "approach" ? "chatter" as const : "approach" as const,
            id: kind === "approach" ? row.userId : row.approachId,
            name: kind === "approach" ? row.username : part?.approach.label ?? row.approach,
            active: part ? part.approach.active : null,
            order: part?.order ?? null,
            approach: part?.approach ?? null,
            counts: countsOf(row),
            parts: [],
          };
        }),
      };
    });
    if (kind === "approach") {
      for (const [id, { approach, order }] of listed) {
        if (byId.has(id)) continue;
        lines.push({ key: `approach:${id}`, kind, id, name: approach.label, active: approach.active, order, approach, counts: { ...NO_COUNTS }, parts: [] });
      }
    }
    return lines;
  };
  return { from: window.from, to: window.to, all: sumWinBack(rows.map(countsOf)), approaches: group("approach"), chatters: group("chatter") };
}

/**
 * The last week whose purchases are counted (spec r2, D9): a 14-day read up to
 * today has every attempt older than 7 days matured — those written 7–13 days
 * ago, about one calendar week back. Pure.
 */
export function maturedWeek(rows: readonly WinBackRow[], today: MoscowDay): { from: MoscowDay; to: MoscowDay; bought7d: number; matured7d: number } {
  const total = sumWinBack(rows.map(countsOf));
  return { from: addDays(today, -(LAST_MATURED_DAYS - 1)), to: addDays(today, -7), bought7d: total.bought7d, matured7d: total.matured7d };
}

/** The read behind «the last matured week». */
export const LAST_MATURED_DAYS = 14;

/** That read as a window: 14 days up to today. */
export function lastMaturedWindow(today: MoscowDay): ReadWindow {
  return { from: addDays(today, -(LAST_MATURED_DAYS - 1)), to: today, exact: true, clipped: false, beyond: false };
}

export const winBackQuery = (window: ReadWindow, enabled = true) =>
  salesWindowQuery("win-back", window, (query, signal) => kernel.teamWinBackResults({ query }, { signal }), enabled);

// --------------------------------------------------- Greetings and coverage

type GreetingsResponse = KernelOperationResponse<"teamGreetings">;
export type GreetingsPage = GreetingsResponse["pages"][number];
export type Broadcast = GreetingsResponse["broadcasts"][number];
type EmptyHoursResponse = KernelOperationResponse<"teamEmptyHours">;
export type EmptyHoursPage = EmptyHoursResponse["pages"][number];

export interface GreetingsTotals {
  newSubscribers: number;
  greeted: number;
  boughtGreeted: number;
  notGreeted: number;
  boughtNotGreeted: number;
  /** Subscribed less than 7 days ago: their purchases may still come. */
  recent: number;
}

export interface GreetingsView {
  from: string;
  to: string;
  pages: GreetingsPage[];
  broadcasts: Broadcast[];
  totals: GreetingsTotals;
  /** Hub's list holds its latest 100 broadcasts only: older ones of the period may be missing. */
  listCut: boolean;
}

/** Hub's longest broadcast list (contracts: TEAM_BROADCASTS_MAX). */
export const BROADCASTS_MAX = 100;

export function greetingsView(data: GreetingsResponse, page: string | null): GreetingsView {
  const pages = data.pages.filter((one) => page === null || one.pageLabel === page);
  const totals: GreetingsTotals = {
    newSubscribers: pages.reduce((sum, one) => sum + one.newSubscribers, 0),
    greeted: pages.reduce((sum, one) => sum + one.greeted, 0),
    boughtGreeted: pages.reduce((sum, one) => sum + one.boughtGreeted, 0),
    notGreeted: pages.reduce((sum, one) => sum + Math.max(0, one.newSubscribers - one.greeted), 0),
    boughtNotGreeted: pages.reduce((sum, one) => sum + one.boughtNotGreeted, 0),
    recent: pages.reduce((sum, one) => sum + one.recent, 0),
  };
  return {
    from: data.from,
    to: data.to,
    pages,
    broadcasts: data.broadcasts.filter((one) => page === null || one.pageLabel === page),
    totals,
    listCut: data.broadcasts.length >= BROADCASTS_MAX,
  };
}

export interface EmptyHoursLine extends EmptyHoursPage {
  /** Days the page is counted for (from its first shift in the extension): how often an hour of the clock could be empty. */
  daysCounted: number;
}

export interface CoverageView {
  from: string;
  to: string;
  pages: EmptyHoursLine[];
  /** Pages counted (with shifts in the extension), together. */
  totals: { hoursWithFans: number; emptyHours: number; fans: number; payers: number; waitedOverHour: number; waitedNetMills: number };
}

const DAY_MS = 86_400_000;

export function coverageView(data: EmptyHoursResponse, page: string | null): CoverageView {
  const windowStart = Date.parse(data.from);
  const windowEnd = Date.parse(data.to);
  const pages = data.pages
    .filter((one) => page === null || one.pageLabel === page)
    .map((one) => {
      const start = one.shiftsSince === null ? windowEnd : Math.max(windowStart, Date.parse(one.shiftsSince));
      return { ...one, daysCounted: Math.max(1, Math.ceil((windowEnd - start) / DAY_MS)) };
    });
  const counted = pages.filter((one) => one.shiftsSince !== null);
  return {
    from: data.from,
    to: data.to,
    pages,
    totals: {
      hoursWithFans: counted.reduce((sum, one) => sum + one.hoursWithFans, 0),
      emptyHours: counted.reduce((sum, one) => sum + one.emptyHours, 0),
      fans: counted.reduce((sum, one) => sum + one.fans, 0),
      payers: counted.reduce((sum, one) => sum + one.payers, 0),
      waitedOverHour: counted.reduce((sum, one) => sum + one.waitedOverHour, 0),
      waitedNetMills: millsToNumber(sumMills(counted.map((one) => one.waitedNetMills))),
    },
  };
}

export const greetingsQuery = (window: ReadWindow) => salesWindowQuery("greetings", window, (query, signal) => kernel.teamGreetings({ query }, { signal }));

export const emptyHoursQuery = (window: ReadWindow) => salesWindowQuery("empty-hours", window, (query, signal) => kernel.teamEmptyHours({ query }, { signal }));

// ------------------------------------------------------------- Список продаж

export interface SalesListAsked { from: MoscowDay; to: MoscowDay; page: string | null; home: TeamSaleHomeFilterWire }

/**
 * Until it comes, the same list of the days left stays: never another page's sales nor those under another filter, and
 * not an empty one — it would say of the chosen days that nothing was sold.
 */
export const salesListQuery = ({ from, to, page, home }: SalesListAsked) => infiniteQueryOptions({
  meta: { suppressGlobalError: true },
  queryKey: ["sales", "list", from, to, page, home] as const,
  queryFn: ({ pageParam, signal }) => kernel.teamSalesList({ query: { from, to, home, offset: pageParam, ...(page ? { pageLabel: page } : {}) } }, { signal }),
  initialPageParam: 0,
  getNextPageParam: (last: TeamSalesListResponse) => last.nextOffset ?? undefined,
  placeholderData: (shown, query) => (query?.queryKey[4] === page && query.queryKey[5] === home && shown?.pages[0]?.counts.all ? shown : undefined),
  staleTime: 60_000,
});
