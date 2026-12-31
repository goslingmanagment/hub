import { sql } from "drizzle-orm";

import type { Database } from "../client.ts";
import { ppvBoughtSql } from "./shift-sql.ts";
import { WB_DAY_MARK, type WbMark } from "./workboard-rows.ts";

// The ready reviews of closed shifts (0517 `shift_reviews`): stored, found, told old. What a row holds and whether it
// still stands is apps/runtime services/shift-review-ready.ts's. Raw SQL: the table is defined by its migration alone.
// The moment is the caller's in every statement: `markShiftReviewsOld` runs on the projector's handle, which refuses a clock.

type Num = string | number;
type Stamp = Date | string;

const iso = (at: Date) => sql`${at.toISOString()}::timestamptz`;
const ids = (values: readonly number[]) => sql`${sql.param(values.map(String))}::bigint[]`;
const texts = (values: readonly string[]) => sql`${sql.param([...values])}::text[]`;
const date = (value: Stamp | null) => (value === null ? null : new Date(value));

/** What a shift's messages and minutes come in by: one that comes late, or is deleted, is another review. */
const TALK_TABLES = ["message_archive", "dm_live_messages", "client_send_attributions", "chatter_activity_minutes"] as const;

/** The mark `d` is of a message or a minute the review `r` was made of. A minute is the person's own, whatever the page. */
const TOUCHES = sql`(d.op = 'T' or (d.at between r.reads_from and r.ended_at
  and case when d.src = 'chatter_activity_minutes' then d.user_id = r.user_id else d.page_id = any(r.page_ids) end))`;

/** Whose a sale is, who a login is, when they work: any change of these may be the review's, and is in the rows in a moment. */
const WORD_TABLES = [
  "sale_owner_decisions", "sale_decision_deliveries", "sale_homes", "sale_rule_switch", "shift_handins", "shift_handin_versions",
  "person_logins", "people", "users", "pages", "person_schedule_slots", "person_schedule_leaves", "person_working_pages",
] as const;

/** `cli workboard:track off`: nobody hears of a change any more. */
const UNHEARD = sql`exists (select 1 from pg_trigger t
  where t.tgrelid = any(${texts([...TALK_TABLES, ...WORD_TABLES, "transactions", "shifts"])}::regclass[]) and t.tgname = 'wb_touch_row' and t.tgenabled = 'D')`;

/** The projector is this silent, and its rows are not of now any more. It says it is alive every five seconds. */
const SILENT_MS = 60_000;

/**
 * The marks a lane has just taken make old the reviews whose messages they are of. Called inside the lane's step, so a
 * review is told old in the transaction that takes the mark away. How many were.
 */
export async function markShiftReviewsOld(db: Database, marks: readonly Pick<WbMark, "id" | "src" | "op" | "at">[], now: Date): Promise<number> {
  const talk = marks.filter((mark) => (TALK_TABLES as readonly string[]).includes(mark.src) && (mark.op === "T" || mark.at !== null));
  if (talk.length === 0) return 0;
  // What is written now is of no closed shift: such marks, nearly all of them, find nothing by this bound.
  const first = new Date(Math.min(...talk.map((mark) => (mark.op === "T" ? 0 : mark.at!.getTime()))));
  const result = await db.execute(sql`
    update shift_reviews r set stale_at = ${iso(now)}
     where r.ended_at >= ${iso(first)}
       and exists (select 1 from wb_dirty d where d.id = any(${sql.param(talk.map((mark) => String(mark.id)))}::bigint[]) and ${TOUCHES})`);
  return result.rowCount ?? 0;
}

export interface KeptShiftReview {
  userId: number;
  startedAt: Date;
  endedAt: Date;
  made: Buffer;
  summary: Buffer;
  /** Null — no different from `summary`. */
  team: Buffer | null;
  /** Of all that is shown of it, the conversations too (`readShiftReviewChats`). */
  contentHash: Buffer;
}

/**
 * The ready review of the person's shift at `at`, but for its conversations, by whatever code it was made (`ruleHash`). `settling` — something of it is changing at this very
 * moment, and will be in the rows in the next: a mark nobody has taken yet, a day whose sales are being computed. Null —
 * there is none, or nobody would tell of a change: a projector gone silent, marks switched off.
 */
export async function findShiftReview(
  db: Database, input: { userId: number; at: Date; now: Date },
): Promise<(KeptShiftReview & { ruleHash: string }) | "settling" | null> {
  const result = await db.execute<{
    user_id: Num; started_at: Stamp; ended_at: Stamp; rule_hash: string; made: Buffer; summary: Buffer; team: Buffer | null; content_hash: Buffer; unheard: boolean; settling: boolean;
  }>(sql`
    select r.user_id, r.started_at, r.ended_at, r.rule_hash, r.made, r.summary, r.team, r.content_hash,
      s.beat_at < ${iso(new Date(input.now.getTime() - SILENT_MS))} or ${UNHEARD} as unheard,
      exists (
        select 1 from wb_dirty d where d.lane = 'work' and (
          d.src = any(${texts(WORD_TABLES)})
          or (d.src = 'shifts' and d.user_id = r.user_id)
          or (d.src = 'transactions' and d.at < r.ended_at + interval '1 day')
          or (d.src = ${WB_DAY_MARK} and d.ref2 is null and d.marked_at <= ${iso(input.now)}
            and d.ref between to_char(r.started_at - interval '9 days', 'YYYY-MM-DD') and to_char(r.ended_at + interval '2 days', 'YYYY-MM-DD'))
          or (d.src = any(${texts(TALK_TABLES)}) and ${TOUCHES}))
      ) as settling
    from shift_reviews r join wb_state s on s.lane = 'work'
    where r.user_id = ${input.userId} and r.started_at <= ${iso(input.at)} and r.ended_at >= ${iso(input.at)}
      and r.rule_hash is not null and r.stale_at is null
    order by r.started_at desc limit 1`);
  const row = result.rows[0];
  if (row === undefined || row.unheard) return null;
  if (row.settling) return "settling";
  return {
    userId: Number(row.user_id), startedAt: new Date(row.started_at), endedAt: new Date(row.ended_at),
    ruleHash: row.rule_hash, made: row.made, summary: row.summary, team: row.team, contentHash: row.content_hash,
  };
}

/** The conversations of a ready review found; null — it was made again since, and is another. */
export async function readShiftReviewChats(db: Database, review: Pick<KeptShiftReview, "userId" | "startedAt" | "contentHash">): Promise<Buffer | null> {
  const result = await db.execute<{ chats: Buffer }>(sql`
    select chats from shift_reviews where user_id = ${review.userId} and started_at = ${iso(review.startedAt)} and content_hash = ${review.contentHash}`);
  return result.rows[0]?.chats ?? null;
}

/** A closed shift as its row of kind `work` has it, and how its ready review stands. */
export interface ShiftToReview {
  userId: number;
  startedAt: Date;
  endedAt: Date;
  pages: Array<{ id: number; label: string }>;
  /** Null — none was ever begun. */
  review: {
    endedAt: Date;
    /** Null — begun, and nothing made. */
    ruleHash: string | null;
    beganAt: Date;
    computedAt: Date | null;
    recheckAt: Date | null;
    staleAt: Date | null;
  } | null;
}

/** The closed shifts that began since `from`, the newest first. */
export async function listShiftsToReview(db: Database, from: Date): Promise<ShiftToReview[]> {
  const result = await db.execute<{
    user_id: Num; started_at: Stamp; ended_at: Stamp; pages: Array<{ id: number; label: string }>;
    review_ended_at: Stamp | null; rule_hash: string | null; began_at: Stamp | null; computed_at: Stamp | null; recheck_at: Stamp | null; stale_at: Stamp | null;
  }>(sql`
    select w.user_id, w.started_at, w.ended_at, w.pages,
           r.ended_at as review_ended_at, r.rule_hash, r.began_at, r.computed_at, r.recheck_at, r.stale_at
      from (
        select user_id, (doc->>'startedAt')::timestamptz as started_at, (doc->>'endedAt')::timestamptz as ended_at, doc->'pages' as pages
          from wb_rows where kind = 'work' and not deleted and day >= ${from.toISOString().slice(0, 10)}::date
           and doc->>'kind' = 'shift' and doc->>'endedAt' is not null
      ) w left join shift_reviews r on r.user_id = w.user_id and r.started_at = w.started_at
     where w.started_at >= ${iso(from)}
     order by w.ended_at desc, w.user_id`);
  return result.rows.map((row) => ({
    userId: Number(row.user_id), startedAt: new Date(row.started_at), endedAt: new Date(row.ended_at),
    pages: row.pages.map((page) => ({ id: page.id, label: page.label })),
    review: row.review_ended_at === null ? null : {
      endedAt: new Date(row.review_ended_at), ruleHash: row.rule_hash, beganAt: new Date(row.began_at!),
      computedAt: date(row.computed_at), recheckAt: date(row.recheck_at), staleAt: date(row.stale_at),
    },
  }));
}

/**
 * Before a review is made: from here on a late message finds its row, though there is nothing in it yet. An old one stops
 * being old, and is given to nobody until the new one is there: what is told old again meanwhile is so of a change this
 * making may have missed.
 */
export async function beginShiftReview(
  db: Database, input: { userId: number; startedAt: Date; endedAt: Date; pageIds: readonly number[]; readsFrom: Date; now: Date },
): Promise<void> {
  await db.execute(sql`
    insert into shift_reviews (user_id, started_at, ended_at, page_ids, reads_from, began_at)
    values (${input.userId}, ${iso(input.startedAt)}, ${iso(input.endedAt)}, ${ids(input.pageIds)}, ${iso(input.readsFrom)}, ${iso(input.now)})
    on conflict (user_id, started_at) do update set began_at = excluded.began_at, ended_at = excluded.ended_at,
      rule_hash = case when shift_reviews.stale_at is null then shift_reviews.rule_hash end, stale_at = null,
      page_ids = array(select distinct unnest(shift_reviews.page_ids || excluded.page_ids)), reads_from = least(shift_reviews.reads_from, excluded.reads_from)`);
}

/** What was made. A row told old since it was begun stays old. `content` null — the same as is there, which is not written again. */
export async function saveShiftReview(db: Database, input: {
  userId: number; startedAt: Date; endedAt: Date; pageIds: readonly number[]; readsFrom: Date; ruleHash: string;
  made: Buffer; contentHash: Buffer; content: { summary: Buffer; team: Buffer | null; chats: Buffer } | null;
  /** Something moved under it while it was made. */
  old: boolean;
  now: Date; recheckAt: Date;
}): Promise<void> {
  const { content } = input;
  await db.execute(sql`
    update shift_reviews set ended_at = ${iso(input.endedAt)}, page_ids = ${ids(input.pageIds)}, reads_from = ${iso(input.readsFrom)},
      rule_hash = ${input.ruleHash}, made = ${input.made}, content_hash = ${input.contentHash},
      ${content === null ? sql`` : sql`summary = ${content.summary}, team = ${content.team}, chats = ${content.chats},`}
      computed_at = ${iso(input.now)}, recheck_at = ${iso(input.recheckAt)}${input.old ? sql`, stale_at = ${iso(input.now)}` : sql``}
     where user_id = ${input.userId} and started_at = ${iso(input.startedAt)}`);
}

/** The hash of what the row has now; null — nothing is made. */
export async function readShiftReviewHash(db: Database, input: { userId: number; startedAt: Date }): Promise<Buffer | null> {
  const result = await db.execute<{ content_hash: Buffer | null }>(sql`
    select content_hash from shift_reviews where user_id = ${input.userId} and started_at = ${iso(input.startedAt)}`);
  return result.rows[0]?.content_hash ?? null;
}

/** The rows of shifts there are no more (joined, moved, going on again) and of those before `from`. */
export async function dropShiftReviews(db: Database, input: { from: Date; keep: readonly { userId: number; startedAt: Date }[] }): Promise<number> {
  const result = await db.execute(sql`
    delete from shift_reviews r where r.started_at < ${iso(input.from)} or not exists (
      select 1 from unnest(${ids(input.keep.map((shift) => shift.userId))}, ${texts(input.keep.map((shift) => shift.startedAt.toISOString()))}::timestamptz[]) as k(user_id, started_at)
       where k.user_id = r.user_id and k.started_at = r.started_at)`);
  return result.rowCount ?? 0;
}

/**
 * What Workboard's rows say of the sales a review weighs, as one hash, with the newest revision among them: those on the
 * pages in `within`, any page's a share of which is one of the logins' in `credited`, and the ones named. Of a sale, what
 * the review shows and counts by: a claim or a report's line is no part of it.
 */
export async function readReviewedSalesMark(db: Database, input: {
  pageIds: readonly number[]; within: { from: Date; to: Date };
  logins: readonly number[]; credited: { from: Date; to: Date; reportDay: string };
  transactionIds: readonly number[];
}): Promise<{ mark: string; rev: number }> {
  const during = ({ from, to }: { from: Date; to: Date }) => sql`r.day between (${iso(from)} at time zone 'Europe/Moscow')::date and (${iso(to)} at time zone 'Europe/Moscow')::date
    and r.doc->>'at' >= ${from.toISOString()} and r.doc->>'at' < ${to.toISOString()}`;
  const result = await db.execute<{ mark: string; rev: Num }>(sql`
    select md5(coalesce(string_agg(r.key || md5(jsonb_build_array(r.page_id, r.doc->'pageLabel', r.doc->'kind', r.doc->'at', r.doc->'netMills',
        r.doc->'fan'->'ref', coalesce(r.doc->'fan'->>'displayName', r.doc->'fan'->>'username'), r.doc->'home')::text), ',' order by r.key), '')) as mark,
      coalesce(max(r.rev), 0) as rev
    from wb_rows r
    where r.kind = 'sale' and not r.deleted and (
      (r.page_id = any(${ids(input.pageIds)}) and ${during(input.within)})
      or (${during(input.credited)} and r.audience->'logins' @> any(${sql.param(input.logins.map(String))}::jsonb[]))
      or (r.sale_days @> ${input.credited.reportDay}::date and r.sale_holders && ${ids(input.logins)})
      or r.key = any(${texts(input.transactionIds.map(String))}))`);
  const row = result.rows[0]!;
  return { mark: row.mark, rev: Number(row.rev) };
}

/** Of the PPVs a review shows as not bought, whether any is bought by now (`ppvBoughtSql`). */
export async function isAnyPpvBought(
  db: Database, ppvs: ReadonlyArray<{ pageId: number; platform: string; ref: string; conv: string; at: string }>,
): Promise<boolean> {
  if (ppvs.length === 0) return false;
  const of = (value: (ppv: (typeof ppvs)[number]) => string) => sql.param(ppvs.map(value));
  const result = await db.execute<{ bought: boolean }>(sql`
    select exists (
      select 1 from unnest(${of((ppv) => String(ppv.pageId))}::bigint[], ${of((ppv) => ppv.platform)}::text[], ${of((ppv) => ppv.ref)}::text[],
        ${of((ppv) => ppv.conv)}::text[], ${of((ppv) => ppv.at)}::timestamptz[]) as w(page_id, platform, ref, conv, at)
       where ${ppvBoughtSql({ pageId: "w.page_id", platform: "w.platform", ref: "w.ref", conv: "w.conv", at: "w.at" })}) as bought`);
  return result.rows[0]!.bought;
}
