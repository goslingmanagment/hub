import { sql } from "drizzle-orm";

import type { Database } from "../client.ts";
import { ppvBoughtSql, seenMessageSql, sentMediaKeySql } from "./shift-sql.ts";

// The stored numbers of closed shifts (0417 `shift_numbers`, products package N). What a row holds is
// apps/runtime services/chatter-numbers.ts `shiftNumbersOf`'s answer, written by the job team.shift-numbers; this file
// only stores, finds and marks. Raw SQL: the table is defined by its migration alone. Database only.

export interface StoredShiftNumbers {
  userId: number;
  startedAt: Date;
  endedAt: Date;
  workedMinutes: number;
  revision: number;
  key: string;
  inputsMark: string;
  /** The ShiftNumbersRow as written (chatter-numbers.ts). */
  numbers: Record<string, unknown>;
  computedAt: Date;
}

type Stamp = Date | string;
type Num = string | number;

/** The stored rows of these logins' shifts that began in [from, to). */
export async function listStoredShiftNumbers(
  db: Database,
  input: { userIds: readonly number[]; from: Date; to: Date },
): Promise<StoredShiftNumbers[]> {
  if (input.userIds.length === 0) return [];
  const result = await db.execute<{
    user_id: Num; started_at: Stamp; ended_at: Stamp; worked_minutes: Num; revision: Num; key: string; inputs_mark: string;
    numbers: Record<string, unknown>; computed_at: Stamp;
  }>(sql`
    select user_id, started_at, ended_at, worked_minutes, revision, key, inputs_mark, numbers, computed_at
      from shift_numbers
     where user_id = any(${sql.param(input.userIds.map(String))}::bigint[])
       and started_at >= ${input.from.toISOString()}::timestamptz and started_at < ${input.to.toISOString()}::timestamptz`);
  return result.rows.map((row) => ({
    userId: Number(row.user_id),
    startedAt: new Date(row.started_at),
    endedAt: new Date(row.ended_at),
    workedMinutes: Number(row.worked_minutes),
    revision: Number(row.revision),
    key: row.key,
    inputsMark: row.inputs_mark,
    numbers: row.numbers,
    computedAt: new Date(row.computed_at),
  }));
}

/** The parts of the pages of these shifts, as stored: whether a row is still of its shift is the caller's to say. */
export async function listStoredShiftParts(
  db: Database, shifts: readonly { userId: number; startedAt: Date }[],
): Promise<Array<Pick<StoredShiftNumbers, "userId" | "startedAt" | "endedAt" | "revision"> & { byPage: Record<string, unknown> | null }>> {
  if (shifts.length === 0) return [];
  const result = await db.execute<{ user_id: Num; started_at: Stamp; ended_at: Stamp; revision: Num; by_page: Record<string, unknown> | null }>(sql`
    select n.user_id, n.started_at, n.ended_at, n.revision, n.numbers->'byPage' as by_page
      from unnest(${sql.param(shifts.map((one) => String(one.userId)))}::bigint[], ${sql.param(shifts.map((one) => one.startedAt.toISOString()))}::timestamptz[]) as s(user_id, started_at)
      join shift_numbers n on n.user_id = s.user_id and n.started_at = s.started_at`);
  return result.rows.map((row) => ({
    userId: Number(row.user_id), startedAt: new Date(row.started_at), endedAt: new Date(row.ended_at), revision: Number(row.revision), byPage: row.by_page,
  }));
}

/** Writes a closed shift's numbers over whatever its start held. One short statement: no transaction is held. */
export async function upsertShiftNumbers(db: Database, row: Omit<StoredShiftNumbers, "computedAt">, now: Date): Promise<void> {
  await db.execute(sql`
    insert into shift_numbers (user_id, started_at, ended_at, worked_minutes, revision, key, inputs_mark, numbers, computed_at)
    values (${row.userId}, ${row.startedAt.toISOString()}::timestamptz, ${row.endedAt.toISOString()}::timestamptz, ${row.workedMinutes},
      ${row.revision}, ${row.key}, ${row.inputsMark}, ${JSON.stringify(row.numbers)}::jsonb, ${now.toISOString()}::timestamptz)
    on conflict (user_id, started_at) do update set
      ended_at = excluded.ended_at, worked_minutes = excluded.worked_minutes, revision = excluded.revision, key = excluded.key,
      inputs_mark = excluded.inputs_mark, numbers = excluded.numbers, computed_at = excluded.computed_at`);
}

/**
 * A cheap mark of the facts a shift's numbers are read from (`readShiftNumbers`): the page messages of its window and
 * the wait horizon before it (with their deletions, pending contents and the prices the archive learned), the author
 * reports there (with the client's PPV flags and Hi greetings), the PPVs of the window bought since, the purchases of
 * the window, the login's AI texts. Only within the reads it always made: no other table. Any of them moving — a late
 * author report, a late message, a PPV bought days later — changes the mark, and the row is recomputed.
 *
 * Besides the counts, each of the two message reads folds a hash of each row's facts in, order-free (a sum of
 * `hashtext`): a message's page, chat, ref, time, price, files (their number and ids, `sentMediaKeySql`: one file id
 * set right makes five personal PPVs a broadcast), text and deletion; a report's page, message, author, PPV flag, how
 * it was written and whether it was edited. So an edited text (whether it follows a PPV up), or a price or a flag moved
 * from one message or page to another, leaves no stale row although every count stays. The PPVs bought fold in which
 * ones they are, the archive's and a reported priced send's the archive does not hold yet (the socket's copy, read by
 * the review): bought by its offer, an order of it, a purchase of its offer or bundle (any fan's, any time: their
 * number) or an OnlyFans unlock. A superset: a change that moves no number only costs a recomputation. The shadow
 * check (`compareShiftNumbers`) is the proof.
 */
export async function shiftInputsMark(
  db: Database,
  input: { userId: number; pageIds: readonly number[]; start: Date; end: Date; horizonHours: number; aiLookbackMinutes: number; deletedUnseenSeconds: number },
): Promise<string> {
  if (input.pageIds.length === 0) return "none";
  const pages = sql`${sql.param(input.pageIds.map(String))}::bigint[]`;
  const from = sql`${input.start.toISOString()}::timestamptz`;
  const to = sql`${input.end.toISOString()}::timestamptz + interval '1 millisecond'`;
  const horizon = sql`${from} - make_interval(hours => ${input.horizonHours})`;
  const result = await db.execute<{ mark: string }>(sql`
    select concat_ws('/',
      (select concat_ws('.', count(*), count(*) filter (where m.deleted_at is not null), count(*) filter (where m.content_pending),
          count(*) filter (where ${seenMessageSql("m", input.deletedUnseenSeconds)}),
          count(*) filter (where m.is_sent_by_me and m.price_mills > 0),
          coalesce(sum(m.price_mills) filter (where m.is_sent_by_me and m.price_mills > 0), 0),
          coalesce(sum(hashtext(row(m.account_id, m.message_ref, m.conversation_ref, extract(epoch from m.occurred_at),
            m.is_sent_by_me, m.price_mills, m.message_type, case when jsonb_typeof(m.media_metadata) = 'array' then jsonb_array_length(m.media_metadata) end,
            ${sentMediaKeySql("m")}, extract(epoch from m.deleted_at), m.content_pending, m.text_plain)::text)::bigint), 0))
         from message_archive m
        where m.account_id = any(${pages}) and m.occurred_at > ${horizon} and m.occurred_at < ${to}),
      (select concat_ws('.', count(*), count(distinct a.user_id), count(*) filter (where a.priced),
          count(*) filter (where a.composed_with = 'hi'),
          coalesce(sum(hashtext(row(a.page_id, a.platform_message_id, a.user_id, a.priced, a.composed_with, a.edited,
            extract(epoch from a.observed_at))::text)::bigint), 0))
         from client_send_attributions a
        where a.page_id = any(${pages}) and a.observed_at > ${horizon} - interval '1 hour' and a.observed_at < ${to} + interval '1 hour'),
      -- The PPVs of the window bought since, and which: priced by the archive, or by the sender's extension (a hinted PPV).
      (select concat_ws('.', count(*), coalesce(sum(hashtext(row(p.account_id, p.message_ref)::text)::bigint), 0))
         from message_archive p
        where p.account_id = any(${pages}) and p.occurred_at >= ${from} and p.occurred_at < ${to} and p.is_sent_by_me
          and (p.price_mills > 0 or exists (
            select 1 from client_send_attributions h
            where h.platform = p.platform and h.page_id = p.account_id and h.platform_message_id = p.message_ref and h.priced))
          and ${ppvBoughtSql({ pageId: "p.account_id", platform: "p.platform", ref: "p.message_ref", conv: "p.conversation_ref", at: "p.occurred_at" })}),
      -- The reported priced sends of the window the archive does not hold yet, by what says them bought: the tables of
      -- ppvBoughtSql without the socket's chat and time (a superset); the purchases of the offer, its archived sends and
      -- the threads linked to its buyers move the mark too. Both "offset 0" barriers keep the archive anti-join ahead of
      -- the per-row purchase lookups (so archived sends never scan transactions) and compute each lookup once.
      (select concat_ws('.', count(*), coalesce(sum(hashtext(row(b.page_id, b.platform_message_id, b.unlocked, b.ordered, b.purchases, b.offers, b.buyers)::text)::bigint), 0))
         from (
           select u.page_id, u.platform_message_id,
             case u.platform
               when 'fansly' then exists (
                 select 1 from message_media_offers mo
                 where mo.page_id = u.page_id and mo.message_ref = u.platform_message_id and mo.purchase_state = 'purchased')
               when 'onlyfans' then exists (
                 select 1 from page_dm_messages d
                 where d.platform_account_id = u.page_id and d.platform_message_id = u.platform_message_id and d.purchased_at is not null)
               else false
             end as unlocked,
             u.platform = 'fansly' and exists (
               select 1 from media_orders o where o.page_id = u.page_id and o.message_ref = u.platform_message_id) as ordered,
             case when u.platform = 'fansly' then (
               select concat_ws(':', count(*), coalesce(sum(hashtext(row(t.id, extract(epoch from t.occurred_at), t.fan_id)::text)::bigint), 0))
               from message_media_offers mo
               join transactions t on t.platform_account_id = mo.page_id and t.canonical_type = 'message_purchase' and t.is_active
                 and t.occurred_at >= ${from}
                 and t.correlation_id in (mo.media_offer_ref, mo.bundle_ref)
               where mo.page_id = u.page_id and mo.message_ref = u.platform_message_id) else '0:0' end as purchases,
             case when u.platform = 'fansly' then (
               select coalesce(sum(hashtext(row(later.message_ref, later.conversation_ref, extract(epoch from later.occurred_at))::text)::bigint), 0)
               from message_media_offers mo
               join message_media_offers lo on lo.page_id = mo.page_id
                 and (lo.media_offer_ref in (mo.media_offer_ref, mo.bundle_ref) or lo.bundle_ref in (mo.media_offer_ref, mo.bundle_ref))
               join message_archive later on later.account_id = lo.page_id and later.platform = 'fansly'
                 and later.message_ref = lo.message_ref and later.is_sent_by_me and later.occurred_at >= ${from}
               where mo.page_id = u.page_id and mo.message_ref = u.platform_message_id) else 0 end as offers,
             case when u.platform = 'fansly' then (
               select coalesce(sum(hashtext(row(th.platform_conversation_id, th.fan_id)::text)::bigint), 0)
               from message_media_offers mo
               join transactions t on t.platform_account_id = mo.page_id and t.canonical_type = 'message_purchase' and t.is_active
                 and t.occurred_at >= ${from}
                 and t.correlation_id in (mo.media_offer_ref, mo.bundle_ref)
               join page_dm_threads th on th.platform_account_id = mo.page_id and th.fan_id = t.fan_id
               where mo.page_id = u.page_id and mo.message_ref = u.platform_message_id) else 0 end as buyers
           from (
             select a.page_id, a.platform, a.platform_message_id
             from client_send_attributions a
             where a.page_id = any(${pages}) and a.priced
               and a.observed_at >= ${from} - interval '1 hour' and a.observed_at < ${to} + interval '1 hour'
               and not exists (
                 select 1 from message_archive m
                 where m.account_id = a.page_id and m.platform = a.platform and m.message_ref = a.platform_message_id)
             offset 0
           ) u
           offset 0
         ) b
        where b.unlocked or b.ordered or b.purchases <> '0:0'),
      (select count(*) from transactions t
        where t.platform_account_id = any(${pages}) and t.is_active and t.occurred_at >= ${from} and t.occurred_at < ${to}),
      (select count(*) from ai_generation_content g
        where g.user_id = ${input.userId} and g.page_id = any(${pages})
          and g.created_at >= ${from} - make_interval(mins => ${input.aiLookbackMinutes}) and g.created_at < ${to})
    ) as mark`);
  return result.rows[0]?.mark ?? "none";
}

/** Each login's person (`person_logins`), a disabled or deleted login too: a person's old shifts stay theirs. */
export async function listPersonLoginsOf(db: Database, userIds?: readonly number[]): Promise<Array<{ userId: number; personId: number }>> {
  const result = await db.execute<{ user_id: Num; person_id: Num }>(userIds === undefined
    ? sql`select user_id, person_id from person_logins`
    : sql`select user_id, person_id from person_logins where user_id = any(${sql.param(userIds.map(String))}::bigint[])`);
  return result.rows.map((row) => ({ userId: Number(row.user_id), personId: Number(row.person_id) }));
}
