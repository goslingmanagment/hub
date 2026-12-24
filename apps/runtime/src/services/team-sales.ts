import {
  PPV_PRICE_BUCKETS,
  REPLY_DELAY_BUCKETS,
  TEAM_SALES_MAX_DAYS,
  type TeamSalesPpvResponse,
  type TeamSalesRepliesResponse,
} from "@agency_hub_core/contracts";
import { readTeamStatNames, type ReplyDelayCountRow } from "@agency_hub_core/db";
import { addUtcDays, businessDateToUtcStart, isValidBusinessDateString, startOfBusinessDay } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { type AuthPrincipal } from "./auth.ts";
import { BadRequestError } from "./errors.ts";
import { PPV_STAT, REPLIES_STAT, readTeamStat, repliesUntil, type PpvCount } from "./team-stat-days.ts";
import { requireTeamReader } from "./teams.ts";
import { together } from "./together.ts";

/**
 * Chat Memory week 6 «Продажи» (docs/plans/2026-10-24-chat-memory/week-6.md):
 * A — PPV conversion by page, chatter and price (`teamSalesPpv`); B — reply
 * time against purchases (`teamSalesReplies`). What counts as a personal PPV,
 * a reply, bought and the net is the repository's (packages/db
 * repositories/team-sales.ts); a day of them is counted once and kept
 * (team-stat-days.ts), here the days are added up. A guide, not a basis for pay.
 * Database only and read-only.
 */

const DAY_MS = 86_400_000;

/**
 * The period of a read of «Продажи»: `days` whole Moscow days back from today, today included, or the days `from`–`to`,
 * both included. A read that was given the pair may carry its length in `days` too; any other `days` beside it is refused.
 */
export interface SalesPeriod { days?: number | undefined; from?: string | undefined; to?: string | undefined }

/** The period as [from, to): a day begins at Moscow midnight, and the one going on ends now. Pure. */
export function salesWindow(period: SalesPeriod, now: Date, maxDays: number): { from: Date; to: Date } {
  const { days, from, to } = period;
  if (from === undefined && to === undefined) {
    if (days === undefined) throw new BadRequestError("Name `days`, or `from` and `to`");
    return { from: addUtcDays(startOfBusinessDay(now), -(days - 1)), to: now };
  }
  if (from === undefined || to === undefined) throw new BadRequestError("`from` and `to` go together");
  if (!isValidBusinessDateString(from) || !isValidBusinessDateString(to)) throw new BadRequestError("`from` and `to` are days, YYYY-MM-DD");
  if (from > to) throw new BadRequestError("`from` is after `to`");
  const start = businessDateToUtcStart(from);
  const end = addUtcDays(businessDateToUtcStart(to), 1);
  const length = Math.round((end.getTime() - start.getTime()) / DAY_MS);
  if (days !== undefined && days !== length) throw new BadRequestError("Name `days`, or `from` and `to`, not both");
  if (length > maxDays) throw new BadRequestError(`At most ${maxDays} days`);
  if (start > now) throw new BadRequestError("`from` is in the future");
  return { from: start, to: end < now ? end : now };
}

/** `row` at the end of the key's list; the list is the map's own, made here. */
function addRow<T>(lists: Map<number, T[]>, key: number, row: T): void {
  const list = lists.get(key);
  if (list) list.push(row);
  else lists.set(key, [row]);
}

type PpvCounts = TeamSalesPpvResponse["pages"][number]["total"];
type PpvByPrice = TeamSalesPpvResponse["pages"][number]["byPrice"];

/** Counts together. Pure. */
export function ppvCountsOf(rows: readonly PpvCount[]): PpvCounts {
  const sum = (key: "sent" | "bought" | "netMills") => rows.reduce((total, row) => total + row[key], 0);
  return { sent: sum("sent"), bought: sum("bought"), netMills: sum("netMills") };
}

/** Every bucket in its order, empty ones included. Pure. */
export function byPriceOf(rows: readonly PpvCount[]): PpvByPrice {
  return PPV_PRICE_BUCKETS.map((bucket, index) => ({ bucket: bucket.key, ...ppvCountsOf(rows.filter((row) => row.bucket === index)) }));
}

export async function readTeamSalesPpv(
  app: AppContext,
  principal: AuthPrincipal,
  input: { query: SalesPeriod; pageScope: readonly number[] | undefined; signal?: AbortSignal | undefined },
): Promise<TeamSalesPpvResponse> {
  // A cookie session of any role, cut to the viewer's teams by the caller (`teamPagesFor`, services/teams.ts).
  requireTeamReader(principal);
  const now = new Date();
  const { from, to: end } = salesWindow(input.query, now, TEAM_SALES_MAX_DAYS);
  const [{ rows, asOf }, names] = await together(app.db, [
    () => readTeamStat(app, PPV_STAT, { from, to: end, now, scope: input.pageScope, signal: input.signal }),
    () => readTeamStatNames(app.db),
  ]);

  const pages = new Map<number, PpvCount[]>();
  const chatters = new Map<number, PpvCount[]>();
  for (const { pageId, doc } of rows) {
    for (const row of doc) {
      addRow(pages, pageId, row);
      if (row.userId !== null) addRow(chatters, row.userId, row);
    }
  }

  return {
    from: from.toISOString(),
    to: (asOf < end ? asOf : end).toISOString(),
    pages: [...pages.entries()]
      .map(([pageId, own]) => ({
        pageLabel: names.pages.get(pageId)?.label ?? "",
        platform: names.pages.get(pageId)?.platform ?? "",
        total: ppvCountsOf(own),
        byPrice: byPriceOf(own),
        firstPpv: byPriceOf(own.filter((row) => row.firstPpv)),
        withoutAuthor: ppvCountsOf(own.filter((row) => row.userId === null)).sent,
      }))
      .sort((a, b) => b.total.netMills - a.total.netMills || a.pageLabel.localeCompare(b.pageLabel)),
    chatters: [...chatters.entries()]
      .map(([userId, own]) => ({ userId, username: names.usernames.get(userId) ?? "", total: ppvCountsOf(own), byPrice: byPriceOf(own) }))
      .sort((a, b) => a.username.localeCompare(b.username)),
    serverNow: now.toISOString(),
  };
}

type ReplyCount = Pick<ReplyDelayCountRow, "bucket" | "replies" | "bought">;
type ReplyByDelay = TeamSalesRepliesResponse["pages"][number]["byDelay"];

/** Every delay bucket in its order, empty ones included; a row's `bucket` indexes REPLY_DELAY_BUCKETS. Pure. */
export function byDelayOf(rows: readonly ReplyCount[]): ReplyByDelay {
  return REPLY_DELAY_BUCKETS.map((bucket, index) => {
    const own = rows.filter((row) => row.bucket === index);
    return {
      bucket: bucket.key,
      replies: own.reduce((sum, row) => sum + row.replies, 0),
      bought: own.reduce((sum, row) => sum + row.bought, 0),
    };
  });
}

function totalOf(byDelay: ReplyByDelay) {
  return byDelay.reduce((total, cell) => ({ replies: total.replies + cell.replies, bought: total.bought + cell.bought }), { replies: 0, bought: 0 });
}

export async function readTeamSalesReplies(
  app: AppContext,
  principal: AuthPrincipal,
  input: { query: SalesPeriod; pageScope: readonly number[] | undefined; signal?: AbortSignal | undefined },
): Promise<TeamSalesRepliesResponse> {
  // A cookie session of any role, cut to the viewer's teams by the caller (`teamPagesFor`, services/teams.ts).
  requireTeamReader(principal);
  const now = new Date();
  const { from, to: end } = salesWindow(input.query, now, TEAM_SALES_MAX_DAYS);
  const [{ rows, asOf }, names] = await together(app.db, [
    () => readTeamStat(app, REPLIES_STAT, { from, to: end, now, scope: input.pageScope, signal: input.signal }),
    () => readTeamStatNames(app.db),
  ]);
  const to = repliesUntil(end, asOf);

  const pages = new Map<number, ReplyCount[]>();
  const chatters = new Map<number, ReplyCount[]>();
  for (const { pageId, doc } of rows) {
    for (const [userId, bucket, replies, bought] of doc) {
      const row = { bucket, replies, bought };
      addRow(pages, pageId, row);
      if (userId !== null) addRow(chatters, userId, row);
    }
  }
  const tableOf = (own: readonly ReplyCount[]) => {
    const byDelay = byDelayOf(own);
    return { total: totalOf(byDelay), byDelay };
  };

  return {
    from: from.toISOString(),
    to: (to <= from ? from : to).toISOString(),
    pages: [...pages.entries()]
      .map(([pageId, own]) => ({ pageLabel: names.pages.get(pageId)?.label ?? "", platform: names.pages.get(pageId)?.platform ?? "", ...tableOf(own) }))
      .sort((a, b) => b.total.replies - a.total.replies || a.pageLabel.localeCompare(b.pageLabel)),
    chatters: [...chatters.entries()]
      .map(([userId, own]) => ({ userId, username: names.usernames.get(userId) ?? "", ...tableOf(own) }))
      .sort((a, b) => a.username.localeCompare(b.username)),
    serverNow: now.toISOString(),
  };
}
