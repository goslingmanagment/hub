/**
 * «Статистика»: Fansly's own statistics of a page (the 2026-10 Overview,
 * Content and Audience tabs). The revenue rows come from the same ledger as
 * Overview, so Fansly's numbers and the hub's agree the way they do in use.
 */
import type { KernelOperationResponse } from "@agency_hub_core/contracts";
import { demoTrackingDays, demoTrackingLinks } from "./tracking-links.ts";
import { between, demoError, hashString, hoursAgo, intBetween, isoDay, pick, queryNumber, queryString, rng, type DemoHandlers, type DemoReply, type DemoRequest } from "../core.ts";
import type { DemoPage } from "../world.ts";
import { DAY_MS, ledgerDay, ownerOnly, pageOr404, startOfDayMs, type LedgerTx, type LedgerType } from "./money-ledger.ts";

/** Fansly's surfaces: 0 For You, 1 Timeline, 2 Suggestions, 3 Search, 4 Other. */
const SOURCES = [0, 1, 2, 3, 4] as const;
/** The surfaces media views come from, as on the live pages: For You (video only) and the feed. */
const VIEW_SOURCES = [0, 1] as const;

export interface Reach {
  /** Media views a day. */
  views: number;
  /** Share of views per source. */
  split: readonly number[];
  /** Average watched share of a video, percent. */
  watchPct: number;
  /** Day since which Hub holds the page's statistics (days ago). */
  historyDays: number;
}

/** How visible each page is — ivy-2 is an FYP darling that earns nothing. */
export function reachOf(page: DemoPage): Reach {
  switch (page.label) {
    case "mia-1": return { views: 7400, split: [0.52, 0.31, 0.07, 0.05, 0.05], watchPct: 41, historyDays: 260 };
    case "mia-2": return { views: 5600, split: [0.48, 0.34, 0.07, 0.05, 0.06], watchPct: 38, historyDays: 260 };
    case "mia-3": return { views: 4300, split: [0.57, 0.26, 0.07, 0.05, 0.05], watchPct: 36, historyDays: 200 };
    case "nova-1": return { views: 3900, split: [0.41, 0.4, 0.08, 0.05, 0.06], watchPct: 47, historyDays: 230 };
    case "ivy-1": return { views: 1900, split: [0.6, 0.24, 0.07, 0.04, 0.05], watchPct: 33, historyDays: 41 };
    case "ivy-2": return { views: 16800, split: [0.76, 0.14, 0.05, 0.03, 0.02], watchPct: 29, historyDays: 150 };
    default: return { views: 0, split: [0, 0, 0, 0, 0], watchPct: 0, historyDays: 0 };
  }
}

function dayList(fromDay: string, toDay: string): string[] {
  const out: string[] = [];
  for (let at = Date.parse(`${fromDay}T00:00:00Z`); at <= Date.parse(`${toDay}T00:00:00Z`); at += DAY_MS) out.push(isoDay(new Date(at)));
  return out;
}

function shiftDay(day: string, days: number): string {
  return isoDay(new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS));
}

/** A day's swing: weekends stronger, an occasional FYP spike. */
function dayFactor(label: string, day: string): number {
  const random = rng(`reach:${label}:${day}`);
  const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
  const weekend = weekday === 0 || weekday === 6 ? 1.18 : 1;
  const spike = random() < 0.07 ? between(random, 1.6, 2.6) : 1;
  return weekend * spike * between(random, 0.78, 1.22);
}

interface Window {
  fromDay: string;
  toDay: string;
  days: number;
}

function windowOf(request: DemoRequest): Window | DemoReply {
  const days = queryNumber(request, "days", 30);
  if (![7, 30, 90, 180, 365].includes(days)) return demoError(400, "bad_request", "days must be 7, 30, 90, 180 or 365");
  const to = queryString(request, "to") ?? isoDay(request.now);
  return { fromDay: shiftDay(to, -(days - 1)), toDay: to, days };
}

function startDay(page: DemoPage, now: Date): string {
  return isoDay(new Date(startOfDayMs(now) - reachOf(page).historyDays * DAY_MS));
}

function ownerPage(request: DemoRequest): DemoPage | DemoReply {
  return ownerOnly(request) ?? pageOr404(request, request.params.pageLabel);
}

function isReply(value: unknown): value is DemoReply {
  return typeof value === "object" && value !== null && (value as { demoReply?: unknown }).demoReply === true;
}

// --- one day of a page ---

export interface DayStats {
  views: Array<{ source: number; views: number; unique: number; video: number; completed: number; watchMs: number; watchPctSum: number; image: number; uniqueImage: number }>;
  profile: Array<{ source: number; visits: number; unique: number; watchMs: number }>;
  follows: number;
  unfollows: number;
}

export function dayStats(page: DemoPage, day: string): DayStats {
  const reach = reachOf(page);
  const random = rng(`creator:${page.label}:${day}`);
  const factor = dayFactor(page.label, day);
  // `views` are video views; the feed shows photos too, about three photo views to a video one
  // (For You shows only video).
  const views = VIEW_SOURCES.map((source) => {
    const total = Math.round(reach.views * factor * reach.split[source]! * between(random, 0.85, 1.15));
    const video = Math.round(total * between(random, 0.55, 0.68));
    const pct = reach.watchPct * between(random, 0.85, 1.15) * (source === 0 ? 0.9 : 1.1);
    const image = source === 0 ? 0 : Math.round(total * between(random, 2.6, 3.4));
    return {
      source,
      views: total,
      unique: Math.round(total * between(random, 0.58, 0.7)),
      video,
      completed: Math.round(video * pct / 100 * between(random, 0.5, 0.7)),
      watchMs: Math.round(video * between(random, 11, 19) * 1000 * (pct / 40) + (total - video) * 2_600),
      watchPctSum: Math.round(video * pct * 100),
      image,
      uniqueImage: Math.round(image * between(random, 0.3, 0.4)),
    };
  });
  const allViews = views.reduce((sum, row) => sum + row.views, 0);
  const visitsTotal = allViews * between(random, 0.028, 0.04);
  const profileSplit = [0.44, 0.27, 0.15, 0.09, 0.05];
  const profile = SOURCES.map((source) => {
    const visits = Math.round(visitsTotal * profileSplit[source]!);
    return { source, visits, unique: Math.round(visits * 0.82), watchMs: Math.round(visits * between(random, 16, 28) * 1000) };
  });
  const follows = Math.round(visitsTotal * between(random, 0.06, 0.1));
  return { views, profile, follows, unfollows: Math.round(follows * between(random, 0.25, 0.45)) };
}

/** Fansly's product codes for the hub's sources (the current era). */
const PRODUCT: Partial<Record<LedgerType, { type: number; label: string }>> = {
  subscription: { type: 15001, label: "subscriptions" },
  tip: { type: 7101, label: "tips" },
  message_purchase: { type: 2110, label: "media" },
  post_purchase: { type: 2116, label: "media_sets" },
  stream_tip: { type: 45101, label: "stream_tickets" },
  other: { type: 24101, label: "leaderboard_prize_money" },
};

/** What Fansly has of a day's operations: all of them, but for the two pages that show the
 *  reconciliation's other states. ivy-2: the last hour of today not read yet. */
function fanslyTxs(page: DemoPage, day: string, txs: readonly LedgerTx[], now: Date): LedgerTx[] {
  if (page.label === "ivy-2" && day === isoDay(now)) {
    const today = [...txs].sort((left, right) => left.occurredMs - right.occurredMs);
    const lastHour = today.filter((tx) => tx.occurredMs > now.getTime() - 3_600_000 && tx.netMills > 0);
    // Not a quiet hour: the newest purchase of today is what Fansly has not read yet.
    const unread = lastHour.length > 0 ? lastHour : today.filter((tx) => tx.netMills > 0).slice(-1);
    return txs.filter((tx) => !unread.includes(tx));
  }
  return [...txs];
}

/** ivy-1: three days ago Fansly counted a purchase $3.99 short of Hub's. */
function fanslyShortfall(page: DemoPage, day: string, now: Date): number {
  return page.label === "ivy-1" && day === shiftDay(isoDay(now), -3) ? 3_990 : 0;
}

/** A refund or a chargeback of Hub's ledger: a reversal row beside its sale. */
export function isReversalTx(tx: Pick<LedgerTx, "type">): boolean {
  return tx.type === "refund" || tx.type === "chargeback";
}

/** mia-2: Fansly named refunds Hub has not tied to any sale (no reversal row in Hub): six days ago, and
 *  yesterday at 14:00 UTC (inside «Последние 72 часа»). */
function unlinkedRefund(page: DemoPage, day: string, now: Date): { count: number; netMills: number; hourUtc: number } | null {
  if (page.label !== "mia-2") return null;
  if (day === shiftDay(isoDay(now), -6)) return { count: 1, netMills: 23_992, hourUtc: 18 };
  if (day === shiftDay(isoDay(now), -1)) return { count: 1, netMills: 7_992, hourUtc: 14 };
  return null;
}

/** Fansly's refund product type: a day's refunds, a row of its own with no sale in it. */
const REFUND_TYPE = 6101;

function revenueRows(page: DemoPage, day: string, txs: readonly LedgerTx[], now: Date) {
  const groups = new Map<number, { label: string; transactions: number; net: number }>();
  let refunds = 0;
  let refunded = 0;
  for (const tx of txs) {
    if (isReversalTx(tx) || tx.netMills < 0) {
      refunds += 1;
      refunded += -tx.netMills;
      continue;
    }
    const product = PRODUCT[tx.type];
    if (!product) continue;
    const group = groups.get(product.type) ?? { label: product.label, transactions: 0, net: 0 };
    group.transactions += 1;
    group.net += tx.netMills;
    groups.set(product.type, group);
  }
  const extra = unlinkedRefund(page, day, now);
  if (extra) {
    refunds += extra.count;
    refunded += extra.netMills;
  }
  const short = fanslyShortfall(page, day, now);
  const rows = [...groups.entries()].map(([productType, group], index) => ({
    day,
    productType,
    productLabel: group.label,
    transactions: group.transactions,
    grossMills: Math.round((group.net - (index === 0 ? short : 0)) / 0.8),
    netMills: group.net - (index === 0 ? short : 0),
    refunds: 0,
    refundedNetMills: 0,
    refundedGrossMills: 0,
  }));
  // As on the live pages: the refunds' net, no sale, and no gross (Fansly sends 0).
  if (refunds > 0) {
    rows.push({
      day, productType: REFUND_TYPE, productLabel: "refund", transactions: 0, grossMills: 0, netMills: 0,
      refunds, refundedNetMills: refunded, refundedGrossMills: 0,
    });
  }
  return rows;
}

/** Hub's bucket of a day's refunds: what Fansly named, and how many Hub tied to a sale. */
function refundBucket(page: DemoPage, day: string, txs: readonly LedgerTx[], now: Date) {
  const tied = txs.filter(isReversalTx);
  const extra = unlinkedRefund(page, day, now);
  const expectedRefunds = tied.length + (extra?.count ?? 0);
  if (expectedRefunds === 0) return null;
  const tiedNet = tied.reduce((sum, tx) => sum - tx.netMills, 0);
  return {
    day,
    productType: String(REFUND_TYPE),
    productLabel: "refund",
    expectedRefunds,
    expectedNetMills: tiedNet + (extra?.netMills ?? 0),
    resolvedRefunds: tied.length,
    resolvedNetMills: tiedNet,
    status: extra ? "unresolved" as const : "resolved" as const,
  };
}

const TIER_NAMES = [
  { name: "Fan", color: "#8f7bff", price: 4.99 },
  { name: "VIP", color: "#ff7ab6", price: 14.99 },
  { name: "Inner circle", color: "#f5b942", price: 29.99 },
] as const;

function tiersOf(page: DemoPage) {
  return TIER_NAMES.map((tier, index) => ({
    tierId: String(5_000_000_000_000_000 + (hashString(`${page.label}:tier:${index}`) % 1_000_000_000) * 1000 + index),
    name: tier.name,
    color: tier.color,
    position: index,
    active: !(page.label.startsWith("ivy") && index === 2),
  }));
}

/** A tier's subscribers: shares adding up to more than the whole, as on the live pages (a fan may hold two tiers). */
function tierCount(subscribers: number, tierId: string, tiers: ReadonlyArray<{ tierId: string }>): number {
  const index = tiers.findIndex((tier) => tier.tierId === tierId);
  return Math.round(subscribers * ([0.68, 0.28, 0.08][index] ?? 0));
}

/** How many closed days back Fansly's older profile stream splits source 1 (the 10011 code starts then). */
const SPLIT_DAYS = 10;

/**
 * Source 1's visits split by the older stream: the timeline and moves inside Fansly
 * (10001) and the direct landings from outside (10011), adding up to the day's visits.
 * Four days back the older stream lags (its timeline 3 short): that day stays whole.
 * Today is never served.
 */
function profileSplitOf(page: DemoPage, day: string, stats: DayStats, today: string): CreatorStatsOverview["profileSplit"][number] | null {
  if (day >= today || day < shiftDay(today, -SPLIT_DAYS)) return null;
  const whole = stats.profile.find((row) => row.source === 1)?.visits ?? 0;
  const random = rng(`split:${page.label}:${day}`);
  const landing = Math.round(whole * between(random, 0.12, 0.24));
  const lag = day === shiftDay(today, -4) ? 3 : 0;
  const timeline = Math.max(0, whole - landing - lag);
  return {
    day,
    timelineVisits: timeline,
    timelineUniques: Math.round(timeline * 0.8),
    landingVisits: landing,
    landingUniques: Math.round(landing * between(random, 0.55, 0.75)),
  };
}

// --- the Overview tab ---

type CreatorStatsOverview = KernelOperationResponse<"creatorStatsOverview">;
type CreatorStatsAudience = KernelOperationResponse<"creatorStatsAudience">;

function creatorStatsOverview(request: DemoRequest): KernelOperationResponse<"creatorStatsOverview"> | DemoReply {
  const page = ownerPage(request);
  if (isReply(page)) return page;
  const window = windowOf(request);
  if (isReply(window)) return window;
  const now = request.now;
  const empty: KernelOperationResponse<"creatorStatsOverview"> = {
    page: { label: page.label, platform: page.platform },
    window,
    totalsWindow: null,
    totals: [],
    views: [], profile: [], follows: [], subscriptions: [], revenue: [], levels: [], tierLevels: [], engagement: [],
    hourlyViews: [], hourlyRevenue: [], tiers: [], tierLevelBaselines: [], profileSplit: [], refunds: [], coverage: [],
  };
  if (page.platform !== "fansly") return empty;

  const firstDay = startDay(page, now);
  const today = isoDay(now);
  const days = dayList(window.fromDay, window.toDay).filter((day) => day >= firstDay && day <= today);
  const tiers = tiersOf(page);
  const out = { ...empty, tiers };

  // Levels walk back from today's counters.
  const levelByDay = new Map<string, { followers: number; subscribers: number }>();
  {
    let followers = page.followers ?? 0;
    let subscribers = page.subscribers;
    for (const day of dayList(firstDay, today).reverse()) {
      levelByDay.set(day, { followers, subscribers });
      const stats = dayStats(page, day);
      followers = Math.max(0, followers - (stats.follows - stats.unfollows));
      const random = rng(`subs:${page.label}:${day}`);
      subscribers = Math.max(0, subscribers - intBetween(random, -3, 5));
    }
  }

  for (const day of days) {
    const stats = dayStats(page, day);
    for (const row of stats.views) {
      out.views.push({
        day, source: row.source, views: row.views, uniqueViewers: row.unique, videoViews: row.video,
        completedViews: row.completed, watchMs: row.watchMs, watchPctSum: row.watchPctSum, imageViews: row.image,
        uniqueImageViewers: row.uniqueImage,
      });
    }
    for (const row of stats.profile) {
      out.profile.push({ day, source: row.source, profileVisits: row.visits, uniqueVisitors: row.unique, profileWatchMs: row.watchMs });
    }
    out.follows.push({ day, follows: stats.follows, unfollows: stats.unfollows });
    const txs = ledgerDay(page, day, now);
    out.revenue.push(...revenueRows(page, day, fanslyTxs(page, day, txs, now), now));
    const bucket = refundBucket(page, day, txs, now);
    if (bucket) out.refunds.push(bucket);
    const subs = txs.filter((tx) => tx.type === "subscription").length;
    const random = rng(`tiers:${page.label}:${day}`);
    tiers.forEach((tier, index) => {
      const share = [0.6, 0.3, 0.1][index]!;
      const fresh = Math.round(subs * share * 0.45 + random() * 1.4);
      out.subscriptions.push({
        day, tierId: tier.tierId,
        subscriptionsNew: fresh,
        subscriptionsRenewed: Math.round(subs * share * 0.55),
        subscriptionsExpired: Math.round(fresh * between(random, 0.5, 1.1)),
        subscriptionsCancelled: Math.round(fresh * between(random, 0.2, 0.6)),
      });
    });
    const level = levelByDay.get(day)!;
    out.levels.push({ day, followerCount: level.followers, subscriberCount: level.subscribers });
    tiers.forEach((tier) => {
      out.tierLevels.push({ day, tierId: tier.tierId, subscriberCount: tierCount(level.subscribers, tier.tierId, tiers) });
    });
    const split = profileSplitOf(page, day, stats, today);
    if (split) out.profileSplit.push(split);
    const allViews = stats.views.reduce((sum, row) => sum + row.views, 0);
    out.engagement.push(
      { day, metric: "media_likes", source: 1, value: Math.round(allViews * between(random, 0.016, 0.024)) },
      { day, metric: "post_likes", source: 1, value: Math.round(allViews * between(random, 0.006, 0.01)) },
      { day, metric: "comments", source: 1, value: Math.round(allViews * between(random, 0.0008, 0.0016)) },
    );
  }

  // Each tier's last reading before the window: where «За период» starts when there is no summary.
  const before = levelByDay.get(shiftDay(window.fromDay, -1));
  if (before) {
    out.tierLevelBaselines = tiers.map((tier) => ({ tierId: tier.tierId, subscriberCount: tierCount(before.subscribers, tier.tierId, tiers) }));
  }

  // The last 72 hours, as Fansly's hourly series.
  const hourNow = Math.floor(now.getTime() / 3_600_000) * 3_600_000;
  for (let hour = hourNow - 71 * 3_600_000; hour <= hourNow; hour += 3_600_000) {
    const date = new Date(hour);
    const stats = dayStats(page, isoDay(date));
    const utcHour = date.getUTCHours();
    // US evenings peak around 02:00 UTC, the morning trough around 12:00.
    const diurnal = 0.45 + 0.9 * (0.5 + 0.5 * Math.cos(((utcHour - 2) / 24) * 2 * Math.PI));
    const random = rng(`hour:${page.label}:${hour}`);
    for (const row of stats.views) {
      const swing = diurnal * between(random, 0.8, 1.2);
      const views = Math.round((row.views / 24) * swing);
      out.hourlyViews.push({
        hour: date.toISOString(), source: row.source, views, watchMs: Math.round(views * (row.watchMs / Math.max(1, row.views))),
        imageViews: Math.round((row.image / 24) * swing),
      });
    }
    const txs = ledgerDay(page, isoDay(date), now).filter((tx) => tx.occurredMs >= hour && tx.occurredMs < hour + 3_600_000);
    const sales = txs.filter((tx) => !isReversalTx(tx));
    const back = txs.filter(isReversalTx);
    const named = unlinkedRefund(page, isoDay(date), now);
    const extra = named !== null && named.hourUtc === utcHour ? named : null;
    out.hourlyRevenue.push({
      hour: date.toISOString(),
      netMills: sales.reduce((sum, tx) => sum + tx.netMills, 0),
      transactions: sales.length,
      refunds: back.length + (extra?.count ?? 0),
      refundedNetMills: back.reduce((sum, tx) => sum - tx.netMills, 0) + (extra?.netMills ?? 0),
    });
  }

  // Fansly's own summary exists for its three periods only.
  if (window.days <= 90) {
    const previousDays = dayList(shiftDay(window.fromDay, -window.days), shiftDay(window.fromDay, -1)).filter((day) => day >= firstDay);
    const hasPrevious = previousDays.length === window.days;
    const sumViews = (list: readonly string[], source: number, pickOf: (row: DayStats["views"][number]) => number) =>
      list.reduce((sum, day) => sum + pickOf(dayStats(page, day).views.find((row) => row.source === source)!), 0);
    const prevValue = (value: number) => (hasPrevious ? value : null);
    out.totalsWindow = { fromDay: window.fromDay, toDay: window.toDay, capturedAt: hoursAgo(now, 0.6).toISOString() };
    for (const source of VIEW_SOURCES) {
      const metric = (name: string, pickOf: (row: DayStats["views"][number]) => number, scale = 1) => ({
        scope: "views", ref: String(source), metric: name,
        value: Math.round(sumViews(days, source, pickOf) * scale),
        previous: prevValue(Math.round(sumViews(previousDays, source, pickOf) * scale)),
      });
      out.totals.push(
        metric("views", (row) => row.views),
        metric("imageViews", (row) => row.image),
        metric("watchMs", (row) => row.watchMs),
        // Unique over the window, not the sum of the days' uniques.
        metric("uniqueViewers", (row) => row.unique, 0.31),
        metric("uniqueImageViewers", (row) => row.uniqueImage, 0.31),
      );
    }
    const visits = (list: readonly string[]) => list.reduce((sum, day) => sum + dayStats(page, day).profile.reduce((acc, row) => acc + row.visits, 0), 0);
    const netFollows = (list: readonly string[]) => list.reduce((sum, day) => { const stats = dayStats(page, day); return sum + stats.follows - stats.unfollows; }, 0);
    const money = (list: readonly string[]) => list.flatMap((day) => fanslyTxs(page, day, ledgerDay(page, day, now), now));
    const current = money(days);
    const previous = money(previousDays);
    const payers = (txs: readonly LedgerTx[]) => new Set(txs.filter((tx) => tx.fan && tx.netMills > 0).map((tx) => tx.fan!.platformUserId)).size;
    const shortfall = (list: readonly string[]) => list.reduce((sum, day) => sum + fanslyShortfall(page, day, now), 0);
    const sales = (txs: readonly LedgerTx[], list: readonly string[]) =>
      txs.reduce((sum, tx) => sum + (isReversalTx(tx) ? 0 : tx.netMills), 0) - shortfall(list);
    const refunded = (txs: readonly LedgerTx[], list: readonly string[]) =>
      txs.reduce((sum, tx) => sum + (isReversalTx(tx) ? -tx.netMills : 0), 0) + list.reduce((sum, day) => sum + (unlinkedRefund(page, day, now)?.netMills ?? 0), 0);
    const startLevel = levelByDay.get(shiftDay(window.fromDay, -1)) ?? levelByDay.get(window.fromDay);
    const endLevel = levelByDay.get(window.toDay <= today ? window.toDay : today);
    out.totals.push(
      { scope: "profile", ref: "", metric: "profileVisits", value: visits(days), previous: prevValue(visits(previousDays)) },
      { scope: "follows", ref: "", metric: "netFollows", value: netFollows(days), previous: prevValue(netFollows(previousDays)) },
      { scope: "account", ref: "", metric: "followerCount", value: endLevel?.followers ?? null, previous: startLevel?.followers ?? null },
      { scope: "account", ref: "", metric: "subscriberCount", value: endLevel?.subscribers ?? null, previous: startLevel?.subscribers ?? null },
      { scope: "revenue", ref: "", metric: "netMills", value: sales(current, days), previous: prevValue(sales(previous, previousDays)) },
      { scope: "revenue", ref: "", metric: "refundedNetMills", value: refunded(current, days), previous: prevValue(refunded(previous, previousDays)) },
      {
        scope: "revenue", ref: "", metric: "netAfterRefundsMills",
        value: sales(current, days) - refunded(current, days),
        previous: prevValue(sales(previous, previousDays) - refunded(previous, previousDays)),
      },
      { scope: "revenue", ref: "", metric: "payingFans", value: payers(current), previous: prevValue(payers(previous)) },
      ...tiers.map((tier) => ({
        scope: "subscriptions", ref: tier.tierId, metric: "subscriberCount",
        value: endLevel ? tierCount(endLevel.subscribers, tier.tierId, tiers) : null,
        previous: startLevel ? tierCount(startLevel.subscribers, tier.tierId, tiers) : null,
      })),
      { scope: "revenue", ref: "", metric: "newPayingFans", value: Math.round(payers(current) * 0.27), previous: prevValue(Math.round(payers(previous) * 0.3)) },
    );
  }

  // Coverage as the live lanes write it: the history walk's floor, the steady lane's last 14 days
  // (it keeps only those), each summary length on its own, and an old summary scope nobody refreshes.
  const freshAt = hoursAgo(now, page.label === "nova-1" ? 9 : 0.4).toISOString();
  const historyEnd = isoDay(new Date(startOfDayMs(now) - 14 * DAY_MS));
  const steadyFrom = isoDay(new Date(startOfDayMs(now) - 13 * DAY_MS));
  const families = ["series:views:day", "series:profile:day", "series:follows:day", "series:subscriptions:day", "series:revenue:day"];
  out.coverage = [
    ...families.map((family) => ({
      scopeRef: `history:${family}`,
      oldestCapturedAt: `${firstDay}T00:00:00.000Z`,
      newestCapturedAt: `${historyEnd}T00:00:00.000Z`,
      updatedAt: hoursAgo(now, 24 * 20).toISOString(),
    })),
    ...families.map((family) => ({
      scopeRef: `steady:${family}`,
      oldestCapturedAt: `${steadyFrom > firstDay ? steadyFrom : firstDay}T00:00:00.000Z`,
      newestCapturedAt: freshAt,
      updatedAt: freshAt,
    })),
    { scopeRef: "steady:series:views:hour", oldestCapturedAt: hoursAgo(now, 72).toISOString(), newestCapturedAt: freshAt, updatedAt: freshAt },
    { scopeRef: "steady:series:revenue:hour", oldestCapturedAt: hoursAgo(now, 72).toISOString(), newestCapturedAt: freshAt, updatedAt: freshAt },
    ...[7, 30, 90].map((length) => ({
      scopeRef: `steady:summary:${length}d`,
      oldestCapturedAt: `${isoDay(new Date(startOfDayMs(now) - (length - 1) * DAY_MS))}T00:00:00.000Z`,
      newestCapturedAt: freshAt,
      updatedAt: freshAt,
    })),
    { scopeRef: "steady:summary", oldestCapturedAt: `${firstDay}T00:00:00.000Z`, newestCapturedAt: hoursAgo(now, 24 * 48).toISOString(), updatedAt: hoursAgo(now, 24 * 48).toISOString() },
  ];
  return out;
}

// --- the Content tab ---

const CAPTIONS = [
  "Sunday morning in bed, who's joining? ☕",
  "New set from the beach trip 🌊",
  "Tried on the red one… thoughts?",
  "Behind the scenes of today's shoot",
  "Gym day, sweaty and proud 💪",
  "Little dance before going out",
  "Cozy hoodie season is here",
  "Mirror check before date night",
  "Rainy day = movie day, pick the film",
  "POV: you finally text me back",
  "Golden hour hits different",
  "New lingerie haul, part 2",
  "Can't sleep, keep me company?",
  "Cooking pasta in my favourite apron",
  "Halloween fit, guess the character 🎃",
  "Pool day with the girls",
  "Bath time, bubbles everywhere",
  "Outfit of the day: all black",
  "Q&A — ask me anything in the comments",
  "Stretching routine, full version in DMs",
  "First snow of the year ❄️",
  "Lazy Saturday, no plans",
  "Pink or black? Vote below",
  "Trying the trend everyone's doing",
  "Hotel room tour 🏨",
  "Coffee date with you ☕",
  "Late night selfie dump",
  "Who wants the uncut version?",
  "Road trip outfit check",
  "Birthday week starts now 🎂",
  "Silk pyjamas kind of night",
  "Thank you for 10k 🖤",
  "",
  "",
] as const;

export const TAGS = [
  "lingerie", "cosplay", "fitness", "petite", "blonde", "brunette", "redhead", "tattoos", "bikini", "yoga",
  "goth", "asmr", "outdoor", "curvy", "teasing", "girlnextdoor", "dance", "shower", "stockings", "smile",
] as const;

export interface DemoMedia {
  mediaOfferId: string;
  postId: string | null;
  mediaType: 1 | 2;
  durationMs: number | null;
  postedDaysAgo: number;
  deletedDaysAgo: number | null;
  caption: string | null;
  /** Views on its first day; it fades from there. */
  peak: number;
  likeRate: number;
  watchPct: number;
  tags: string[];
}

const mediaCache = new Map<string, DemoMedia[]>();

/** The page's media, newest first. Deterministic: ids are stable across screens. */
export function demoMedia(page: DemoPage): DemoMedia[] {
  const cached = mediaCache.get(page.label);
  if (cached) return cached;
  const random = rng(`media:${page.label}`);
  const reach = reachOf(page);
  const count = page.label.startsWith("mia") ? 64 : page.label === "nova-1" ? 46 : 38;
  const list: DemoMedia[] = [];
  let age = intBetween(random, 0, 1);
  for (let index = 0; index < count; index += 1) {
    const video = random() < 0.56;
    const seed = hashString(`${page.label}:media:${index}`);
    // Every caption once before any repeats, in a per-page order.
    const caption = CAPTIONS[(index * 11 + (hashString(page.label) % CAPTIONS.length)) % CAPTIONS.length]!;
    random();
    list.push({
      mediaOfferId: `${7_000_000_000 + (seed % 900_000_000)}${String(index).padStart(8, "0")}`,
      postId: random() < 0.94 ? `${6_000_000_000 + (hashString(`post:${seed}`) % 900_000_000)}${String(index).padStart(8, "0")}` : null,
      mediaType: video ? 2 : 1,
      durationMs: video ? Math.round(between(random, 7, 210) * 1000) : null,
      postedDaysAgo: age,
      deletedDaysAgo: index === 9 ? Math.max(0, age - 6) : null,
      caption: caption === "" ? null : caption,
      peak: Math.round(reach.views * between(random, 0.04, 0.32) * (video ? 1.3 : 0.6) * (random() < 0.08 ? 3 : 1)),
      likeRate: between(random, 0.015, 0.05),
      watchPct: Math.min(92, reach.watchPct * between(random, 0.6, 1.5)),
      tags: Array.from(new Set(Array.from({ length: intBetween(random, 2, 5) }, () => pick(random, TAGS)))),
    });
    age += intBetween(random, 1, 7);
  }
  mediaCache.set(page.label, list);
  return list;
}

// --- the Audience tab ---

const COUNTRY_SHARE: ReadonlyArray<[string, number]> = [
  ["US", 0.47], ["GB", 0.09], ["CA", 0.07], ["DE", 0.055], ["AU", 0.045], ["FR", 0.03], ["NL", 0.025],
  ["SE", 0.02], ["BR", 0.02], ["MX", 0.018], ["IT", 0.017], ["ES", 0.016], ["PL", 0.014], ["IE", 0.012],
  ["NO", 0.01], ["JP", 0.009], ["IN", 0.008], ["NZ", 0.007], ["CH", 0.006],
];

function creatorStatsAudience(request: DemoRequest): KernelOperationResponse<"creatorStatsAudience"> | DemoReply {
  const page = ownerPage(request);
  if (isReply(page)) return page;
  const window = windowOf(request);
  if (isReply(window)) return window;
  const base = { page: { label: page.label, platform: page.platform }, window };
  if (page.platform !== "fansly") {
    return {
      ...base, countries: [], countryVisits: [], countriesCoveredDays: 0, tags: null, activeHours: null, benchmarks: null,
      mediaShown: [], mediaShownGranularity: "day", trackingLinks: null, coverage: [],
    };
  }
  const now = request.now;
  const reach = reachOf(page);
  const random = rng(`audience:${page.label}:${window.days}`);
  // The audience lane runs since 2026-10-04: a month at most.
  const covered = Math.min(window.days, 30, reach.historyDays);
  const windowViews = reach.views * covered;
  // As the live answers come: geo per surface 0, 1 and 4; a country's profile visits are page-wide and
  // repeated on every surface's row; surface 4 carries no views; France has no For You row; one country
  // Fansly could not tell ('').
  const countries: KernelOperationResponse<"creatorStatsAudience">["countries"] = [];
  const countryVisits: KernelOperationResponse<"creatorStatsAudience">["countryVisits"] = [];
  for (const [country, share] of COUNTRY_SHARE) {
    const visits = Math.round(windowViews * share * 0.034 * between(random, 0.8, 1.2));
    countryVisits.push({ country, profileVisits: visits });
    for (const source of [0, 1, 4]) {
      if (source === 0 && country === "FR") continue;
      if (source === 4) {
        countries.push({ country, source, views: null, imageViews: null, watchMs: null, profileVisits: visits });
        continue;
      }
      const views = Math.round(windowViews * share * reach.split[source]! * between(random, 0.8, 1.2));
      countries.push({
        country, source, views, imageViews: source === 0 ? 0 : Math.round(views * between(random, 2.6, 3.4)),
        watchMs: Math.round(views * between(random, 7, 12) * 1000), profileVisits: visits,
      });
    }
  }
  const unknownVisits = Math.round(windowViews * 0.004);
  countries.push({ country: "", source: 4, views: null, imageViews: null, watchMs: null, profileVisits: unknownVisits });
  countryVisits.push({ country: "", profileVisits: unknownVisits });

  const tagFrom = isoDay(new Date(startOfDayMs(now) - Math.min(window.days, 28) * DAY_MS));
  const tagRows = TAGS.slice(0, 16).flatMap((tag, index) => {
    // The tag across all of Fansly: the same on every surface's row.
    const platformViewCount = Math.round(between(rng(`tag-total:${tag}`), 0.4, 9) * 1_000_000);
    const platformPostCount = Math.round(platformViewCount / between(rng(`tag-posts:${tag}`), 180, 420));
    return [0, 1].map((source) => {
      const views = Math.round(windowViews * 0.12 * Math.exp(-index / 4) * (source === 0 ? 1 : 0.35) * between(random, 0.7, 1.3));
      const video = Math.round(views * 0.88);
      const liftAvailable = source === 0 && index < 12;
      return {
        tag, source, views, imageViews: source === 0 ? 0 : Math.round(views * between(random, 1.5, 2.5)), videoViews: video,
        completedViews: Math.round(video * between(random, 0.12, 0.3)),
        liftPoints: liftAvailable ? Math.round(between(random, -6, 9) * 10) / 10 : null,
        liftAvailable,
        platformViewCount: index === 7 ? null : platformViewCount,
        platformPostCount: index === 7 ? null : platformPostCount,
      };
    });
  }).sort((left, right) => (right.views ?? 0) + (right.imageViews ?? 0) - (left.views ?? 0) - (left.imageViews ?? 0));
  const cells: Array<{ source: number; weekday: number; hour: number; views: number; imageViews: number }> = [];
  for (const source of [0, 1]) {
    for (let weekday = 0; weekday < 7; weekday += 1) {
      for (let hour = 0; hour < 24; hour += 1) {
        const diurnal = 0.25 + 0.75 * (0.5 + 0.5 * Math.cos(((hour - 2) / 24) * 2 * Math.PI));
        const weekend = weekday === 0 || weekday === 6 || (weekday === 5 && hour >= 20) ? 1.25 : 1;
        // The small hours of a weekday morning: nobody (a zero cell is drawn as no colour).
        const asleep = weekday >= 1 && weekday <= 4 && hour >= 9 && hour <= 10;
        const views = asleep ? 0 : Math.round((windowViews / 168) * reach.split[source]! * diurnal * weekend * between(random, 0.8, 1.2));
        cells.push({ source, weekday, hour, views, imageViews: source === 0 ? 0 : Math.round(views * between(random, 2.6, 3.4)) });
      }
    }
  }
  // Fansly's own length buckets (ms): 0–6 s, 6–10, 10–20, 20–40, 40–90, and from 90 s (max 0 is open).
  const buckets: ReadonlyArray<[number, number, number]> = [[0, 0, 6_000], [1, 6_000, 10_000], [2, 10_000, 20_000], [3, 20_000, 40_000], [4, 40_000, 90_000], [5, 90_000, 0]];
  const benchmarks = [0, 1].flatMap((source) => buckets.map(([lengthBucket, minMs, maxMs]) => {
    const avg = Math.max(8, reach.watchPct * (1.6 - lengthBucket * 0.2) * (source === 0 ? 0.92 : 1.08) * between(random, 0.9, 1.1));
    return {
      source, lengthBucket, minMs, maxMs,
      mediaCount: lengthBucket === 5 && page.label.startsWith("ivy") ? 0 : intBetween(random, 2, 14),
      avgWatchPercent: Math.round(avg * 10) / 10,
      completionRate: Math.round(Math.min(0.9, avg / 100 * 0.62) * 1000) / 1000,
      videoViews: Math.round(windowViews * 0.1 * between(random, 0.4, 1.6)),
    };
  }));
  // One reading a day at 00:00 UTC, as Fansly answers on the live pages; surface 4 reads zero.
  const mediaShown: Array<{ hour: string; source: number; mediaShown: number }> = [];
  const shownFrom = Math.max(Date.parse(`${window.fromDay}T00:00:00Z`), startOfDayMs(now) - (covered - 1) * DAY_MS);
  for (let at = shownFrom; at <= startOfDayMs(now); at += DAY_MS) {
    const dayRandom = rng(`shown:${page.label}:${at}`);
    const hour = new Date(at).toISOString();
    mediaShown.push(
      { hour, source: 0, mediaShown: Math.round(26 * between(dayRandom, 0.7, 1.2)) },
      { hour, source: 1, mediaShown: Math.round(14 * between(dayRandom, 0.7, 1.2)) },
      { hour, source: 4, mediaShown: 0 },
    );
  }
  const windowFrom = isoDay(new Date(startOfDayMs(now) - (covered - 1) * DAY_MS));
  const read = (hours: number) => hoursAgo(now, page.label === "nova-1" ? hours + 30 : hours).toISOString();
  const scope = (scopeRef: string, updatedAt: string) => ({ scopeRef, oldestCapturedAt: `${windowFrom}T00:00:00.000Z`, newestCapturedAt: updatedAt, updatedAt });
  return {
    ...base,
    countries,
    countryVisits,
    countriesCoveredDays: covered,
    tags: { fromDay: tagFrom, toDay: isoDay(now), rows: tagRows },
    activeHours: { fromDay: windowFrom, toDay: isoDay(now), cells },
    benchmarks: { fromDay: windowFrom, toDay: isoDay(now), rows: benchmarks },
    mediaShown,
    mediaShownGranularity: "day",
    trackingLinks: trackingGroupsOf(page, now, window),
    coverage: [
      scope("steady:geo:0", read(2)), scope("steady:geo:1", read(2)), scope("steady:geo:4", read(2)),
      scope("steady:tags:1:0", read(2.5)), scope("steady:tags:1:1", read(2.5)),
      scope("steady:active_hours:0", read(11)), scope("steady:benchmarks:0", read(11)),
      scope("steady:media_shown", read(0.6)),
    ],
  };
}

type TrackingGroupRow = NonNullable<CreatorStatsAudience["trackingLinks"]>["groups"][number];

/** The demo links by group: Fansly's built-in by their internal id, the creator's own together. */
function trackingGroupsOf(page: DemoPage, now: Date, window: Window): CreatorStatsAudience["trackingLinks"] {
  const links = new Map(demoTrackingLinks(page).map((link) => [link.linkRef, link]));
  const groupOf = (linkRef: string): TrackingGroupRow["group"] => {
    const link = links.get(linkRef);
    if (!link) return "unknown";
    if (link.linkType !== 1) return "own";
    return link.internalRef === "1" ? "fyp" : link.internalRef === "2" ? "suggestions" : link.internalRef === "3" ? "search" : "fansly_other";
  };
  const groups = new Map<TrackingGroupRow["group"], TrackingGroupRow & { refs: Set<string> }>();
  const spanDays = Math.max(window.days, Math.round((startOfDayMs(now) - Date.parse(`${window.fromDay}T00:00:00.000Z`)) / DAY_MS) + 1);
  for (const day of demoTrackingDays(page, now, spanDays)) {
    if (day.day < window.fromDay || day.day > window.toDay) continue;
    const group = groupOf(day.linkRef);
    const sum = groups.get(group) ?? { group, links: 0, clicks: 0, claims: 0, follows: 0, subscriptions: 0, grossMills: 0, refs: new Set<string>() };
    sum.refs.add(day.linkRef);
    sum.clicks = (sum.clicks ?? 0) + day.clicks;
    sum.claims = (sum.claims ?? 0) + day.claims;
    sum.follows = (sum.follows ?? 0) + day.follows;
    sum.subscriptions = (sum.subscriptions ?? 0) + day.subscriptions;
    sum.grossMills = (sum.grossMills ?? 0) + day.grossMills;
    groups.set(group, sum);
  }
  const order: TrackingGroupRow["group"][] = ["fyp", "suggestions", "search", "fansly_other", "own", "unknown"];
  return {
    fromDay: window.fromDay,
    toDay: window.toDay,
    groups: order.flatMap((group) => {
      const sum = groups.get(group);
      if (!sum) return [];
      const { refs, ...row } = sum;
      return [{ ...row, links: refs.size }];
    }),
  };
}

export const creatorStatsHandlers: DemoHandlers = {
  creatorStatsOverview,
  creatorStatsAudience,
};

