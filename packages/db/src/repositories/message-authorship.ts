import { isAutomatedText } from "@agency_hub_core/shared";
import { sql, type SQL } from "drizzle-orm";

import type { Database } from "../client.ts";

// How many of a page's outgoing messages have an author (Chat Memory week 1,
// docs/plans/2026-10-24-chat-memory/plan.md §1, «Доля без автора»).
//
// A PERSONAL outgoing message: sent by the page (`message_archive.is_sent_by_me`),
// not a Fansly mass message (`message_type = 2`), and not part of a burst — the
// same text with the same price and the same number of files sent to
// `burstMinFans` or more chats of the page within one clock hour (how
// OnlyMonster's mass messages look: OnlyFans' webhook carries no mark of one).
// Its author is the client_send_attributions row under the archive's own key
// (platform, page, platform message id). «In a shift»: some chatter had the
// extension open on the page in the message's minute (chatter_activity_minutes).
// An automated message (a welcome after a follow: no author, its text opens like one of the pages' automated texts)
// is nobody's personal message, and is left out: over a long window the caller names those texts (`automatedTexts`, told by
// apps/runtime automated-texts.ts `isAutomatedText` among `listAutomatedTextCandidates`), over the hours before a sale the
// few messages without an author are each asked by itself (`listDirectSends`).

/**
 * How much of a message's text the automated-text rule reads: far more than its 40-character opening, and exactly what
 * «Разбор смены» reads of a page message (shift-review.ts `listShiftReviewMessages`), so both decide the same text.
 */
export const AUTOMATED_TEXT_PREFIX_CHARS = 2000;

function aliasOf(alias: string): string {
  if (!/^[a-z_][a-z0-9_]*$/.test(alias)) throw new Error(`Invalid SQL alias: ${alias}`);
  return alias;
}

/**
 * A message's text as the automated-text rule reads it, `alias` the archive's row: its first AUTOMATED_TEXT_PREFIX_CHARS
 * characters as they are. No regular expression of the database's locale cuts it: the rule's words are told by
 * `isAutomatedText` alone, on this very text.
 */
export function automatedTextPrefixSql(alias: string): SQL {
  return sql.raw(`left(${aliasOf(alias)}.text_plain, ${AUTOMATED_TEXT_PREFIX_CHARS})`);
}

/** `alias`'s text is one of `texts` (as `automatedTextPrefixSql` reads them): automated, if the message has no reported author. */
function automatedTextSql(alias: string, texts: readonly string[] | undefined): SQL {
  if (texts === undefined || texts.length === 0) return sql`false`;
  return sql`${automatedTextPrefixSql(alias)} = any(${sql.param([...texts])}::text[])`;
}

/** `alias`'s message is one of `texts` (as `automatedTextPrefixSql` reads them) and has no reported author. */
export function automatedMessageSql(alias: string, texts: readonly string[] | undefined): SQL {
  const table = aliasOf(alias);
  if (texts === undefined || texts.length === 0) return sql`false`;
  return sql`(${automatedTextSql(table, texts)} and not exists (
    select 1 from client_send_attributions auto_a
    where auto_a.platform = ${sql.raw(`${table}.platform`)} and auto_a.page_id = ${sql.raw(`${table}.account_id`)}
      and auto_a.platform_message_id = ${sql.raw(`${table}.message_ref`)}))`;
}

/** Every page's id, deleted and inactive ones included. */
export async function listAllPageIds(db: Database): Promise<number[]> {
  const result = await db.execute<{ id: string | number }>(sql`select id from pages order by id`);
  return result.rows.map((row) => Number(row.id));
}

/** "all": every page not deleted; else the pages named. */
async function pageIdsOf(db: Database, pages: "all" | readonly number[]): Promise<string[]> {
  return pages === "all"
    ? (await db.execute<{ id: string | number }>(sql`select p.id from pages p where p.deleted_at is null`)).rows.map((row) => String(row.id))
    : pages.map(String);
}

/** A LIKE pattern's own characters taken literally (the default escape, a backslash). */
function likeLiteral(text: string): string {
  return text.replace(/[\\%_]/g, (char) => `\\${char}`);
}

/**
 * The texts (as `automatedTextPrefixSql` reads them) of the pages' outgoing personal messages (a Fansly mass message
 * is no welcome) in [from, to) with no reported author that may be automated: lower-cased and cut to words, they open
 * like one of `openings` (apps/runtime automated-texts.ts `autoOpenings`). A narrowing only, so the list stays short:
 * the caller decides each by `isAutomatedText`, the one rule. Distinct. "all" is every live page, a deleted one too, as
 * `listReplyDelayCounts` reads them.
 *
 * The narrowing passes every text the rule takes, whatever the database's locale (`COLLATE "C"` too). An opening of
 * ASCII words: its longest word is in the text as it is (lower-cased) whatever the punctuation between its words, so a
 * plain substring test passes the few that may open so before the dearer test of the words; the words are cut by ASCII
 * alone (`[^a-z0-9_']`), which splits a word with any other letter in it where the rule keeps it whole: never fewer
 * texts. An opening with any other letter (Cyrillic): every text with a character beyond ASCII goes to the rule.
 */
export async function listAutomatedTextCandidates(
  db: Database,
  input: { from: Date; to: Date; pages: "all" | readonly number[] } & AutomatedOpenings,
): Promise<string[]> {
  if (input.openings.length === 0 || (input.pages !== "all" && input.pages.length === 0)) return [];
  const pageIds = input.pages === "all" ? (await listAllPageIds(db)).map(String) : input.pages.map(String);
  if (pageIds.length === 0) return [];
  const result = await db.execute<{ text: string }>(sql`
    select distinct c.text from (${authorlessTextsSql(sql`m.account_id = any(${sql.param(pageIds)}::bigint[])
      and m.occurred_at >= ${input.from.toISOString()}::timestamptz and m.occurred_at < ${input.to.toISOString()}::timestamptz`)}) c
    where ${mayOpenSql(input)}`);
  return result.rows.map((row) => row.text);
}

/** A page in a stretch of time, [from, to). */
export interface PageStretch {
  pageId: number;
  from: Date;
  to: Date;
}

const stretchesSql = (stretches: readonly PageStretch[]) => sql`unnest(${sql.param(stretches.map((one) => String(one.pageId)))}::bigint[],
  ${sql.param(stretches.map((one) => one.from.toISOString()))}::timestamptz[], ${sql.param(stretches.map((one) => one.to.toISOString()))}::timestamptz[])
  with ordinality as s(page_id, since, until, n)`;

/** `listAutomatedTextCandidates` of each stretch by itself, in the order they are given. */
export async function listAutomatedTextCandidatesOf(db: Database, input: { stretches: readonly PageStretch[] } & AutomatedOpenings): Promise<string[][]> {
  const found = input.stretches.map((): string[] => []);
  if (input.openings.length === 0 || found.length === 0) return found;
  const result = await db.execute<{ n: string | number; text: string }>(sql`
    select distinct s.n, c.text from ${stretchesSql(input.stretches)}
      cross join lateral (${authorlessTextsSql(sql`m.account_id = s.page_id and m.occurred_at >= s.since and m.occurred_at < s.until`)}) c
    where ${mayOpenSql(input)}`);
  for (const row of result.rows) found[Number(row.n) - 1]!.push(row.text);
  return found;
}

/** How many messages the archive has of each stretch, in the order they are given: a range of the (page, moment) index each. */
export async function countArchivedMessages(db: Database, stretches: readonly PageStretch[]): Promise<number[]> {
  if (stretches.length === 0) return [];
  const result = await db.execute<{ n: string | number; messages: string | number }>(sql`
    select s.n, (select count(*) from message_archive m where m.account_id = s.page_id and m.occurred_at >= s.since and m.occurred_at < s.until) as messages
      from ${stretchesSql(stretches)} order by s.n`);
  return result.rows.map((row) => Number(row.messages));
}

interface AutomatedOpenings {
  openings: readonly string[];
  unicodeTemplates?: boolean;
}

/** The texts of the pages' personal messages with no reported author, among those `where` takes of the archive `m`. */
const authorlessTextsSql = (where: SQL) => sql`
      select ${automatedTextPrefixSql("m")} as text
      from message_archive m
      where ${where}
        and m.is_sent_by_me and m.text_plain is not null and coalesce(m.message_type, 1) <> 2
        and not exists (
          select 1 from client_send_attributions a
          where a.platform = m.platform and a.page_id = m.account_id and a.platform_message_id = m.message_ref)
      -- One prefix per row: "offset 0" keeps the planner from reckoning it in each test of \`mayOpenSql\`.
      offset 0`;

/** The narrowing itself, over `c.text`. */
function mayOpenSql(input: AutomatedOpenings): SQL {
  const asciiOpenings = input.openings.filter((opening) => /^[a-z0-9_' ]+$/.test(opening));
  const unicode = (input.unicodeTemplates ?? false) || asciiOpenings.length < input.openings.length;
  const patterns = asciiOpenings.map((opening) => `${likeLiteral(opening.trimEnd())}%`);
  const words = [...new Set(asciiOpenings.map((opening) => {
    const longest = opening.trimEnd().split(" ").reduce((best, word) => (word.length > best.length ? word : best), "");
    return `%${likeLiteral(longest)}%`;
  }))];
  const ascii = asciiOpenings.length === 0 ? sql`false` : sql`case when lower(c.text) like any(${sql.param(words)}::text[])
      then btrim(regexp_replace(lower(c.text), '[^a-z0-9_'']+', ' ', 'g')) like any(${sql.param(patterns)}::text[])
      else false end`;
  return sql`${ascii}${unicode ? sql` or c.text ~ '[^\\x00-\\x7f]'` : sql``}`;
}

interface DirectRules { burstMinFans: number; automatedTexts?: readonly string[] }

/** The whole clock hours of [since, until): a mass message is told by its hour. */
const hourOf = (since: SQL) => sql`date_trunc('hour', ${since})`;
const hourAfter = (until: SQL) => sql`date_trunc('hour', ${until} - interval '1 microsecond') + interval '1 hour'`;

/**
 * The CTEs of the pages' personal messages (`personal`): of the pages in one window, or of each stretch (no two of a page
 * within one clock hour). Read whole clock hours for burst classification even on a short sliding window. `withInShift`:
 * the column `in_shift` too, a probe of the activity minutes per message.
 *
 * The bursts and Hub's own OnlyFans sends are left out by `not coalesce(… in (…), false)`: the same answer as a
 * correlated `not exists`, a null included, and a hashed set the planner cannot turn into a loop per message. The few
 * messages of stretches find their author among the reports of the same hours, and one missing there is looked for by itself
 * (a report says the client's time), as each is for its command: the planner cannot tell how few they are ("offset 0") and
 * would read both tables whole.
 */
function directOutgoing(
  input: DirectRules, place: { pageIds: readonly string[]; from: Date; to: Date } | { stretches: readonly PageStretch[] }, withInShift: boolean,
): SQL {
  const stretches = "stretches" in place;
  const pages = stretches ? sql`` : sql`any(${sql.param([...place.pageIds])}::bigint[])`;
  const since = stretches ? sql`s.since` : sql`${place.from.toISOString()}::timestamptz`;
  const until = stretches ? sql`s.until` : sql`${place.to.toISOString()}::timestamptz`;
  const commands = sql`cmd.kind in ('send_text_message_v1','send_media_message_v1','send_message_v2')`;
  return sql`
    with outgoing as materialized (
      select m.account_id as page_id, m.platform, m.message_ref, m.fan_native_id, m.occurred_at, m.conversation_ref,
        md5(coalesce(m.text_plain, '') || '|' || coalesce(m.price_mills, 0)::text || '|'
          || jsonb_array_length(m.media_metadata)::text) as shape,
        ${stretches ? automatedTextPrefixSql("m") : automatedTextSql("m", input.automatedTexts)} as ${stretches ? sql`text` : sql`automated_text`},
        m.occurred_at >= ${since} and m.occurred_at < ${until} as asked
      from ${stretches ? sql`${stretchesSql(place.stretches)} join message_archive m on m.account_id = s.page_id` : sql`message_archive m`}
      where m.is_sent_by_me
        and m.occurred_at >= ${hourOf(since)} and m.occurred_at < ${hourAfter(until)}
        and coalesce(m.message_type, 1) <> 2
        -- A deleted Fansly stub that never got its content (no text, media or price) is not a send of anyone.
        and not (m.deleted_at is not null and m.content_pending and coalesce(m.text_plain, '') = ''
          and jsonb_array_length(m.media_metadata) = 0 and coalesce(m.price_mills, 0) = 0)
        ${stretches ? sql`` : sql`and m.account_id = ${pages}`}
        -- One of our pages writing to another (a video handed to its vault) is no work with a fan.
        and not coalesce((m.platform, m.fan_native_id) in (
          select own.platform, own.external_page_id from pages own where own.external_page_id is not null
        ), false)
    ),
    bursts as (
      select page_id, shape, date_trunc('hour', occurred_at) as hour
      from outgoing
      group by 1, 2, 3
      having count(distinct conversation_ref) >= ${input.burstMinFans}
    ),
    ${stretches ? sql`reported as materialized (
      select a.* from ${stretchesSql(place.stretches)} cross join lateral (
        select a.platform, a.page_id, a.platform_message_id from client_send_attributions a
        where a.page_id = s.page_id and a.observed_at >= ${hourOf(since)} - interval '1 hour' and a.observed_at < ${hourAfter(until)} + interval '1 hour'
        offset 0) a
    ),` : sql``}
    candidates as materialized (
      -- The attribution's primary key is (platform, page_id, platform_message_id): one row at most.
      select o.*, a.platform_message_id is not null as authored${withInShift ? sql`,
        exists (
          select 1 from chatter_activity_minutes c
          where c.page_id = o.page_id and c.minute = date_trunc('minute', o.occurred_at)
        ) as in_shift` : sql``}
      from outgoing o
      ${stretches ? sql`left join (select distinct r.platform, r.page_id, r.platform_message_id from reported r) r
        on r.platform = o.platform and r.page_id = o.page_id and r.platform_message_id = o.message_ref
      left join lateral (
        select r.platform_message_id where r.platform_message_id is not null
        union all
        select x.platform_message_id from client_send_attributions x
        where r.platform_message_id is null and x.platform = o.platform and x.page_id = o.page_id and x.platform_message_id = o.message_ref
      ) a on true` : sql`left join client_send_attributions a
        on a.platform = o.platform and a.page_id = o.page_id and a.platform_message_id = o.message_ref`}
      where o.asked
        ${stretches ? sql`` : sql`and not (o.automated_text and a.platform_message_id is null)`}
        and not coalesce((o.page_id, o.shape, date_trunc('hour', o.occurred_at)) in (select b.page_id, b.shape, b.hour from bursts b), false)
    ),
    personal as (
      select c.* from candidates c
      where (c.platform <> 'onlyfans' or ${stretches ? sql`not exists (
        select 1 from ofapi_commands cmd where cmd.page_id = c.page_id and cmd.platform_message_id = c.message_ref and ${commands} offset 0
      )` : sql`not coalesce((c.page_id, c.message_ref) in (
        select cmd.page_id, cmd.platform_message_id from ofapi_commands cmd
        where cmd.page_id = ${pages} and cmd.platform_message_id is not null and ${commands}
      ), false)`}) and (c.authored or not exists (
        select 1 from page_dm_threads th join page_subscriptions sub
          on sub.platform_account_id = th.platform_account_id and sub.fan_id = th.fan_id
        where th.platform_account_id = c.page_id and th.platform_conversation_id = c.conversation_ref
          and sub.source_created_at > c.occurred_at - interval '2 minutes'
          and sub.source_created_at <= c.occurred_at + interval '10 seconds'
      ))
    )`;
}

const HOUR_MS = 3_600_000;

/** The stretches as they are read: those of a page within one clock hour are one. Pure. */
export function apartByHour(stretches: readonly PageStretch[]): PageStretch[] {
  const out: PageStretch[] = [];
  for (const one of [...stretches].sort((a, b) => a.pageId - b.pageId || a.from.getTime() - b.from.getTime())) {
    const last = out.at(-1);
    if (last?.pageId === one.pageId && Math.floor(one.from.getTime() / HOUR_MS) <= Math.floor((last.to.getTime() - 1) / HOUR_MS)) {
      if (one.to > last.to) last.to = one.to;
    } else out.push({ ...one });
  }
  return out;
}

/**
 * The pages' personal messages of the stretches, oldest first; of two stretches within one hour, what is between them too.
 * `openings` — how the pages' automated messages open (`autoOpenings` of `listAllAutomatedTexts`): one without an author
 * that opens so is nobody's, asked of the message as it is now.
 */
export async function listDirectSends(db: Database, input: { stretches: readonly PageStretch[]; burstMinFans: number; openings: readonly string[] }) {
  if (input.stretches.length === 0) return [];
  const messages = await db.execute<{
    page_id: string; message_ref: string; fan_native_id: string | null; occurred_at: Date; authored: boolean; text: string | null;
  }>(sql`
    ${directOutgoing(input, { stretches: apartByHour(input.stretches) }, false)}
    select page_id, message_ref, fan_native_id, occurred_at, authored, case when not authored then text end as text
    from personal order by occurred_at, message_ref`);
  return messages.rows.filter((row) => row.text === null || !isAutomatedText(row.text, input.openings)).map((row) => ({
    pageId: Number(row.page_id), id: row.message_ref, fan: row.fan_native_id, at: new Date(row.occurred_at).getTime(), authored: row.authored,
  }));
}

export async function listInputMinutes(db: Database, input: { from: Date; to: Date; pages: readonly number[] }) {
  if (!input.pages.length) return [];
  const active = await db.execute<{ page_id: string; minute: Date; user_id: string; person_id: string | null; code: string | null; name: string }>(sql`
    select a.page_id, a.minute, a.user_id, p.id as person_id, p.code, coalesce(p.display_name, u.username) as name
    from chatter_activity_minutes a join users u on u.id = a.user_id
    left join person_logins l on l.user_id = u.id left join people p on p.id = l.person_id
    where a.input and a.page_id = any(${sql.param(input.pages.map(String))}::bigint[])
      and a.minute >= date_trunc('minute', ${input.from.toISOString()}::timestamptz)
      and a.minute < ${input.to.toISOString()}::timestamptz
    order by a.minute, a.user_id`);
  return active.rows.map((row) => ({
    pageId: Number(row.page_id), at: new Date(row.minute).getTime(), userId: Number(row.user_id),
    personId: row.person_id === null ? null : Number(row.person_id), code: row.code, name: row.name,
  }));
}

interface PageAuthorshipDayRow {
  pageId: number;
  pageLabel: string;
  platform: string;
  /** The business day (Moscow), YYYY-MM-DD. */
  day: string;
  personal: number;
  authored: number;
  inShift: number;
  inShiftAuthored: number;
}

/**
 * Personal outgoing messages per page and Moscow day in [from, to), with and without an author. `automatedTexts`: the
 * automated messages' texts (`listAutomatedTextCandidates` decided by `isAutomatedText`), whose messages without an
 * author are nobody's personal ones.
 */
export async function listPageAuthorshipDays(
  db: Database,
  input: { from: Date; to: Date; pages: "all" | readonly number[]; burstMinFans: number; automatedTexts?: readonly string[] },
): Promise<PageAuthorshipDayRow[]> {
  if (input.pages !== "all" && input.pages.length === 0) return [];
  // "all" is a list of page ids, never no filter: the archive's (account_id, occurred_at) index then
  // serves the window instead of a scan of the whole archive (review 2026-10-25: ~1 s on 1M rows).
  const pageIds = await pageIdsOf(db, input.pages);
  if (pageIds.length === 0) return [];
  const result = await db.execute<{
    page_id: string | number; page_label: string; platform: string; day: string; personal: string | number; authored: string | number;
    in_shift: string | number; in_shift_authored: string | number;
  }>(sql`
    ${directOutgoing(input, { pageIds, from: input.from, to: input.to }, true)}
    select x.*, p.label as page_label, p.platform
    from (
      select page_id, to_char(occurred_at at time zone 'Europe/Moscow', 'YYYY-MM-DD') as day,
        count(*) as personal,
        count(*) filter (where authored) as authored,
        count(*) filter (where in_shift) as in_shift,
        count(*) filter (where in_shift and authored) as in_shift_authored
      from personal
      group by 1, 2
    ) x
    join pages p on p.id = x.page_id
    order by x.page_id, x.day`);
  return result.rows.map((row) => ({
    pageId: Number(row.page_id),
    pageLabel: row.page_label,
    platform: row.platform,
    day: row.day,
    personal: Number(row.personal),
    authored: Number(row.authored),
    inShift: Number(row.in_shift),
    inShiftAuthored: Number(row.in_shift_authored),
  }));
}

/** Messages with an author per page, person and Moscow day in [from, to). */
export async function listPageAuthors(
  db: Database,
  input: { from: Date; to: Date; pages: "all" | readonly number[] },
): Promise<Array<{ pageId: number; day: string; userId: number; messages: number }>> {
  if (input.pages !== "all" && input.pages.length === 0) return [];
  const pageFilter = input.pages === "all"
    ? sql`true`
    : sql`a.page_id = any(${sql.param(input.pages.map(String))}::bigint[])`;
  const result = await db.execute<{ page_id: string | number; day: string; user_id: string | number; messages: string | number }>(sql`
    select a.page_id, to_char(a.observed_at at time zone 'Europe/Moscow', 'YYYY-MM-DD') as day, a.user_id, count(*) as messages
    from client_send_attributions a
    where a.observed_at >= ${input.from.toISOString()}::timestamptz and a.observed_at < ${input.to.toISOString()}::timestamptz
      and ${pageFilter}
    group by 1, 2, 3`);
  return result.rows.map((row) => ({ pageId: Number(row.page_id), day: row.day, userId: Number(row.user_id), messages: Number(row.messages) }));
}

/** One login's authored messages to one fan on one page, in one shift of theirs (`shiftId` null: outside any). */
export interface FanAuthorshipShiftRow {
  userId: number;
  username: string;
  shiftId: number | null;
  /** The shift's bounds; outside a shift, the first and the last message. */
  startedAt: Date;
  endedAt: Date;
  firstAt: Date;
  lastAt: Date;
  messages: number;
  priced: number;
}

/**
 * «Кто с ним работал» (products package M): the authored outgoing messages to a fan on a page, by login and by the
 * login's shift they fell in. One range of `client_send_attributions_fan_recent` (page_id, fan_ref) and, per message,
 * one probe of `shifts_user_start`; a fan's whole history is a few hundred rows (production 2026-11-15: at most ~1 200
 * messages to one fan on a page, 42 000 in all).
 */
export async function listFanAuthorshipShifts(
  db: Database,
  input: { pageId: number; fanRef: string },
): Promise<FanAuthorshipShiftRow[]> {
  const result = await db.execute<{
    user_id: string | number; username: string; shift_id: string | number | null; started_at: Date | string; ended_at: Date | string;
    first_at: Date | string; last_at: Date | string; messages: string | number; priced: string | number;
  }>(sql`
    with sent as (
      -- A PPV by the client's flag, or by the archive's price: the extension cannot see a Fansly price it did not set.
      select a.user_id, a.observed_at, a.priced or exists (
          select 1 from message_archive m
          where m.account_id = a.page_id and m.platform = a.platform and m.message_ref = a.platform_message_id and m.price_mills > 0
        ) as priced
      from client_send_attributions a
      where a.page_id = ${input.pageId} and a.fan_ref = ${input.fanRef}
    ),
    placed as (
      select s.user_id, s.observed_at, s.priced, x.id as shift_id, x.started_at, x.ended_at
      from sent s
      left join lateral (
        select h.id, h.started_at, h.ended_at
        from shifts h
        where h.user_id = s.user_id and h.state in ('going', 'closed')
          and h.started_at <= s.observed_at and h.ended_at >= s.observed_at
        order by h.started_at desc
        limit 1
      ) x on true
    )
    select p.user_id, u.username, p.shift_id,
      coalesce(min(p.started_at), min(p.observed_at)) as started_at,
      coalesce(max(p.ended_at), max(p.observed_at)) as ended_at,
      min(p.observed_at) as first_at, max(p.observed_at) as last_at,
      count(*) as messages, count(*) filter (where p.priced) as priced
    from placed p
    join users u on u.id = p.user_id
    group by p.user_id, u.username, p.shift_id
    order by max(p.observed_at) desc`);
  return result.rows.map((row) => ({
    userId: Number(row.user_id),
    username: row.username,
    shiftId: row.shift_id === null ? null : Number(row.shift_id),
    startedAt: new Date(row.started_at),
    endedAt: new Date(row.ended_at),
    firstAt: new Date(row.first_at),
    lastAt: new Date(row.last_at),
    messages: Number(row.messages),
    priced: Number(row.priced),
  }));
}
