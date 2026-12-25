/**
 * «Цена» and «Скорость ответа»: what a PPV brings by its price (`teamSalesPpv`) and a reply by its speed
 * (`teamSalesReplies`). «Продажи» and a person's card draw them from here: one window, one comparison and one
 * small-sample rule, so one chatter shows the same shares on both.
 */
import type { KernelOperationResponse } from "@agency_hub_core/contracts";
import { millsFromInteger, millsToNumber, sumMills } from "@agency_hub_core/shared";
import { LOGINS_ONLY, type PeopleIndex } from "@agency_hub_core/ui/people";
import { REPLY_FAST_SECONDS, REPLY_NORM_SECONDS } from "@agency_hub_core/ui/shiftReply";
import { kernel } from "@/shared/hub";
import { salesWindowQuery, type ReadWindow } from "./window";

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
