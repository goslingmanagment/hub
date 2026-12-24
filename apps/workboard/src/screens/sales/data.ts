/**
 * Что продаёт — the data layer (spec §4.5). The screens read only this file.
 *
 * An adapter over its operations, each asked for the Moscow days of the period (`from`–`to`, both included):
 *   - Цена: `teamSalesPpv` (≤ 31 days) — PPVs by page, by chatter (`chatters[]`) and price;
 *   - Скорость ответа: `teamSalesReplies` (≤ 31) — reply delay against a purchase within 24 h;
 *   - Возврат фанов: `teamWinBackResults` (≤ 90), `teamWinBackApproaches` (owner) and the
 *     one write here, `teamWinBackApproachSave` (the console's body and texts:
 *     apps/dashboard/src/pages/team/TeamWinBackPage.tsx:141-178, api/team.ts:89-98);
 *   - Приветствия и охват: `teamGreetings` (≤ 31), `teamEmptyHours` (≤ 31);
 *   - Список продаж: `teamSalesList`, a page of it at a time.
 *
 * Another period is drawn at once: what was shown stays, pale, while its answer comes (`keepShown`), and the answers one
 * press away are asked for before it (./ahead.ts).
 *
 * `readWindow` cuts the period to what Hub reads. The page filter narrows the pages here, in the browser (Hub reads
 * every page the viewer reaches); a chatter's numbers cover all pages (Hub has no chatter × page split yet).
 *
 * Query keys start with "sales".
 */
import { infiniteQueryOptions } from "@tanstack/react-query";
import type { KernelOperationResponse, TeamSaleHomeFilterWire, TeamSalesListResponse } from "@agency_hub_core/contracts";
import { millsFromInteger, millsToNumber, sumMills } from "@agency_hub_core/shared";
import { addDays, type MoscowDay } from "@agency_hub_core/ui/moscow";
import { REPLY_FAST_SECONDS, REPLY_NORM_SECONDS } from "@agency_hub_core/ui/shiftReply";
import { kernel } from "@/shared/hub";
import { LOGINS_ONLY, type PeopleIndex } from "@agency_hub_core/ui/people";
import { salesWindowQuery, type ReadWindow } from "./window.js";

export { MAX_DAYS, keepShown, readWindow, type ReadWindow } from "./window.js";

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

/** Below these samples a share is shown, but quietly, as «2 из 4»: chance, not a fact. */
export const MIN_SAMPLE = { ppv: 20, replies: 20, winBack: 10, greetings: 10 } as const;

// --------------------------------------------------------------------- Price

/** The labels never break inside: «от\u00a0$100» stays one piece at the end of a line. */
export const PRICE_BUCKETS = [
  { key: "upTo10", label: "дешевле\u00a0$10" },
  { key: "10to25", label: "$10–25" },
  { key: "25to50", label: "$25–50" },
  { key: "50to100", label: "$50–100" },
  { key: "over100", label: "от\u00a0$100" },
] as const;

export interface PpvCounts {
  sent: number;
  bought: number;
  /** Net of the bought ones (after the platform's commission), mills. */
  netMills: number;
}

export interface PpvCell extends PpvCounts {
  bucket: string;
  label: string;
}

/** One page or one chatter: their PPVs by price. */
export interface PpvLine {
  key: string;
  kind: "page" | "chatter";
  name: string;
  userId: number | null;
  platform: string | null;
  total: PpvCounts;
  byPrice: PpvCell[];
  /** A page: of its PPVs, those Hub knows no author of. A chatter: null. */
  withoutAuthor: number | null;
}

export interface PriceView {
  from: string;
  to: string;
  /** The pages on screen, together (every page, or the chosen one). */
  all: PpvLine;
  pages: PpvLine[];
  /** By chatter: PPVs with an author, on every page (Hub does not split a chatter by page). */
  chatters: PpvLine[];
  /** The first PPV of each chat, by its price, the pages on screen together. */
  firstPpv: PpvCell[];
}

type PpvResponse = KernelOperationResponse<"teamSalesPpv">;

function sumPpv(cells: ReadonlyArray<PpvCounts>): PpvCounts {
  return {
    sent: cells.reduce((sum, cell) => sum + cell.sent, 0),
    bought: cells.reduce((sum, cell) => sum + cell.bought, 0),
    netMills: millsToNumber(sumMills(cells.map((cell) => cell.netMills))),
  };
}

/** Every bucket in its order, matched by key (never by position), missing ones as zeros. Pure. */
function priceCells(tables: ReadonlyArray<ReadonlyArray<PpvCounts & { bucket: string }>>): PpvCell[] {
  return PRICE_BUCKETS.map(({ key, label }) => ({
    bucket: key,
    label,
    ...sumPpv(tables.map((table) => table.find((cell) => cell.bucket === key) ?? { sent: 0, bought: 0, netMills: 0 })),
  }));
}

/** Money per one sent PPV, mills (whole): what a price brings, not only how often it is bought. Pure. */
export function perMessageMills(counts: PpvCounts): number | null {
  if (counts.sent === 0) return null;
  return millsToNumber(millsFromInteger(counts.netMills) / BigInt(counts.sent));
}

/**
 * The price whose sent PPV brings the most money, among those with a fair
 * sample — and only when there are at least two such prices to choose from:
 * «the best» of one is no news. Pure.
 */
export function bestPrice(cells: readonly PpvCell[]): PpvCell | null {
  const fair = cells.filter((cell) => cell.sent >= MIN_SAMPLE.ppv);
  if (fair.length < 2) return null;
  let best: PpvCell | null = null;
  for (const cell of fair) {
    if (best === null || (perMessageMills(cell) ?? 0) > (perMessageMills(best) ?? 0)) best = cell;
  }
  return best !== null && best.bought > 0 ? best : null;
}

/** The share of PPVs sent at the cheapest price (до $10). Pure. */
export function cheapShare(line: Pick<PpvLine, "total" | "byPrice">): number | null {
  const cheap = line.byPrice.find((cell) => cell.bucket === "upTo10");
  return line.total.sent > 0 && cheap ? cheap.sent / line.total.sent : null;
}

/**
 * A person's logins as one: Hub answers by login, a team screen is about the person (packages/ui/src/people.ts).
 * The group's first login is the one that sent the most (the row opens it; the card is the person's either way).
 */
function byPerson<T extends { userId: number; username: string }>(rows: readonly T[], people: PeopleIndex, weight: (row: T) => number): { userId: number; name: string; rows: T[] }[] {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const key = people.keyOf(row.userId);
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  return [...groups.values()].map((group) => {
    const lead = [...group].sort((left, right) => weight(right) - weight(left))[0]!;
    return { userId: lead.userId, name: people.nameOf(lead.userId, lead.username), rows: group };
  });
}

export function priceView(data: PpvResponse, page: string | null, people: PeopleIndex = LOGINS_ONLY): PriceView {
  const pages: PpvLine[] = data.pages
    .filter((one) => page === null || one.pageLabel === page)
    .map((one) => ({
      key: `page:${one.pageLabel}`,
      kind: "page",
      name: one.pageLabel,
      userId: null,
      platform: one.platform,
      total: sumPpv([one.total]),
      byPrice: priceCells([one.byPrice]),
      withoutAuthor: one.withoutAuthor,
    }));
  const byPrice = priceCells(data.pages.filter((one) => page === null || one.pageLabel === page).map((one) => one.byPrice));
  const all: PpvLine = {
    key: "all",
    kind: "page",
    name: page ?? "Все страницы",
    userId: null,
    platform: null,
    total: sumPpv(byPrice),
    byPrice,
    withoutAuthor: pages.reduce((sum, one) => sum + (one.withoutAuthor ?? 0), 0),
  };
  const chatters: PpvLine[] = byPerson(data.chatters, people, (one) => one.total.sent).map((person) => ({
    key: `chatter:${person.userId}`,
    kind: "chatter",
    name: person.name,
    userId: person.userId,
    platform: null,
    total: sumPpv(person.rows.map((one) => one.total)),
    byPrice: priceCells(person.rows.map((one) => one.byPrice)),
    withoutAuthor: null,
  }));
  const firstPpv = priceCells(data.pages.filter((one) => page === null || one.pageLabel === page).map((one) => one.firstPpv));
  return { from: data.from, to: data.to, all, pages, chatters, firstPpv };
}

export const salesPpvQuery = (window: ReadWindow) => salesWindowQuery("ppv", window, (query, signal) => kernel.teamSalesPpv({ query }, { signal }));

// --------------------------------------------------------------------- Speed

export const DELAY_BUCKETS = [
  { key: "under5m", label: "до 5 мин" },
  { key: "5to15m", label: "5–15 мин" },
  { key: "15to60m", label: "15–60 мин" },
  { key: "1to6h", label: "1–6 ч" },
  { key: "over6h", label: "больше 6 ч" },
] as const;

/** The owner's norm of a reply (07.11): 5–10 minutes — the review's own constants. */
export const REPLY_NORM_MINUTES = { from: REPLY_FAST_SECONDS / 60, to: REPLY_NORM_SECONDS / 60 } as const;

export interface ReplyCounts {
  replies: number;
  /** Of them: the fan bought within 24 hours after the reply. */
  bought: number;
}

export interface ReplyCell extends ReplyCounts {
  bucket: string;
  label: string;
}

export interface ReplyLine {
  key: string;
  kind: "page" | "chatter";
  name: string;
  userId: number | null;
  total: ReplyCounts;
  byDelay: ReplyCell[];
}

export interface SpeedView {
  from: string;
  /** 24 hours before now: a later reply's day for a purchase is not over. */
  to: string;
  all: ReplyLine;
  pages: ReplyLine[];
  chatters: ReplyLine[];
}

type RepliesResponse = KernelOperationResponse<"teamSalesReplies">;

function sumReplies(cells: ReadonlyArray<ReplyCounts>): ReplyCounts {
  return { replies: cells.reduce((sum, cell) => sum + cell.replies, 0), bought: cells.reduce((sum, cell) => sum + cell.bought, 0) };
}

function delayCells(tables: ReadonlyArray<ReadonlyArray<ReplyCounts & { bucket: string }>>): ReplyCell[] {
  return DELAY_BUCKETS.map(({ key, label }) => ({
    bucket: key,
    label,
    ...sumReplies(tables.map((table) => table.find((cell) => cell.bucket === key) ?? { replies: 0, bought: 0 })),
  }));
}

/** Replies of these buckets together. Pure. */
export function repliesIn(line: Pick<ReplyLine, "byDelay">, buckets: readonly string[]): ReplyCounts {
  return sumReplies(line.byDelay.filter((cell) => buckets.includes(cell.bucket)));
}

export const FAST = ["under5m"] as const;
export const SLOW = ["1to6h", "over6h"] as const;

export function speedView(data: RepliesResponse, page: string | null, people: PeopleIndex = LOGINS_ONLY): SpeedView {
  const shown = data.pages.filter((one) => page === null || one.pageLabel === page);
  const pages: ReplyLine[] = shown.map((one) => ({
    key: `page:${one.pageLabel}`,
    kind: "page",
    name: one.pageLabel,
    userId: null,
    total: sumReplies([one.total]),
    byDelay: delayCells([one.byDelay]),
  }));
  const byDelay = delayCells(shown.map((one) => one.byDelay));
  const chatters: ReplyLine[] = byPerson(data.chatters, people, (one) => one.total.replies).map((person) => ({
    key: `chatter:${person.userId}`,
    kind: "chatter",
    name: person.name,
    userId: person.userId,
    total: sumReplies(person.rows.map((one) => one.total)),
    byDelay: delayCells(person.rows.map((one) => one.byDelay)),
  }));
  return { from: data.from, to: data.to, all: { key: "all", kind: "page", name: page ?? "Все страницы", userId: null, total: sumReplies(byDelay), byDelay }, pages, chatters };
}

export const salesRepliesQuery = (window: ReadWindow) => salesWindowQuery("replies", window, (query, signal) => kernel.teamSalesReplies({ query }, { signal }));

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
