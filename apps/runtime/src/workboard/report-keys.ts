import type { WbMark } from "@agency_hub_core/db";
import { moscowDayOfMs } from "@agency_hub_core/shared";
import { sql, type SQL } from "drizzle-orm";

import { HANDIN_LOOKBACK_DAYS } from "../services/shift-handin-rules.ts";
import { SALE_RULE } from "../services/sale-rule.ts";
import { DAY_INPUTS, placed, type DayWait } from "./day-inputs.ts";
import type { WbInput, WbTableInput } from "./kind.ts";
import type { WbRead } from "./read.ts";

/**
 * Which reports a mark leads to. A report is read off half a hundred tables: its own (what was handed in and said), those
 * its sales are given out by (day-inputs.ts knows them), and whatever names somebody or something in it.
 *
 * WIDER IS FINE, NARROWER IS NOT, as with the days: tests/wb-report-touch-*.integration.test.ts change every column of every table
 * and ask whether the rows learned of it. But a report costs a quarter of a second, so what comes all day long is told
 * apart: a sale leads to the reports that may show it, a name to the ones that do, and what the sales only look around at
 * (somebody's minute, the page's other messages) computes its reports once in five minutes. When such a thing does move a
 * sale, its home is written anew (`sale_homes`), and that is a mark of the sale.
 */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const LATER_MS = 5 * 60_000;

/** The first day a report has a row of: before the rule nothing of a sale is counted. */
export const REPORTS_SINCE = moscowDayOfMs(SALE_RULE.since);

/** A schedule's slot begins a day before its shift at most. */
const SLOT_DAYS = 1;
/** How long a sale stays in its people's next drafts. */
const LOOKBACK_DAYS = HANDIN_LOOKBACK_DAYS + SLOT_DAYS;
/** The facts of a sale name who wrote to its fan last in as many days before it. */
const LAST_WRITE_DAYS = 60;
/** A purchase and its message are told apart by minutes, a send is reported within half an hour. */
const NEAR_MS = 35 * 60_000;

const known = <T>(values: readonly (T | null | undefined)[]) => values.filter((value): value is T => value !== null && value !== undefined);
const ids = (values: readonly (number | string)[]) => sql`${sql.param([...new Set(values.map(String))])}::bigint[]`;
const bigints = (values: readonly (number | null)[]) => sql`${sql.param(values.map((value) => (value === null ? null : String(value))))}::bigint[]`;
const texts = (values: readonly string[]) => sql`${sql.param([...values])}::text[]`;
const times = (values: readonly Date[]) => sql`${sql.param(values.map((value) => value.toISOString()))}::timestamptz[]`;
const rowIds = (marks: readonly WbMark[]) => known(marks.map((mark) => mark.rowId));

/** The keys of the shifts `s` that `where` names, the newest first: whoever waits looks at those. */
async function shiftKeys(db: WbRead, where: SQL, before: SQL = sql``): Promise<string[]> {
  const result = await db.execute<{ key: string }>(sql`${before} select s.id::text as key from shifts s
    where s.report_date >= ${REPORTS_SINCE}::date and (${where}) order by s.started_at desc, s.id desc`);
  return result.rows.map((row) => row.key);
}

export const reportKeys = (db: WbRead): Promise<string[]> => shiftKeys(db, sql`true`);

const PERSON_OF = (userId: SQL) => sql`(select l.person_id from person_logins l where l.user_id = ${userId})`;
/** One person by any login of theirs, or one login of nobody. */
const samePerson = (left: SQL, right: SQL) => sql`(${left} = ${right} or ${PERSON_OF(left)} = ${PERSON_OF(right)})`;

/** The shift's hours and its report's day, whichever ends later. */
const ENDS = sql`greatest(s.ended_at, (s.report_date + 1)::timestamp at time zone 'Europe/Moscow')`;
/** The report looks at sales of the page: a page of its shift, one its person works or has a slot on, of the same model. */
const ofModel = (pageId: SQL) => sql`(${pageId} is null or exists (
  select 1 from pages own join pages p on p.model_id = own.model_id
   where own.id = ${pageId} and (s.pages @> jsonb_build_array(jsonb_build_object('pageLabel', p.label)) or exists (
     select 1 from person_logins l where l.user_id = s.user_id and (
       exists (select 1 from person_working_pages w where w.person_id = l.person_id and w.page_id = p.id)
       or exists (select 1 from person_schedule_slots w where w.person_id = l.person_id and w.page_id = p.id))))))`;
/** The report may show a sale made on the page in [since, until]: in its own hours, or left over from the days before. */
const shows = (pageId: SQL, since: SQL, until: SQL, days: number) =>
  sql`(s.started_at < ${until} + make_interval(days => ${days}) and ${ENDS} + make_interval(days => ${SLOT_DAYS}) > ${since} and ${ofModel(pageId)})`;

/** Somewhere a sale is or was, or many of them. `pageId` null — any page. */
interface Place { pageId: number | null; from: Date; to: Date }

async function around(db: WbRead, places: readonly Place[], days = LOOKBACK_DAYS): Promise<string[]> {
  if (places.length === 0) return [];
  return shiftKeys(db, sql`exists (
    select 1 from unnest(${bigints(places.map((one) => one.pageId))}, ${times(places.map((one) => one.from))}, ${times(places.map((one) => one.to))}) as w(page_id, since, until)
     where ${shows(sql`w.page_id`, sql`w.since`, sql`w.until`, days)})`);
}

const placeOf = (mark: WbMark): Place[] => (mark.at === null ? [] : [{ pageId: mark.pageId, from: mark.at, to: mark.at }]);
const daysAsPlaces = (days: readonly string[], pageIds: readonly (number | null)[]): Place[] => days.flatMap((day) => {
  const from = new Date(`${day}T00:00:00+03:00`);
  return pageIds.map((pageId) => ({ pageId, from, to: new Date(from.getTime() + DAY) }));
});

/**
 * The reports a sale is or may be in: the ones around it, those of whoever has a share of it or a word on it, from the
 * day of the sale on (a share given later lands in a later shift), and those that say something of it whenever they are of.
 */
async function ofSales(db: WbRead, sales: readonly (number | string | null)[]): Promise<string[]> {
  const named = known(sales);
  if (named.length === 0) return [];
  return shiftKeys(db, sql`
    exists (select 1 from sale where ${shows(sql`sale.page_id`, sql`sale.at`, sql`sale.at`, LOOKBACK_DAYS)})
    or exists (select 1 from side where ${ENDS} + make_interval(days => ${SLOT_DAYS}) > side.at and ${samePerson(sql`s.user_id`, sql`side.user_id`)})
    or s.id in (select h.shift_id from shift_handin_marks m join shift_handins h on h.id = m.handin_id where m.transaction_id in (select id from sale))
    or s.id in (select v.shift_id from sale join shift_handin_versions v on v.lines @> jsonb_build_array(jsonb_build_object('transactionId', sale.id)))`,
  sql`with sale as materialized (
      select t.id, t.platform_account_id as page_id, t.occurred_at as at from transactions t where t.id = any(${ids(named)})
    ), side as materialized (
      select sale.at, (share ->> 'userId')::bigint as user_id from sale join sale_homes h on h.transaction_id = sale.id cross join lateral jsonb_array_elements(h.shares) as share
      union select sale.at, who.user_id from sale join sale_claims c on c.transaction_id = sale.id cross join lateral (values (c.claimant_user_id), (c.side_user_id), (c.share_with_user_id)) as who(user_id)
      union select sale.at, (share ->> 'userId')::bigint from sale join sale_owner_decisions d on d.transaction_id = sale.id cross join lateral jsonb_array_elements(d.shares) as share
      union select sale.at, x.recipient_user_id from sale join sale_owner_decisions d on d.transaction_id = sale.id join sale_decision_deliveries x on x.decision_id = d.id
    )`);
}

/** Every report of the people behind these logins. */
const ofLogins = async (db: WbRead, userIds: readonly number[]): Promise<string[]> => (userIds.length === 0 ? []
  : shiftKeys(db, sql`exists (select 1 from unnest(${ids(userIds)}) as who(user_id) where ${samePerson(sql`s.user_id`, sql`who.user_id`)})`));

/**
 * A report handed in, made again or reopened: itself; the person's later ones, whose drafts leave out what it holds; the
 * ones that show its sales; and those after it on its pages, which begin with its comment while it is of today.
 */
async function ofHandins(db: WbRead, handins: readonly { id: number | null; shiftId: string | null }[], now: Date): Promise<string[]> {
  const shifts = known(handins.map((one) => one.shiftId));
  const lines = await db.execute<{ id: string | null }>(sql`
    select distinct line ->> 'transactionId' as id from shift_handins h join shift_handin_versions v on v.handin_id = h.id and v.version = h.current_version
      cross join lateral jsonb_array_elements(v.lines) as line where h.id = any(${ids(known(handins.map((one) => one.id)))})`);
  return [
    ...await shiftKeys(db, sql`s.id = any(${ids(shifts)}) or exists (select 1 from shifts h where h.id = any(${ids(shifts)}) and (
      (${samePerson(sql`s.user_id`, sql`h.user_id`)} and s.started_at >= h.started_at - interval '1 day')
      or (s.started_at > h.started_at and h.ended_at > ${new Date(now.getTime() - 2 * DAY).toISOString()}::timestamptz and ${SHARES_PAGE})))`),
    ...await ofSales(db, lines.rows.map((row) => row.id)),
  ];
}

const SHARES_PAGE = sql`exists (select 1 from jsonb_array_elements(h.pages) as page where s.pages @> jsonb_build_array(jsonb_build_object('pageLabel', page ->> 'pageLabel')))`;

const ofRows = (db: WbRead, handinIds: readonly (number | string)[]) => shiftKeys(db, sql`s.id in (select shift_id from shift_handins where id = any(${ids(handinIds)}))`);

/**
 * A shift. One that goes on only grows, minute after minute: its own report. One that opened, closed, moved, joined another
 * or was dropped: also the reports its person has around it and the one before it (what waits for a next shift is told in
 * the newest alone), those of its hours, whatever was merged somewhere, and every one of its pages when its person came to
 * a page they had not worked for a month, and may be named there since.
 */
async function ofShifts(marks: readonly WbMark[], db: WbRead): Promise<string[]> {
  const moved = new Set(placed(marks).map((mark) => mark.rowId));
  const rows = (await db.execute<{ id: string | number; state: string }>(sql`select id, state from shifts where id = any(${ids(rowIds(marks))})`)).rows;
  const growing = new Set(rows.flatMap((row) => (row.state === "going" && !moved.has(Number(row.id)) ? [Number(row.id)] : [])));
  const turned = marks.filter((mark) => mark.rowId !== null && !growing.has(mark.rowId));
  const own = shiftKeys(db, sql`s.id = any(${ids(rowIds(marks))})`);
  if (turned.length === 0) return own;
  // Where a moved or a deleted one was, its mark says.
  const were = turned.filter((mark) => mark.userId !== null && mark.at !== null);
  const list = ids(rowIds(turned));
  return [...await own, ...await shiftKeys(db, sql`
    s.state = 'merged'
    or exists (select 1 from unnest(${ids(were.map((mark) => mark.userId!))}) as who(user_id) where ${samePerson(sql`s.user_id`, sql`who.user_id`)}
      and s.started_at >= ${new Date(Math.min(...were.map((mark) => mark.at!.getTime())) - 14 * DAY).toISOString()}::timestamptz)
    or s.id in (select previous.id from unnest(${bigints(were.map((mark) => mark.userId))}, ${times(were.map((mark) => mark.at!))}) as w(user_id, at)
      cross join lateral (select o.id from shifts o where ${samePerson(sql`o.user_id`, sql`w.user_id`)} and o.started_at < w.at and o.state in ('going', 'closed') order by o.started_at desc limit 1) as previous)
    or exists (select 1 from shifts h where h.id = any(${list}) and s.started_at < h.ended_at + interval '1 day' and ${ENDS} > h.started_at - interval '1 day' and ${SHARES_PAGE})
    or exists (select 1 from shifts h where h.id = any(${list}) and ${SHARES_PAGE} and not exists (
      select 1 from shifts other where other.id <> h.id and other.state in ('going', 'closed') and ${samePerson(sql`other.user_id`, sql`h.user_id`)}
        and other.started_at between h.started_at - interval '30 days' and h.started_at and other.pages @> jsonb_build_array(jsonb_build_object('pageLabel', h.pages -> 0 ->> 'pageLabel'))))`)];
}

/** The sales of the fans of these chats or names, by the time of the message. */
async function ofChats(db: WbRead, chats: readonly { pageId: number; ref: string; from: Date; to: Date }[]): Promise<string[]> {
  if (chats.length === 0) return [];
  const sales = await db.execute<{ id: string }>(sql`
    with chat as (
      select c.*, p.platform from unnest(${sql.param(chats.map((one) => String(one.pageId)))}::bigint[], ${texts(chats.map((one) => one.ref))}, ${times(chats.map((one) => one.from))}, ${times(chats.map((one) => one.to))})
        as c(page_id, ref, since, until) join pages p on p.id = c.page_id
    ), of_fan as (
      select c.page_id, c.since, c.until, f.id as fan_id from chat c join fans f on f.platform = c.platform and f.platform_user_id = c.ref
      union select c.page_id, c.since, c.until, coalesce(th.fan_id, f.id)
        from chat c join page_dm_threads th on th.platform_account_id = c.page_id and th.platform_conversation_id = c.ref
        left join fans f on f.platform = c.platform and f.platform_user_id = th.partner_platform_user_id
    )
    select distinct t.id::text as id from of_fan o join transactions t on t.fan_id = o.fan_id and t.platform_account_id = o.page_id
     where t.occurred_at between o.since and o.until and t.occurred_at >= ${new Date(SALE_RULE.since).toISOString()}::timestamptz`);
  return ofSales(db, sales.rows.map((row) => row.id));
}

/** A message changes nothing of the sales before it: written just now, it has none after. */
const afterMessage = async (db: WbRead, marks: readonly WbMark[]) => ofChats(db, marks.flatMap((mark) => (
  mark.pageId === null || mark.ref === null || mark.at === null ? [] : [{ pageId: mark.pageId, ref: mark.ref, from: mark.at, to: new Date(mark.at.getTime() + LAST_WRITE_DAYS * DAY) }])));
const besideMessage = async (db: WbRead, marks: readonly WbMark[]) => ofChats(db, marks.flatMap((mark) => (
  mark.pageId === null || mark.ref === null || mark.at === null ? [] : [{ pageId: mark.pageId, ref: mark.ref, from: new Date(mark.at.getTime() - NEAR_MS), to: mark.at }])));

/**
 * What a page writes in a subscription's first minutes is nobody's. The mark does not say when it began: the sales up to
 * two hours after a message of that chat with no author.
 */
async function afterWelcomes(marks: readonly WbMark[], db: WbRead): Promise<string[]> {
  const said = marks.flatMap((mark) => (mark.pageId === null || mark.ref === null ? [] : [{ pageId: mark.pageId, fanId: mark.ref }]));
  if (said.length === 0) return [];
  const wrote = await db.execute<{ page_id: string; hour: Date | string }>(sql`
    select distinct m.account_id::text as page_id, date_trunc('hour', m.occurred_at) as hour
      from unnest(${bigints(said.map((one) => one.pageId))}, ${sql.param(said.map((one) => one.fanId))}::bigint[]) as s(page_id, fan_id)
      join page_dm_threads th on th.platform_account_id = s.page_id and th.fan_id = s.fan_id
      join message_archive m on m.account_id = th.platform_account_id and m.conversation_ref = th.platform_conversation_id
     where m.is_sent_by_me and m.occurred_at >= ${new Date(SALE_RULE.authorsPendingFrom - 3 * HOUR).toISOString()}::timestamptz
       and not exists (select 1 from client_send_attributions a where a.platform = m.platform and a.page_id = m.account_id and a.platform_message_id = m.message_ref)`);
  return around(db, wrote.rows.map((row) => ({ pageId: Number(row.page_id), from: new Date(row.hour), to: new Date(new Date(row.hour).getTime() + 3 * HOUR) })), SLOT_DAYS);
}

/** The rows that show a sale of these fans under a name that is no longer theirs. A subscription is marked every month, an alias once in a year. */
async function ofRenamed(db: WbRead, fanIds: readonly (number | string)[]): Promise<string[]> {
  if (fanIds.length === 0) return [];
  const result = await db.execute<{ key: string }>(sql`
    with sale as materialized (
      select t.id, (t.occurred_at at time zone 'Europe/Moscow')::date as day,
             jsonb_build_object('name', coalesce(nullif(btrim(f.display_name), ''), f.username), 'fanRef', f.platform_user_id, 'username', f.username, 'alias', nullif(btrim(pf.page_alias), '')) as fan
        from transactions t join fans f on f.id = t.fan_id left join page_fans pf on pf.platform_account_id = t.platform_account_id and pf.fan_id = t.fan_id
       where t.fan_id = any(${ids(fanIds)}) and t.occurred_at >= ${new Date(SALE_RULE.since).toISOString()}::timestamptz
    )
    select distinct r.key from sale join wb_rows r on r.kind = 'report' and not r.deleted and r.day >= sale.day - 1
      cross join lateral (values (r.doc #> '{row,facts,fans,$map}'), (r.doc #> '{row,facts,board,fans,$map}')) as shown(fans)
     where shown.fans @> jsonb_build_array(jsonb_build_array(sale.id)) and not shown.fans @> jsonb_build_array(jsonb_build_array(sale.id, sale.fan))`);
  return result.rows.map((row) => row.key);
}

/** The days of sales a mark leads to, as the day itself is told of them. */
const throughDays = (waits: readonly DayWait[]) => async (marks: readonly WbMark[], db: WbRead, now: Date): Promise<string[]> => {
  const asked = await DAY_INPUTS.find((one) => one.table === marks[0]!.src)!.daysOf(marks, db, now);
  const days = [...new Set(waits.flatMap((wait) => asked[wait] ?? []))];
  const pageIds = marks.every((mark) => mark.pageId !== null) ? [...new Set(marks.map((mark) => mark.pageId))] : [null];
  return around(db, daysAsPlaces(days, pageIds), SLOT_DAYS);
};

const of = (table: string, keysOf: WbTableInput["keysOf"]): WbTableInput => ({ table, keysOf });
/** `at once` for what the table says of a sale by itself, `later` for what the sales around only look at. */
const both = (table: string, keysOf: WbTableInput["keysOf"], later: WbTableInput["keysOf"]): WbTableInput => ({ table, keysOf, later: { ms: LATER_MS, keysOf: later } });
const nothing = () => Promise.resolve([]);
const everyone = (table: string) => of(table, (_marks, db) => reportKeys(db));
/** The row's sale, and where the mark says it is. */
const ofSale = (table: string, sale: (mark: WbMark) => number | string | null) => of(table, async (marks, db) => [
  ...await around(db, marks.flatMap(placeOf)), ...await ofSales(db, marks.map(sale)),
]);

export const reportInputs: readonly WbInput[] = [
  // The report's own: what was handed in, said, checked.
  of("shift_handins", (marks, db, now) => ofHandins(db, marks.map((mark) => ({ id: mark.rowId, shiftId: mark.ref })), now)),
  of("shift_handin_versions", (marks, db, now) => ofHandins(db, marks.map((mark) => ({ id: mark.rowId, shiftId: mark.ref })), now)),
  of("shift_handin_marks", async (marks, db) => [...await ofRows(db, rowIds(marks)), ...await ofSales(db, marks.map((mark) => mark.ref))]),
  ...["shift_handin_candidates", "shift_handin_proposals", "shift_handin_post_copies"].map((table) => of(table, (marks, db) => ofRows(db, rowIds(marks)))),
  of("off_platform_sales", (marks, db) => ofRows(db, known(marks.map((mark) => mark.ref)))),
  of("object_events", (marks, db) => ofRows(db, marks.flatMap((mark) => (mark.ref === "shift_report" && mark.ref2 !== null ? [mark.ref2] : [])))),
  both("shifts", ofShifts, throughDays(["now", "soon"])),

  // The sales, and what is said and decided of them.
  of("transactions", async (marks, db) => [
    ...await around(db, marks.flatMap(placeOf)), ...await ofSales(db, rowIds(marks)),
    // A subscription is a renewal of the one a month before it.
    ...await around(db, marks.flatMap((mark) => placeOf(mark).map(({ pageId, from }) => ({ pageId, from: new Date(from.getTime() + 27 * DAY), to: new Date(from.getTime() + 33 * DAY) })))),
  ]),
  ofSale("sale_homes", (mark) => mark.rowId),
  of("sale_claims", async (marks, db) => [
    ...await ofSales(db, rowIds(marks)), ...await ofLogins(db, known(marks.flatMap((mark) => [mark.userId, mark.ref2 === null ? null : Number(mark.ref2)]))),
    ...await shiftKeys(db, sql`exists (select 1 from sale_claims c where c.id = any(${ids(known(marks.map((mark) => mark.ref)))})
      and (s.id = c.side_shift_id or s.id = (select h.shift_id from shift_handins h where h.id = c.claimant_handin_id)))`),
  ]),
  ofSale("sale_owner_decisions", (mark) => mark.rowId),
  of("sale_decision_deliveries", async (marks, db) => {
    const sales = await db.execute<{ id: string }>(sql`select transaction_id::text as id from sale_owner_decisions where id = any(${ids(rowIds(marks))}) and transaction_id is not null`);
    return [...await ofSales(db, sales.rows.map((row) => row.id)), ...await ofLogins(db, known(marks.map((mark) => mark.userId)))];
  }),
  ofSale("sale_sightings", (mark) => mark.ref),
  ofSale("creator_post_tips", () => null),
  ofSale("payment_reversals", (mark) => mark.ref2),
  ofSale("reversal_deductions", (mark) => mark.ref),
  // Read with a reversal's other facts; nothing of an order is in a report.
  ...["custom_order_payments", "custom_orders"].map((table) => of(table, nothing)),
  ...["pot_distribution_parts", "pot_charge_absorptions"].map((table) => ofSale(table, (mark) => mark.ref)),
  ...["pots", "pots_switch", "pot_post_bindings", "pot_distributions", "page_dm_messages"].map((table) => of(table, throughDays(["now"]))),
  // Its purchase by the offer, and by the chat: one that is another offer now no longer leads to it.
  of("message_media_offers", async (marks, db, now) => [...await throughDays(["now"])(marks, db, now), ...await afterMessage(db, marks)]),

  // Who wrote, and when.
  both("message_archive", async (marks, db) => {
    const incoming = new Set((await db.execute<{ id: string | number }>(sql`select id from message_archive where id = any(${ids(rowIds(marks))}) and not is_sent_by_me`)).rows.map((row) => Number(row.id)));
    return afterMessage(db, marks.filter((mark) => mark.op !== "I" || mark.rowId === null || !incoming.has(mark.rowId)));
  }, async (marks, db, now) => [...await besideMessage(db, marks), ...await throughDays(["now", "texts"])(marks, db, now)]),
  both("client_send_attributions", (marks, db) => afterMessage(db, marks), throughDays(["now", "soon"])),
  ...["ofapi_commands", "page_automated_messages", "chatter_activity_minutes"].map((table) => both(table, nothing, throughDays(["now", "soon", "texts"]))),
  both("page_subscriptions", nothing, afterWelcomes),
  // A new fan has no sales yet; one that was changed was renamed.
  of("fans", async (marks, db) => {
    const sales = await db.execute<{ id: string }>(sql`select id::text as id from transactions
      where fan_id = any(${ids(rowIds(marks.filter((mark) => mark.op !== "I")))}) and occurred_at >= ${new Date(SALE_RULE.since).toISOString()}::timestamptz`);
    return ofSales(db, sales.rows.map((row) => row.id));
  }),
  of("page_fans", (marks, db) => ofRenamed(db, known(marks.map((mark) => mark.ref)))),
  of("page_dm_threads", throughDays(["now"])),

  // Whoever is named in a report, and what each may and is to do: rare, and in most of them.
  ...["people", "person_logins", "person_working_pages", "person_rights", "person_pay_terms", "team_roles", "pages", "models"].map(everyone),
  of("users", (marks, db) => (marks.some((mark) => mark.op !== "I") ? reportKeys(db) : Promise.resolve([]))),
  of("agent_keys", (marks, db) => (marks.some((mark) => mark.op !== "I") ? reportKeys(db) : Promise.resolve([]))),
  ...["person_schedule_slots", "person_schedule_leaves", "person_working_periods", "person_working_page_periods"].map((table) => of(table, throughDays(["now"]))),
  // When the registry came to say that somebody left.
  of("audit_events", (marks, db) => (marks.some((mark) => mark.ref === "person.created" || mark.ref === "person.updated") ? reportKeys(db) : nothing())),
];
