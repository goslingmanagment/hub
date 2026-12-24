import { SHIFT_REVIEW_DELETED_UNSEEN_SECONDS } from "@agency_hub_core/contracts";
import { STANDING_SALE, wroteToFanSql, type WbMark, type WbRowChange } from "@agency_hub_core/db";
import { composedGroupOf, parseWorkKey, WORK_LONGEST_MS, type WbShiftDoc, type WbShiftPage, type WrittenBy } from "@agency_hub_core/shared";
import { sql } from "drizzle-orm";

import { bigints, keysIn, texts } from "../keys.ts";
import type { WbComputed, WbKind } from "../kind.ts";
import type { WbRead } from "../read.ts";
import { workKind } from "./work.ts";

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
/** The first message of a piece of work comes some seconds before its first minute with an action. */
const LEAD = sql`interval '5 minutes'`;

/** A piece of work as its row of kind `work` has it now, up to the next one of the login. */
interface Piece {
  key: string;
  userId: number;
  day: string;
  pages: number[];
  startedAt: string;
  /** Null — it goes on. */
  endedAt: string | null;
  nextAt: string | null;
}

/**
 * What a person wrote in a piece of their work: how many messages and of them with a price, to how many fans, who of them
 * bought, what the messages were written with. Only that: the time and the pages are the row of kind `work`, the money is
 * the sales' (`kinds/sale.ts`), the numbers of quality `shiftQuality`'s, and «Мои смены» is put together of all four.
 */
export const shiftKind: WbKind<WbShiftDoc, null> = {
  kind: "shift",
  lane: "work",
  stage: 4,
  schema: 1,
  since: workKind.since!,
  // Hundreds of messages a piece, each read from where it lies.
  atOnce: 10,
  inputs: [
    { rows: "work", keysOf: ofWork },
    { table: "client_send_attributions", coalesceMs: 5_000, keysOf: ofSends },
    { table: "transactions", keysOf: ofSales },
    // A price the extension did not see, and a message taken back, come with the archive, later than the message.
    { timed: "message_archive" },
    // Who a fan is on the site, which site a page is of and which chat is with another page of ours: none of it changes once it is here.
    { timed: "fans" },
    { timed: "pages" },
    { timed: "page_dm_threads" },
  ],
  async compute(db, keys, now) {
    const pieces = await piecesOf(db, keys);
    if (pieces.length === 0) return [];
    const spans = sql`unnest(${texts(pieces.map((one) => one.key))}, ${bigints(pieces.map((one) => one.userId))}, ${moments(pieces.map((one) => one.startedAt))},
      ${moments(pieces.map((one) => one.endedAt ?? now.toISOString()))}, ${moments(pieces.map((one) => one.nextAt))}) as k(key, user_id, starts, ends, next)`;
    const counted = await db.execute<{ key: string; page_id: string; day: string; composed_with: string | null; sent: number; messages: number; priced: number }>(sql`
      select k.key, a.page_id, to_char(a.observed_at at time zone 'Europe/Moscow', 'YYYY-MM-DD') as day, a.composed_with, count(*)::int as sent,
             count(*) filter (where a.observed_at >= k.starts and a.observed_at < k.ends)::int as messages,
             count(*) filter (where a.observed_at >= k.starts and a.observed_at < k.ends and (a.priced or coalesce(m.price_mills, 0) > 0))::int as priced
        from ${spans}
        join client_send_attributions a on a.user_id = k.user_id and a.observed_at >= k.starts - ${LEAD} and a.observed_at < coalesce(k.next - ${LEAD}, 'infinity')
        left join message_archive m on m.account_id = a.page_id and m.platform = a.platform and m.message_ref = a.platform_message_id
       group by 1, 2, 3, 4`);
    const written = await db.execute<{ key: string; page_id: string; fan: string; paid: boolean }>(sql`
      select w.key, w.page_id, left(md5(w.page_id || ':' || w.fan_ref), 12) as fan,
             exists (select 1 from fans f join transactions t on t.fan_id = f.id and t.platform_account_id = w.page_id
                      where f.platform = p.platform and f.platform_user_id = w.fan_ref and t.occurred_at >= w.first and t.occurred_at < w.ends and ${STANDING_SALE}) as paid
        from (select k.key, k.ends, a.page_id, a.fan_ref, min(a.observed_at) as first from ${spans}
                join client_send_attributions a on a.user_id = k.user_id and a.observed_at >= k.starts and a.observed_at < k.ends
                left join message_archive m on m.account_id = a.page_id and m.platform = a.platform and m.message_ref = a.platform_message_id
               where ${wroteToFanSql("a", "m", SHIFT_REVIEW_DELETED_UNSEEN_SECONDS)}
               group by 1, 2, 3, 4) w
        join pages p on p.id = w.page_id`);
    const platforms = new Map((await db.execute<{ id: string; platform: string }>(sql`select id, platform from pages`)).rows.map((row) => [Number(row.id), row.platform]));
    return pieces.map((piece) => rowOf(piece, platforms, counted.rows.filter((row) => row.key === piece.key), written.rows.filter((row) => row.key === piece.key), now));
  },
  allKeys: workKind.allKeys,
  forViewer: ({ doc }) => doc,
};

/** One going on changes by its marks alone, but for a price that comes late: it is looked at again ever seldomer. Pure. */
export function nextLook(endedAt: string | null, now: Date): Date {
  const age = endedAt === null ? 0 : now.getTime() - Date.parse(endedAt);
  return new Date(now.getTime() + Math.min(DAY_MS, Math.max(5 * MINUTE_MS, age / 10)));
}

interface Counted { page_id: string; day: string; composed_with: string | null; sent: number; messages: number; priced: number }

function rowOf(
  piece: Piece, platforms: ReadonlyMap<number, string>, counted: readonly Counted[], written: readonly { page_id: string; fan: string; paid: boolean }[], now: Date,
): WbComputed<WbShiftDoc, null> {
  const pages: Record<string, WbShiftPage> = {};
  const pageOf = (id: number) => (pages[id] ??= { platform: platforms.get(id) ?? "", messages: 0, priced: 0, written: [], paid: [] });
  for (const page of piece.pages) pageOf(page);
  const sent: WbShiftDoc["sent"] = {};
  for (const row of counted) {
    const page = pageOf(Number(row.page_id));
    page.messages += row.messages;
    page.priced += row.priced;
    const by = ((sent[row.day] ??= {})[row.page_id] ??= { hand: 0, reply: 0, fix: 0, greet: 0, other: 0 } satisfies WrittenBy);
    by[composedGroupOf(row.composed_with)] += row.sent;
  }
  for (const { page_id, fan, paid } of [...written].sort((left, right) => (left.fan < right.fan ? -1 : 1))) {
    pageOf(Number(page_id)).written.push(fan);
    if (paid) pageOf(Number(page_id)).paid.push(fan);
  }
  return {
    key: piece.key, pageId: null, userId: piece.userId, day: piece.day, doc: { pages, sent }, ownerDoc: null,
    audience: { logins: [piece.userId] }, dueAt: nextLook(piece.endedAt, now),
  };
}

async function piecesOf(db: WbRead, keys: readonly string[]): Promise<Piece[]> {
  const result = await db.execute<{ key: string; user_id: string; day: string; pages: number[]; started_at: string; ended_at: string | null; next_at: string | null }>(sql`
    select w.key, w.user_id::text, w.day::text, array(select (page ->> 'id')::int from jsonb_array_elements(w.doc -> 'pages') as page) as pages,
           w.doc ->> 'startedAt' as started_at, w.doc ->> 'endedAt' as ended_at,
           (select min(n.doc ->> 'startedAt') from wb_rows n
             where n.kind = 'work' and n.user_id = w.user_id and n.day >= w.day and not n.deleted and n.doc ->> 'startedAt' > w.doc ->> 'startedAt') as next_at
      from wb_rows w where w.kind = 'work' and w.key = any(${texts(keys)}) and not w.deleted`);
  return result.rows.map((row) => ({
    key: row.key, userId: Number(row.user_id), day: row.day, pages: row.pages, startedAt: row.started_at, endedAt: row.ended_at, nextAt: row.next_at,
  }));
}

/** A piece that came, went or moved its start is where the one before it ends. */
async function ofWork(changes: readonly WbRowChange[], db: WbRead): Promise<string[]> {
  const before = changes.map(({ key }) => parseWorkKey(key)).map(({ userId, startedAt }) => ({ userId, at: startedAt - 1 }));
  return [...changes.map((change) => change.key), ...await lastBefore(db, before)];
}

async function ofSends(marks: readonly WbMark[], db: WbRead): Promise<string[]> {
  return lastBefore(db, marks.flatMap(({ userId, at }) => (userId === null || at === null ? [] : [
    { userId, at: at.getTime() }, { userId, at: at.getTime() + 5 * MINUTE_MS },
  ])));
}

/** The last piece of each login begun by then. */
const lastBefore = (db: WbRead, asked: readonly { userId: number; at: number }[]): Promise<string[]> => keysIn(db, sql`
  select distinct p.key from unnest(${bigints(asked.map((one) => one.userId))}, ${moments(asked.map((one) => new Date(one.at).toISOString()))}) as m(user_id, at)
    cross join lateral (
      select w.key from wb_rows w
       where w.kind = 'work' and w.user_id = m.user_id and not w.deleted and w.day <= (m.at at time zone 'Europe/Moscow')::date and (w.doc ->> 'startedAt')::timestamptz <= m.at
       order by w.day desc, w.doc ->> 'startedAt' desc limit 1) p`);

/** Whoever was at work then and had written to the fan who bought. */
async function ofSales(marks: readonly WbMark[], db: WbRead): Promise<string[]> {
  const sales = marks.filter((mark) => mark.ref !== null && mark.at !== null);
  return keysIn(db, sql`
    select distinct w.key
      from unnest(${bigints(sales.map((mark) => mark.pageId))}, ${bigints(sales.map((mark) => mark.ref))}, ${moments(sales.map((mark) => mark.at!.toISOString()))}) as m(page_id, fan_id, at)
      join fans f on f.id = m.fan_id
      join client_send_attributions a on a.page_id = m.page_id and a.fan_ref = f.platform_user_id
       and a.observed_at <= m.at and a.observed_at > m.at - ${`${WORK_LONGEST_MS} milliseconds`}::interval
      join wb_rows w on w.kind = 'work' and w.user_id = a.user_id and not w.deleted
       and w.day between (a.observed_at at time zone 'Europe/Moscow')::date - 2 and (a.observed_at at time zone 'Europe/Moscow')::date
       and (w.doc ->> 'startedAt')::timestamptz <= a.observed_at and coalesce((w.doc ->> 'endedAt')::timestamptz, 'infinity') > m.at`);
}

const moments = (values: readonly (string | null)[]) => sql`${sql.param([...values])}::timestamptz[]`;
