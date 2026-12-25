import { sql, type SQL } from "drizzle-orm";

import type { Database } from "../client.ts";

// A page's messages (message_archive) and the sends its chatters' extensions reported (client_send_attributions) over a
// stretch of time, each row as the tables hold it and only what the shift's rules read of it. What a message is by itself
// is told here, from its own row; what rows are to each other (a mailing, a chat of the shift) by shift-messages.ts.
//
// The rows are read plain: a pattern or a hash reckoned by Postgres for every message of a page costs more than the read,
// and the rules ask it of a few of them (`meaningfulText`, `wordsOfMessage`).

export const MICROS_PER_MS = 1000;
export const MICROS_PER_HOUR = 3_600_000 * MICROS_PER_MS;

/** A message of a page. Times are microseconds since the epoch, as Postgres compares them. Shared between reads: never written to. */
export interface PageMessage {
  readonly ref: string;
  readonly conv: string | null;
  readonly at: number;
  readonly sent: boolean;
  /** A Fansly mass message (`message_type` 2). */
  readonly mailing: boolean;
  readonly text: string;
  readonly priceMills: number | null;
  /** A tip's sum; null — no tip. */
  readonly tipMills: number | null;
  readonly media: number;
  /** The files of a page message that is no Fansly mass message: their platform ids, sorted; '' — none. Two sends of one file set carry one key. */
  readonly files: string;
  readonly fanNativeId: string | null;
  readonly deletedAt: number | null;
  /** Its content has not come. */
  readonly pending: boolean;
}

/** A send a chatter's extension reported. Times are microseconds since the epoch. Shared between reads: never written to. */
export interface PageSend {
  readonly ref: string;
  readonly userId: number;
  /** When it was reported (`observed_at`): the client's clock as the page confirmed the send. */
  readonly at: number;
  readonly fanRef: string;
  readonly conv: string | null;
  readonly composedWith: string | null;
  readonly edited: boolean | null;
  readonly priced: boolean;
}

/** The chats of a page with other pages of this hub (`notOwnAccountChatSql`): the accounts' own ids, and its threads with them. */
export interface OwnChats {
  platform: string;
  accounts: ReadonlySet<string>;
  threads: ReadonlySet<string>;
}

/** The microsecond of a moment, as text: exact, and cheaper to take apart than a timestamp. */
export const microsSql = (at: SQL): SQL => sql`(date_part('epoch', ${at}) * 1000000)::bigint::text`;
const micros = (value: string | null) => (value === null ? null : Number(value));
const mills = (value: string | null) => (value === null ? null : Number(value));

export interface MessageRow extends Record<string, unknown> {
  page_id: string | number; ref: string; conv: string | null; at: string; sent: boolean; mailing: boolean; text: string | null;
  price: string | null; tip: string | null; media: string | number; files: string | null; fan: string | null; deleted: string | null; pending: boolean;
}

/** The columns of a message as `messageOf` takes them, `m` the archive's row. */
export const ARCHIVED_COLUMNS = sql`m.account_id as page_id, m.message_ref as ref, m.conversation_ref as conv, ${microsSql(sql`m.occurred_at`)} as at,
  m.is_sent_by_me as sent, coalesce(m.message_type, 1) = 2 as mailing, m.text_plain as text, m.price_mills::text as price,
  case when m.is_tip then m.tip_amount_mills::text end as tip,
  case when jsonb_typeof(m.media_metadata) = 'array' then jsonb_array_length(m.media_metadata) else 0 end as media,
  case when m.is_sent_by_me and coalesce(m.message_type, 1) <> 2 and jsonb_typeof(m.media_metadata) = 'array' and m.media_metadata <> '[]'::jsonb
    then jsonb_path_query_array(m.media_metadata, '$[*].id')::text end as files,
  m.fan_native_id as fan, ${microsSql(sql`m.deleted_at`)} as deleted, m.content_pending as pending`;

/** A JSON list of ids, numbers or strings, as one key: sorted, whatever the order they were listed in. */
function filesKey(list: string | null): string {
  if (list === null) return "";
  const ids: string[] = [];
  for (const [token, quoted] of list.matchAll(/"((?:[^"\\]|\\.)*)"|[^\s,[\]]+/g)) if (token !== "null") ids.push(quoted ?? token);
  return ids.sort().join(",");
}

/** One string for all the rows of a read that say the same: a chat's id is in every message of it. */
function oneOfEach(): <Text extends string | null>(text: Text) => Text {
  const strings = new Map<string, string>();
  return (text) => {
    if (text === null) return text;
    const same = strings.get(text);
    if (same === undefined) strings.set(text, text);
    return (same ?? text) as typeof text;
  };
}

export const messageOf = (row: MessageRow, one: ReturnType<typeof oneOfEach> = (text) => text): PageMessage => ({
  ref: row.ref, conv: one(row.conv), at: Number(row.at), sent: row.sent, mailing: row.mailing, text: row.text ?? "", priceMills: mills(row.price),
  tipMills: mills(row.tip), media: Number(row.media), files: filesKey(row.files), fanNativeId: one(row.fan), deletedAt: micros(row.deleted), pending: row.pending,
});

interface SendRow extends Record<string, unknown> {
  page_id: string | number; ref: string; user_id: string | number; at: string; fan: string; conv: string | null; composed_with: string | null;
  edited: boolean | null; priced: boolean;
}

const SEND_COLUMNS = sql`a.page_id, a.platform_message_id as ref, a.user_id, ${microsSql(sql`a.observed_at`)} as at, a.fan_ref as fan,
  a.conversation_ref as conv, a.composed_with, a.edited, a.priced`;

const sendOf = (row: SendRow, one: ReturnType<typeof oneOfEach>): PageSend => ({
  ref: row.ref, userId: Number(row.user_id), at: Number(row.at), fanRef: one(row.fan), conv: one(row.conv), composedWith: one(row.composed_with), edited: row.edited,
  priced: row.priced,
});

const ids = (pageIds: readonly number[]) => sql`${sql.param(pageIds.map(String))}::bigint[]`;

/** Rows by their page, in the order they came. */
function byPage<Row extends { page_id: string | number }, One>(rows: readonly Row[], rowOf: (row: Row, one: ReturnType<typeof oneOfEach>) => One): Map<number, One[]> {
  const one = oneOfEach();
  const pages = new Map<number, One[]>();
  for (const row of rows) {
    const pageId = Number(row.page_id);
    let page = pages.get(pageId);
    if (page === undefined) pages.set(pageId, page = []);
    page.push(rowOf(row, one));
  }
  return pages;
}

/** A page over [from, to). */
export interface PageSpan { pageId: number; from: Date; to: Date }

/** The spans as `s (page_id, t_from, t_to)`, and of each the rows `rows` finds. "offset 0" keeps each read by its own index range. */
const ofSpans = (spans: readonly PageSpan[], rows: SQL) => sql`
    select r.* from unnest(${ids(spans.map((span) => span.pageId))}, ${sql.param(spans.map((span) => span.from.toISOString()))}::timestamptz[],
      ${sql.param(spans.map((span) => span.to.toISOString()))}::timestamptz[]) as s(page_id, t_from, t_to)
    cross join lateral (${rows} offset 0) r`;

/** The pages' archived messages of the spans, each page's oldest first (of one moment, by their ids). No two spans of a page meet. */
export async function listPageMessages(db: Database, spans: readonly PageSpan[]): Promise<Map<number, PageMessage[]>> {
  if (spans.length === 0) return new Map();
  const result = await db.execute<MessageRow>(ofSpans(spans, sql`
      select ${ARCHIVED_COLUMNS} from message_archive m where m.account_id = s.page_id and m.occurred_at >= s.t_from and m.occurred_at < s.t_to`));
  const pages = byPage(result.rows, messageOf);
  for (const messages of pages.values()) messages.sort(byMoment);
  return pages;
}

/** The sends reported on the pages in the spans. */
export async function listPageSends(db: Database, spans: readonly PageSpan[]): Promise<Map<number, PageSend[]>> {
  if (spans.length === 0) return new Map();
  const result = await db.execute<SendRow>(ofSpans(spans, sql`
      select ${SEND_COLUMNS} from client_send_attributions a where a.page_id = s.page_id and a.observed_at >= s.t_from and a.observed_at < s.t_to`));
  return byPage(result.rows, sendOf);
}

/** The reports of these messages, whenever they came: a report may be hours away from its message. */
export async function listSendsOfMessages(
  db: Database, messages: ReadonlyArray<{ pageId: number; platform: string; ref: string }>,
): Promise<Map<number, PageSend[]>> {
  if (messages.length === 0) return new Map();
  // Each by its primary key; "offset 0" keeps the planner from a hash join over a scan of the whole table.
  const result = await db.execute<SendRow>(sql`
    select a.* from unnest(${ids(messages.map((one) => one.pageId))}, ${sql.param(messages.map((one) => one.platform))}::text[],
      ${sql.param(messages.map((one) => one.ref))}::text[]) as s(page_id, platform, ref)
    cross join lateral (
      select ${SEND_COLUMNS} from client_send_attributions a
      where a.platform = s.platform and a.page_id = s.page_id and a.platform_message_id = s.ref
      offset 0) a`);
  return byPage(result.rows, sendOf);
}

/** The pages' chats that are no fan's, by page; a page there is not is left out. */
export async function listOwnChats(db: Database, pageIds: readonly number[]): Promise<Map<number, OwnChats>> {
  if (pageIds.length === 0) return new Map();
  const result = await db.execute<{ page_id: string | number; platform: string; accounts: string[] | null; threads: string[] | null }>(sql`
    select p.id as page_id, p.platform,
      (select json_agg(own.external_page_id) from pages own where own.platform = p.platform and own.external_page_id is not null) as accounts,
      (select json_agg(t.platform_conversation_id) from pages own
        join page_dm_threads t on t.partner_platform_user_id = own.external_page_id and t.platform_account_id = p.id
        where own.platform = p.platform and t.platform_conversation_id is not null) as threads
    from pages p where p.id = any(${ids(pageIds)})`);
  return new Map(result.rows.map((row) => [Number(row.page_id), { platform: row.platform, accounts: new Set(row.accounts ?? []), threads: new Set(row.threads ?? []) }]));
}

/** By time; of one moment, by id — platform ids are digits, so the order of their characters is the one Postgres gives. */
export const byMoment = (a: { at: number; ref: string }, b: { at: number; ref: string }) => a.at - b.at || compareRefs(a.ref, b.ref);
export const compareRefs = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

// ── Text ──
//
// The classes are the ones Postgres tells in our locale: a character of none of them ([:space:], [:punct:], [:cntrl:]) is
// a letter, a digit, or one Unicode has not named.

const LETTERS = /[^\p{Alphabetic}\p{Nd}]+/u;
const SAYS = /[\p{Alphabetic}\p{Nd}\p{Cn}\p{Co}]/gu;

/** At least three characters that are no space, punctuation or control. */
export function meaningfulText(text: string): boolean {
  SAYS.lastIndex = 0;
  return SAYS.test(text) && SAYS.test(text) && SAYS.test(text);
}

/** The words of a text, each once (letters and digits, two or more), in small letters. */
export function wordsOfText(text: string): Set<string> {
  const words = new Set<string>();
  // Postgres makes a letter small by itself: JavaScript puts a dot above the `i` of `İ`, and ends a word with another sigma.
  for (const word of text.replaceAll("İ", "i").replaceAll("Σ", "σ").toLowerCase().split(LETTERS)) if (word.length > 2 || [...word].length >= 2) words.add(word);
  return words;
}
