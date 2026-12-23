import { sql, type SQL } from "drizzle-orm";

import type { Database } from "../client.ts";
import { sendBeforeSale } from "./sale-facts-cut.ts";

// The activity of a chatter in the chat extension (0306, Chat Memory week 1):
// raw SQL over chatter_activity_minutes and chatter_activity_instances. The
// route (apps/runtime services/chatter-shifts.ts) decides which pages a beat
// may name; this file records it and reads it back. The shift itself is
// computed from the minutes when it is read.

const MINUTE_MS = 60_000;

/**
 * Whether the login `userId` (an SQL expression) is the owner's: a login of the owner role, or one the people registry
 * gives to a person of the owner role (the owner writes from a chatter login too). The owner is not a chatter: no sale
 * is the owner's, by a shift or by the last message to the fan (owner, 2026-11-12).
 */
export function isOwnerLogin(userId: SQL): SQL {
  return sql`(exists (select 1 from users owner_u where owner_u.id = ${userId} and owner_u.role = 'owner')
    or exists (select 1 from person_logins owner_l join people owner_p on owner_p.id = owner_l.person_id
      where owner_l.user_id = ${userId} and owner_p.role = 'owner'))`;
}

/** The owner's logins (`isOwnerLogin`). */
export async function listOwnerLoginIds(db: Database): Promise<Set<number>> {
  const result = await db.execute<{ id: string | number }>(sql`select u.id from users u where ${isOwnerLogin(sql`u.id`)}`);
  return new Set(result.rows.map((row) => Number(row.id)));
}

/** The start of the minute of `at`, as the minutes table keys it. Pure. */
export function activityMinuteOf(at: Date): Date {
  return new Date(Math.floor(at.getTime() / MINUTE_MS) * MINUTE_MS);
}

export interface ChatterActivityBeatInput {
  userId: number;
  instanceId: string;
  /** The hub's clock when the beat came. */
  at: Date;
  /** The pages the install has open, and when the person was last active on each (null: not since it opened). */
  pages: readonly { pageId: number; inputAt: Date | null }[];
  /** The beat closes the install: its last tab closed, or the person signed out. */
  closed: boolean;
}

/**
 * Records one beat: each page open in its minute, the minute of its last
 * activity marked active (a minute once active stays so), and the install's
 * last beat — closed or not — in one transaction.
 */
export async function recordChatterActivityBeat(db: Database, input: ChatterActivityBeatInput): Promise<void> {
  const rows = new Map<string, { pageId: number; minute: Date; input: boolean }>();
  const add = (pageId: number, minute: Date, active: boolean) => {
    const key = `${pageId}:${minute.getTime()}`;
    const known = rows.get(key);
    rows.set(key, { pageId, minute, input: active || (known?.input ?? false) });
  };
  for (const page of input.pages) {
    add(page.pageId, activityMinuteOf(input.at), false);
    if (page.inputAt !== null) add(page.pageId, activityMinuteOf(page.inputAt), true);
  }
  const minutes = [...rows.values()];

  await db.transaction(async (transaction) => {
    const tx = transaction as unknown as Database;
    if (minutes.length > 0) {
      await tx.execute(sql`
        insert into chatter_activity_minutes (user_id, page_id, minute, input)
        select ${input.userId}, f.page_id, f.minute, f.input
        from unnest(
          ${sql.param(minutes.map((row) => String(row.pageId)))}::bigint[],
          ${sql.param(minutes.map((row) => row.minute.toISOString()))}::timestamptz[],
          ${sql.param(minutes.map((row) => row.input))}::boolean[]
        ) as f(page_id, minute, input)
        on conflict (user_id, page_id, minute)
        do update set input = chatter_activity_minutes.input or excluded.input`);
    }
    await tx.execute(sql`
      insert into chatter_activity_instances (user_id, instance_id, last_beat_at, closed_at)
      values (${input.userId}, ${input.instanceId}, ${input.at.toISOString()}::timestamptz,
        ${input.closed ? input.at.toISOString() : null}::timestamptz)
      on conflict (user_id, instance_id)
      do update set last_beat_at = excluded.last_beat_at, closed_at = excluded.closed_at`);
  });
}

export interface ChatterActivityMinuteRow {
  userId: number;
  username: string;
  pageId: number;
  pageLabel: string;
  minute: Date;
  input: boolean;
}

/** Every page's label by id (a few dozen rows): deleted, test and model-less pages too. */
async function pageLabels(db: Database): Promise<Map<number, string>> {
  const result = await db.execute<{ id: string | number; label: string }>(sql`select id, label from pages`);
  return new Map(result.rows.map((row) => [Number(row.id), row.label]));
}

/** Every login's username by id (a few hundred rows). */
async function usernames(db: Database): Promise<Map<number, string>> {
  const result = await db.execute<{ id: string | number; username: string }>(sql`select id, username from users`);
  return new Map(result.rows.map((row) => [Number(row.id), row.username]));
}

/** The names a read of the activity gives its rows: every page's label and every login's username, by id. */
export interface ActivityNames {
  labels: ReadonlyMap<number, string>;
  usernames: ReadonlyMap<number, string>;
}

/** The names of the activity's rows: one read of them serves every window read with it. Two reads in turn (`db` may be a transaction). */
export async function readActivityNames(db: Database): Promise<ActivityNames> {
  return { labels: await pageLabels(db), usernames: await usernames(db) };
}

/** A read's condition on its logins: one (`userId`), some (`userIds`), or everyone's. */
function personOf(column: SQL, input: { userId?: number; userIds?: readonly number[] | undefined }): SQL {
  const one = input.userId === undefined ? sql`` : sql`and ${column} = ${input.userId}`;
  const some = input.userIds === undefined ? sql`` : sql`and ${column} = any(${sql.param(input.userIds.map(String))}::bigint[])`;
  return sql`${one} ${some}`;
}

/**
 * The pages a read names, as ids: "all" is every page there is (`pageLabels`), so the statement keeps to the
 * (page_id, minute) indexes instead of scanning the window of everyone's rows.
 */
function pageIdsOf(pages: "all" | readonly number[], labels: ReadonlyMap<number, string>): string[] {
  return (pages === "all" ? [...labels.keys()] : pages).map(String);
}

/**
 * The minutes of the pages in scope (`all` — every page) in [from, to), ordered by person and minute. The usernames
 * and labels come from their own small reads, not a join: the minutes' statement is an index scan by page and minute.
 *
 * The statement answers a row per login and page, its minutes packed in one text: a window of everyone's is tens of
 * thousands of minutes, and taking them apart row by row was most of the time of every read of the shifts.
 */
export async function listChatterActivityMinutes(
  db: Database,
  input: { from: Date; to: Date; pages: "all" | readonly number[]; userId?: number; userIds?: readonly number[] | undefined },
  /** Read already, for this window and others. */
  known?: ActivityNames,
): Promise<ChatterActivityMinuteRow[]> {
  if (input.pages !== "all" && input.pages.length === 0) return [];
  if (input.userIds !== undefined && input.userIds.length === 0) return [];
  const named = known ?? await readActivityNames(db);
  const person = personOf(sql`m.user_id`, input);
  const result = await db.execute<PackedRow>(sql`
    select m.user_id, m.page_id, ${PACKED_MINUTES} as packed
    from chatter_activity_minutes m
    where m.page_id = any(${sql.param(pageIdsOf(input.pages, named.labels))}::bigint[])
      and m.minute >= ${input.from.toISOString()}::timestamptz and m.minute < ${input.to.toISOString()}::timestamptz
      ${person}
    group by m.user_id, m.page_id`);
  return unpackMinutes(packedOf(result.rows), named);
}

type PackedRow = { user_id: string | number; page_id: string | number; packed: string };

/** The minutes `m` as one text: a minute is its number since the epoch, doubled, plus one for an active one. */
const PACKED_MINUTES = sql.raw("'[' || string_agg(((date_part('epoch', m.minute) / 60)::int * 2 + m.input::int)::text, ',') || ']'");

const packedOf = (rows: readonly PackedRow[]) =>
  rows.map((row) => ({ userId: Number(row.user_id), pageId: Number(row.page_id), minutes: JSON.parse(row.packed) as number[] }));

/** A stretch of a login's activity, [from, to). */
export interface ActivitySpan {
  userId: number;
  from: Date;
  to: Date;
}

/**
 * The minutes and messages of these logins, each in its own spans (whole minutes, no two of a login's overlapping), every
 * page: what `listChatterActivityMinutes` and `countAuthoredSendsByMinute` read of one window for everybody. One probe of
 * the primary key a login, page and span. In turn: the caller holds one connection.
 */
export async function listActivityOfSpans(
  db: Database, spans: readonly ActivitySpan[], named: ActivityNames,
): Promise<{ minutes: ChatterActivityMinuteRow[]; sends: AuthoredSendMinuteRow[] }> {
  if (spans.length === 0) return { minutes: [], sends: [] };
  const asked = sql`unnest(
    ${sql.param(spans.map((span) => String(span.userId)))}::bigint[], ${sql.param(spans.map((span) => span.from.toISOString()))}::timestamptz[],
    ${sql.param(spans.map((span) => span.to.toISOString()))}::timestamptz[]) as w(user_id, t_from, t_to)`;
  const minutes = await db.execute<PackedRow>(sql`
    select w.user_id, p.id as page_id, ${PACKED_MINUTES} as packed
    from ${asked}
    cross join unnest(${sql.param(pageIdsOf("all", named.labels))}::bigint[]) as p(id)
    -- offset 0: probes of the key. Joined flat, the planner reads the whole table for a handful of logins.
    cross join lateral (
      select n.minute, n.input from chatter_activity_minutes n
      where n.user_id = w.user_id and n.page_id = p.id and n.minute >= w.t_from and n.minute < w.t_to
      offset 0) m
    group by w.user_id, p.id`);
  const sends = await db.execute<PackedRow>(sql`
    select s.user_id, s.page_id, ${PACKED_SENDS} as packed
    from (
      select w.user_id, a.page_id, ${SEND_MINUTE} as minute, count(*) as sends
      from ${asked}
      cross join lateral (
        select c.page_id, c.observed_at from client_send_attributions c
        where c.user_id = w.user_id and c.observed_at >= w.t_from and c.observed_at < w.t_to
        offset 0) a
      group by 1, 2, 3) s
    group by s.user_id, s.page_id`);
  return { minutes: unpackMinutes(packedOf(minutes.rows), named), sends: unpackSends(sends.rows, named.labels) };
}

/**
 * The minutes of packed rows (`listChatterActivityMinutes`), ordered by person, minute and page. (user_id, minute,
 * page_id) is the primary key reordered, so no two tie. Pure.
 */
export function unpackMinutes(
  packed: ReadonlyArray<{ userId: number; pageId: number; minutes: readonly number[] }>,
  named: ActivityNames,
): ChatterActivityMinuteRow[] {
  const pageIds = [...new Set(packed.map((row) => row.pageId))].sort((a, b) => a - b);
  const rankOf = new Map(pageIds.map((pageId, rank) => [pageId, rank]));
  const byUser = new Map<number, Array<(typeof packed)[number]>>();
  for (const row of packed) {
    const known = byUser.get(row.userId);
    if (known === undefined) byUser.set(row.userId, [row]);
    else known.push(row);
  }
  const rows: ChatterActivityMinuteRow[] = [];
  for (const userId of [...byUser.keys()].sort((a, b) => a - b)) {
    const pages = byUser.get(userId)!;
    // One number a minute, its page's place and its mark in the lowest digits: sorted as numbers, not by a comparator.
    const keys = new Float64Array(pages.reduce((count, page) => count + page.minutes.length, 0));
    let at = 0;
    for (const page of pages) {
      const rank = rankOf.get(page.pageId)!;
      for (const minute of page.minutes) {
        keys[at] = Math.floor(minute / 2) * pageIds.length * 2 + rank * 2 + minute % 2;
        at += 1;
      }
    }
    keys.sort();
    // Both are foreign keys: a minute always has its login and its page.
    const username = named.usernames.get(userId) ?? "";
    for (const key of keys) {
      const pageId = pageIds[Math.floor(key / 2) % pageIds.length]!;
      rows.push({
        userId,
        username,
        pageId,
        pageLabel: named.labels.get(pageId) ?? "",
        minute: new Date(Math.floor(key / (pageIds.length * 2)) * MINUTE_MS),
        input: key % 2 === 1,
      });
    }
  }
  return rows;
}

/**
 * Of these pages, the ones with a minute of anyone (of `userIds`, when given) in [from, to), with their labels: the
 * pages a read of the window's minutes would name (`listChatterActivityMinutes`). One index probe a page.
 */
export async function listPagesActiveIn(
  db: Database,
  input: { pageIds: readonly number[]; from: Date; to: Date; userIds?: readonly number[] | undefined },
): Promise<Map<number, string>> {
  if (input.pageIds.length === 0 || input.userIds?.length === 0) return new Map();
  const result = await db.execute<{ id: string | number; label: string }>(sql`
    select p.id, p.label from pages p
     where p.id = any(${sql.param(input.pageIds.map(String))}::bigint[])
       and exists (
         select 1 from chatter_activity_minutes m
          where m.page_id = p.id
            and m.minute >= ${input.from.toISOString()}::timestamptz and m.minute < ${input.to.toISOString()}::timestamptz
            ${personOf(sql`m.user_id`, { userIds: input.userIds })})`);
  return new Map(result.rows.map((row) => [Number(row.id), row.label]));
}

export interface AuthoredSendMinuteRow {
  userId: number;
  pageId: number;
  pageLabel: string;
  minute: Date;
  sends: number;
}

/** The minute of the message `a`, and the counted minutes `s` as one text: the minute's number since the epoch, its count. */
const SEND_MINUTE = sql.raw("floor(date_part('epoch', a.observed_at) / 60)::int");
const PACKED_SENDS = sql.raw("'[' || string_agg(s.minute::text || ',' || s.sends::text, ',') || ']'");

function unpackSends(rows: readonly PackedRow[], labels: ReadonlyMap<number, string>): AuthoredSendMinuteRow[] {
  return rows.flatMap((row) => {
    const [userId, pageId] = [Number(row.user_id), Number(row.page_id)];
    const pageLabel = labels.get(pageId) ?? "";
    const packed = JSON.parse(row.packed) as number[];
    return Array.from({ length: packed.length / 2 }, (_, index) => ({
      userId, pageId, pageLabel, minute: new Date(packed[index * 2]! * MINUTE_MS), sends: packed[index * 2 + 1]!,
    }));
  });
}

/** Messages with an author per person, page and minute, on the pages in scope, in [from, to). */
export async function countAuthoredSendsByMinute(
  db: Database,
  input: { from: Date; to: Date; pages: "all" | readonly number[]; userId?: number; userIds?: readonly number[] | undefined },
  known?: Pick<ActivityNames, "labels">,
): Promise<AuthoredSendMinuteRow[]> {
  if (input.pages !== "all" && input.pages.length === 0) return [];
  if (input.userIds !== undefined && input.userIds.length === 0) return [];
  const labels = known?.labels ?? await pageLabels(db);
  const person = personOf(sql`a.user_id`, input);
  // A row per login and page, its minutes packed as the activity's are.
  const result = await db.execute<PackedRow>(sql`
    select s.user_id, s.page_id, ${PACKED_SENDS} as packed
    from (
      select a.user_id, a.page_id, ${SEND_MINUTE} as minute, count(*) as sends
      from client_send_attributions a
      where a.page_id = any(${sql.param(pageIdsOf(input.pages, labels))}::bigint[])
        and a.observed_at >= ${input.from.toISOString()}::timestamptz and a.observed_at < ${input.to.toISOString()}::timestamptz
        ${person}
      group by 1, 2, 3) s
    group by s.user_id, s.page_id`);
  return unpackSends(result.rows, labels);
}

/**
 * Who last wrote to each sale's fan on its page before it, within `hours`, by
 * the sale's id (the message's time as `sendBeforeSale` reads it); the owner's
 * messages are passed over (`isOwnerLogin`): the chatter who wrote before the
 * owner stepped in is the last. A sale with no such message is left out.
 */
export async function listSaleLastWriters(
  db: Database,
  input: { sales: ReadonlyArray<{ transactionId: number; pageId: number; fanRef: string; at: Date }>; hours: number },
): Promise<Map<number, number>> {
  if (input.sales.length === 0) return new Map();
  const send = sendBeforeSale(sql`make_interval(hours => ${input.hours})`);
  const result = await db.execute<{ transaction_id: string | number; user_id: string | number }>(sql`
    select s.id as transaction_id, w.user_id
    from unnest(
      ${sql.param(input.sales.map((sale) => String(sale.transactionId)))}::bigint[],
      ${sql.param(input.sales.map((sale) => String(sale.pageId)))}::bigint[],
      ${sql.param(input.sales.map((sale) => sale.fanRef))}::text[],
      ${sql.param(input.sales.map((sale) => sale.at.toISOString()))}::timestamptz[]
    ) as s(id, page_id, fan_ref, at)
    join lateral (
      select a.user_id
      from ${send.from}
      where ${send.where}
        and not ${isOwnerLogin(sql`a.user_id`)}
      -- Two sends of one moment: the later the client saw, then the later id (a stable answer, read after read).
      order by ${send.sentAt} desc, a.observed_at desc, a.platform_message_id desc
      limit 1
    ) w on true`);
  return new Map(result.rows.map((row) => [Number(row.transaction_id), Number(row.user_id)]));
}

export interface RecentPageAuthorRow {
  fanRef: string;
  conversationRef: string | null;
  userId: number;
  username: string;
  lastSentAt: Date;
  /** The person's extension beat after this message. */
  heardSince: boolean;
  /** The person has an install that beats now and has not closed. */
  openNow: boolean;
  /** The newest beat of an install that has not closed. */
  openBeatAt: Date | null;
}

/**
 * The authors of the page's messages of the last `minutes`, one row per fan
 * and person with their newest message, and what the person's installs said
 * since: whether one beat after it, and whether one is open now (not closed,
 * last beat within `lostMinutes`).
 */
export async function listRecentPageAuthors(
  db: Database,
  input: { pageId: number; now: Date; minutes: number; lostMinutes: number },
): Promise<RecentPageAuthorRow[]> {
  const now = input.now.toISOString();
  const lost = input.now.getTime() - input.lostMinutes * 60_000;
  const result = await db.execute<{
    fan_ref: string; conversation_ref: string | null; user_id: string | number; username: string;
    last_sent_at: Date | string; heard_since: boolean; open_beat_at: Date | string | null;
  }>(sql`
    with recent as (
      select a.fan_ref, max(a.conversation_ref) as conversation_ref, a.user_id, max(a.observed_at) as last_sent_at
      from client_send_attributions a
      where a.page_id = ${input.pageId}
        and a.observed_at > ${now}::timestamptz - make_interval(mins => ${input.minutes})
      group by a.fan_ref, a.user_id
    )
    select r.fan_ref, r.conversation_ref, r.user_id, u.username, r.last_sent_at,
      exists (
        select 1 from chatter_activity_instances i
        where i.user_id = r.user_id and i.last_beat_at >= r.last_sent_at
      ) as heard_since,
      (select max(i.last_beat_at) from chatter_activity_instances i where i.user_id = r.user_id and i.closed_at is null) as open_beat_at
    from recent r
    join users u on u.id = r.user_id`);
  return result.rows.map((row) => {
    const openBeatAt = row.open_beat_at === null ? null : new Date(row.open_beat_at);
    return {
      fanRef: row.fan_ref,
      conversationRef: row.conversation_ref,
      userId: Number(row.user_id),
      username: row.username,
      lastSentAt: new Date(row.last_sent_at),
      heardSince: row.heard_since,
      openNow: openBeatAt !== null && openBeatAt.getTime() > lost,
      openBeatAt,
    };
  });
}

export interface HandoffFanRow {
  fanRef: string;
  conversationRef: string | null;
  username: string | null;
  alias: string | null;
  lastSentAt: Date;
  /** Messages with an author to the fan in the window, and who wrote them, the latest first. */
  messages: number;
  chatters: string[];
}

/**
 * The fans of the page that someone wrote to in the last `hours`, the latest
 * first, with how many messages and who: what the outgoing shift was busy with.
 */
export async function listHandoffFans(
  db: Database,
  input: { pageId: number; now: Date; hours: number; limit: number },
): Promise<HandoffFanRow[]> {
  const result = await db.execute<{
    fan_ref: string; conversation_ref: string | null; username: string | null; page_alias: string | null;
    last_sent_at: Date | string; messages: string | number; chatters: string[];
  }>(sql`
    with recent as (
      select a.fan_ref, max(a.conversation_ref) as conversation_ref, max(a.observed_at) as last_sent_at, count(*) as messages,
        array_agg(distinct u.username) as chatters
      from client_send_attributions a
      join users u on u.id = a.user_id
      where a.page_id = ${input.pageId}
        and a.observed_at > ${input.now.toISOString()}::timestamptz - make_interval(hours => ${input.hours})
      group by a.fan_ref
    )
    select r.fan_ref, coalesce(r.conversation_ref, case when p.platform = 'onlyfans' then r.fan_ref end) as conversation_ref,
      f.username, pf.page_alias, r.last_sent_at, r.messages, r.chatters
    from recent r
    join pages p on p.id = ${input.pageId}
    left join fans f on f.platform = p.platform and f.platform_user_id = r.fan_ref
    left join page_fans pf on pf.platform_account_id = ${input.pageId} and pf.fan_id = f.id
    order by r.last_sent_at desc
    limit ${input.limit}`);
  return result.rows.map((row) => ({
    fanRef: row.fan_ref,
    conversationRef: row.conversation_ref,
    username: row.username,
    alias: row.page_alias,
    lastSentAt: new Date(row.last_sent_at),
    messages: Number(row.messages),
    chatters: row.chatters,
  }));
}

/** The page's open promises: active facts of kind `promise`, the newest first. */
export async function listPageOpenPromises(
  db: Database,
  input: { pageId: number; limit: number },
): Promise<Array<{ fanRef: string; conversationRef: string; text: string; messageRef: string; messageAt: Date | null }>> {
  const result = await db.execute<{
    fan_ref: string; conversation_ref: string; text: string; message_ref: string; message_at: Date | string | null;
  }>(sql`
    select f.platform_user_id as fan_ref, ff.conversation_ref, ff.text, ff.message_ref, ff.message_at
    from fan_facts ff
    join fans f on f.id = ff.fan_id
    where ff.page_id = ${input.pageId} and ff.kind = 'promise' and ff.state = 'active'
    order by ff.message_at desc nulls last, ff.id desc
    limit ${input.limit}`);
  return result.rows.map((row) => ({
    fanRef: row.fan_ref,
    conversationRef: row.conversation_ref,
    text: row.text,
    messageRef: row.message_ref,
    messageAt: row.message_at === null ? null : new Date(row.message_at),
  }));
}
