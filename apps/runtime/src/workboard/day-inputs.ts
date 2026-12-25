import type { WbMark } from "@agency_hub_core/db";
import { moscowDayOfMs } from "@agency_hub_core/shared";
import { sql, type SQL } from "drizzle-orm";

import { SALE_LAST_WRITER_HOURS } from "../services/chatter-shifts.ts";
import { SALE_RULE } from "../services/sale-rule.ts";
import type { WbRead } from "./read.ts";

/**
 * Which days of sales a mark leads to: every table `refreshSaleHomesForDay` reads (sale-homes.ts), and what of its rows
 * says whose sales they speak of. A table it reads and this list lacks would leave a day wrong until the hourly pass, so
 * the list is held to the real reads by tests/wb-days.integration.test.ts.
 *
 * WIDER IS FINE, NARROWER IS NOT. A day asked for in vain costs half a second. The numbers come from the data (whose the
 * chat is, when the sale was), never from the moment of the edit. Whatever a person or a schedule changes is read back to
 * the first day it can touch; days before the rule and after today are dropped (`saleDays`).
 *
 * HOW SOON. A mark that names a sale is computed at once. What a sale only looks around at (a shift that grows by a
 * minute, the page's other messages) comes all day long and may gather (`DayWait`).
 */

/**
 * `now` — at once. `soon` — once a minute however many ask. `texts` — a minute later, by when the texts of the page's
 * automated messages are read anew (`SENT_TEXTS_TODAY_MS`): before it a welcome sent just now still passes for a message
 * nobody signed.
 */
export type DayWait = "now" | "soon" | "texts";
export type DaysAsked = Partial<Record<DayWait, readonly string[]>>;

export interface DayInput {
  table: string;
  /** Marks of this table (`T`, the emptied table, asks for every day without it). Days as YYYY-MM-DD, Moscow; any order. */
  daysOf(marks: readonly WbMark[], db: WbRead, now: Date): DaysAsked | Promise<DaysAsked>;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const FIRST_DAY = moscowDayOfMs(SALE_RULE.since);
const RULE_FROM = new Date(SALE_RULE.since);
/** Before it nobody looks who wrote on the page around a sale (`saleGaps`). */
const AUTHORS_FROM = new Date(SALE_RULE.authorsPendingFrom);
/** A purchase, its unlock and its receipt are told apart by minutes: a neighbour past midnight competes too. */
const NEAR = 10 * MINUTE;
/** A send is reported within half an hour of its message (`sendsBeforeSales`). */
const REPORT_SLACK = 35 * MINUTE;
const LAST_WRITER = SALE_LAST_WRITER_HOURS * HOUR;
/** The page's messages of the two hours before a sale, a mass one told by its whole clock hour (`saleGaps`). */
const PAGE_AROUND = 3 * HOUR;
/** A PPV waits a week for its sender. */
const WAITING = SALE_RULE.ppvWaitMs + DAY;

/** The days of [from, to] a sale can be computed of: since the rule, up to today. Null — no bound. */
export function saleDays(from: string | null, to: string | null, now: Date): string[] {
  const last = moscowDayOfMs(now.getTime());
  const end = to === null || to > last ? last : to;
  const days: string[] = [];
  let day = from === null || from < FIRST_DAY ? FIRST_DAY : from;
  while (day <= end) {
    days.push(day);
    day = new Date(Date.parse(`${day}T00:00:00Z`) + DAY).toISOString().slice(0, 10);
  }
  return days;
}

const dayOf = (at: Date | number) => moscowDayOfMs(Number(at));
const plusDays = (day: string, by: number) => new Date(Date.parse(`${day}T00:00:00Z`) + by * DAY).toISOString().slice(0, 10);
const near = (at: Date | null) => (at === null ? [] : [dayOf(at.getTime() - NEAR), dayOf(at.getTime() + NEAR)]);
const known = <T>(values: readonly (T | null)[]) => values.filter((value): value is T => value !== null);
const rowIds = (marks: readonly WbMark[]) => known(marks.map((mark) => mark.rowId));

const ids = (values: readonly (number | string)[]) => sql`${sql.param(values.map(String))}::bigint[]`;
const texts = (values: readonly string[]) => sql`${sql.param([...values])}::text[]`;
const times = (values: readonly Date[]) => sql`${sql.param(values.map((value) => value.toISOString()))}::timestamptz[]`;
const time = (value: Date | number) => sql`${new Date(value).toISOString()}::timestamptz`;
const moscowDay = (at: SQL) => sql`to_char((${at}) at time zone 'Europe/Moscow', 'YYYY-MM-DD')`;

async function daysIn(db: WbRead, query: SQL): Promise<string[]> {
  return known((await db.execute<{ day: string | null }>(query)).rows.map((row) => row.day));
}

/**
 * The marks that say a row is new, gone or moved. An update that kept the mark's columns leaves one mark, one that moved
 * the row two (`wb_track`): the old place and the new.
 */
export function placed(marks: readonly WbMark[]): WbMark[] {
  const placeOf = (mark: WbMark) => JSON.stringify([mark.pageId, mark.userId, mark.ref, mark.ref2, mark.at]);
  const places = new Map<number | null, Set<string>>();
  for (const mark of marks) places.set(mark.rowId, (places.get(mark.rowId) ?? new Set()).add(placeOf(mark)));
  return marks.filter((mark) => mark.op !== "U" || places.get(mark.rowId)!.size > 1);
}

/** The days of these sales, where they are and where their homes still are. */
async function salesById(db: WbRead, sales: readonly (number | string | null)[]): Promise<string[]> {
  const named = [...new Set(known(sales).map(String))];
  return named.length === 0 ? [] : daysIn(db, sql`
    select ${moscowDay(sql`t.occurred_at`)} as day from transactions t where t.id = any(${ids(named)})
    union select ${moscowDay(sql`h.occurred_at`)} from sale_homes h where h.transaction_id = any(${ids(named)})`);
}

/** The days of the fans' sales on the pages in a stretch of time. `ref` — the fan or the chat with them, as the row has it. */
async function salesOfChats(db: WbRead, chats: readonly { pageId: number; ref: string; from: Date; to: Date }[]): Promise<string[]> {
  const live = chats.filter((chat) => chat.to >= RULE_FROM);
  if (live.length === 0) return [];
  return daysIn(db, sql`
    with chat as (
      select c.*, p.platform from unnest(${ids(live.map((one) => one.pageId))}, ${texts(live.map((one) => one.ref))}, ${times(live.map((one) => one.from))}, ${times(live.map((one) => one.to))})
        as c(page_id, ref, since, until) join pages p on p.id = c.page_id
    ), of_fan as (
      select c.page_id, c.since, c.until, f.id as fan_id from chat c join fans f on f.platform = c.platform and f.platform_user_id = c.ref
      union
      select c.page_id, c.since, c.until, coalesce(th.fan_id, f.id)
        from chat c join page_dm_threads th on th.platform_account_id = c.page_id and th.platform_conversation_id = c.ref
        left join fans f on f.platform = c.platform and f.platform_user_id = th.partner_platform_user_id
    )
    select distinct ${moscowDay(sql`t.occurred_at`)} as day
      from of_fan o join transactions t on t.fan_id = o.fan_id and t.platform_account_id = o.page_id
     where t.occurred_at between o.since and o.until and t.occurred_at >= ${time(RULE_FROM)}`);
}

/** The days of the fans' sales on a page since the rule. */
async function salesOfFans(db: WbRead, fans: readonly { fanId: number; pageId: number | null }[]): Promise<string[]> {
  if (fans.length === 0) return [];
  return daysIn(db, sql`
    select distinct ${moscowDay(sql`t.occurred_at`)} as day
      from unnest(${ids(fans.map((one) => one.fanId))}, ${sql.param(fans.map((one) => (one.pageId === null ? null : String(one.pageId))))}::bigint[]) as f(fan_id, page_id)
      join transactions t on t.fan_id = f.fan_id and t.platform_account_id = coalesce(f.page_id, t.platform_account_id)
     where t.occurred_at >= ${time(RULE_FROM)}`);
}

/** The days of the sales that look back at a message sent on the page at such a moment, whoever it was to. */
async function salesAround(db: WbRead, messages: readonly { pageId: number; at: Date }[]): Promise<string[]> {
  const hours = new Map<string, { pageId: number; hour: number }>();
  for (const { pageId, at } of messages) {
    const hour = Math.floor(at.getTime() / HOUR) * HOUR;
    if (hour + PAGE_AROUND >= AUTHORS_FROM.getTime()) hours.set(`${pageId}:${hour}`, { pageId, hour });
  }
  const windows = [...hours.values()];
  if (windows.length === 0) return [];
  return daysIn(db, sql`
    select distinct ${moscowDay(sql`t.occurred_at`)} as day
      from unnest(${ids(windows.map((one) => one.pageId))}, ${times(windows.map((one) => new Date(one.hour)))}, ${times(windows.map((one) => new Date(one.hour + PAGE_AROUND)))})
        as w(page_id, since, until)
      join transactions t on t.platform_account_id = w.page_id and t.occurred_at >= w.since and t.occurred_at < w.until
     where t.occurred_at >= ${time(AUTHORS_FROM)}`);
}

interface MessageRef { pageId: number; ref: string }

const refsOf = (messages: readonly MessageRef[]) => sql`unnest(${ids(messages.map((one) => one.pageId))}, ${texts(messages.map((one) => one.ref))}) as m(page_id, ref)`;

/** The days a message was unlocked on (OnlyFans: the purchase is found by that moment and the message's price). */
async function unlocksOf(db: WbRead, messages: readonly MessageRef[]): Promise<string[]> {
  if (messages.length === 0) return [];
  return daysIn(db, sql`
    select distinct ${moscowDay(sql`d.purchased_at + b.by`)} as day
      from ${refsOf(messages)} join page_dm_messages d on d.platform_account_id = m.page_id and d.platform_message_id = m.ref
      cross join (values (make_interval(mins => ${-NEAR / MINUTE})), (make_interval(mins => ${NEAR / MINUTE}))) as b(by)
     where d.purchased_at >= ${time(RULE_FROM)}`);
}

/** The days a PPV of these messages was bought on. */
async function purchasesOf(db: WbRead, messages: readonly MessageRef[]): Promise<string[]> {
  if (messages.length === 0) return [];
  const bought = await daysIn(db, sql`
    with offered as (
      select distinct o.page_id, c.ref
        from ${refsOf(messages)} join message_media_offers o on o.page_id = m.page_id and o.message_ref = m.ref
        cross join lateral (values (o.media_offer_ref), (o.bundle_ref)) as c(ref)
       where c.ref is not null
    )
    select distinct ${moscowDay(sql`t.occurred_at`)} as day
      from offered o join transactions t on t.platform_account_id = o.page_id and t.correlation_id = o.ref
     where t.canonical_type = 'message_purchase' and t.occurred_at >= ${time(RULE_FROM)}`);
  return [...bought, ...await unlocksOf(db, messages)];
}

const messageRefs = (marks: readonly WbMark[], ref: (mark: WbMark) => string | null): MessageRef[] =>
  marks.flatMap((mark) => {
    const named = ref(mark);
    return mark.pageId === null || named === null ? [] : [{ pageId: mark.pageId, ref: named }];
  });
const pageMoments = (marks: readonly WbMark[]) =>
  marks.flatMap((mark) => (mark.pageId === null || mark.at === null ? [] : [{ pageId: mark.pageId, at: mark.at }]));

/**
 * What somebody's minute or message moves: the day of it and the days beside it that the same work reaches into, and the
 * days whose PPV waits for this person's next shift on a page of its model.
 */
async function daysOfWork(db: WbRead, marks: readonly WbMark[], now: Date): Promise<string[]> {
  const acts = marks.flatMap((mark) => (mark.userId === null || mark.at === null ? [] : [{ userId: mark.userId, pageId: mark.pageId, day: dayOf(mark.at) }]));
  if (acts.length === 0) return [];
  const days = [...new Map(acts.map((act) => [`${act.userId}:${act.day}`, act])).values()];
  const workedIn = (from: string, to: string) => sql`exists (select 1 from pages p join chatter_activity_minutes m on m.user_id = a.user_id and m.page_id = p.id
    and m.minute >= a.midnight + interval ${sql.raw(`'${from}'`)} and m.minute < a.midnight + interval ${sql.raw(`'${to}'`)})`;
  const beside = await db.execute<{ day: string; before: boolean; after: boolean }>(sql`
    select a.day, ${workedIn("-12 hours", "0 hours")} as before, ${workedIn("24 hours", "36 hours")} as after
      from unnest(${ids(days.map((one) => one.userId))}, ${texts(days.map((one) => one.day))}, ${times(days.map((one) => new Date(`${one.day}T00:00:00+03:00`)))}) as a(user_id, day, midnight)`);
  const at = [...new Map(acts.flatMap((act) => (act.pageId === null ? [] : [[`${act.userId}:${act.pageId}`, { userId: act.userId, pageId: act.pageId }] as const]))).values()];
  const waiting = at.length === 0 ? [] : await daysIn(db, sql`
    select distinct ${moscowDay(sql`h.occurred_at`)} as day
      from sale_homes h join transactions t on t.id = h.transaction_id join fans f on f.id = t.fan_id join pages hp on hp.id = h.page_id
     where h.home = 'waiting' and h.occurred_at >= ${time(now.getTime() - WAITING)}
       and exists (
         select 1 from unnest(${ids(at.map((one) => one.userId))}, ${ids(at.map((one) => one.pageId))}) as w(user_id, page_id)
           join pages wp on wp.id = w.page_id and wp.model_id = hp.model_id
           join client_send_attributions a on a.page_id = h.page_id and a.fan_ref = f.platform_user_id
          where a.user_id = w.user_id or exists (
            select 1 from person_logins one join person_logins other on other.person_id = one.person_id
             where one.user_id = w.user_id and other.user_id = a.user_id))`);
  return [
    ...days.map((one) => one.day), ...waiting,
    ...beside.rows.flatMap((row) => [...(row.before ? [plusDays(row.day, -1)] : []), ...(row.after ? [plusDays(row.day, 1)] : [])]),
  ];
}

/**
 * What whoever a login or a person is can move: every day since they first worked or wrote, the days with a share of
 * theirs, and the sales of nobody (whom Hub suggests is read from the people of the page). Somebody new moves only those.
 */
async function daysOfPeople(db: WbRead, people: { persons: readonly number[]; users: readonly number[] }, now: Date): Promise<string[]> {
  if (people.persons.length + people.users.length === 0) return [];
  const logins = known((await db.execute<{ id: string | number | null }>(sql`
    select l.user_id as id from person_logins l where l.person_id = any(${ids(people.persons)}) union select unnest(${ids(people.users)})`)).rows.map((row) => row.id));
  const own = sql`any(${ids(logins)})`;
  const first = await daysIn(db, sql`
    select ${moscowDay(sql`least((select min(a.minute) from chatter_activity_minutes a where a.user_id = ${own}),
      (select min(s.observed_at) from client_send_attributions s where s.user_id = ${own}), (select min(s.started_at) from shifts s where s.user_id = ${own}))`)} as day`);
  const homes = await daysIn(db, sql`
    select distinct ${moscowDay(sql`h.occurred_at`)} as day from sale_homes h
     where h.occurred_at >= ${time(RULE_FROM)}
       and (h.home = 'nobody' or exists (select 1 from jsonb_array_elements(h.shares) as s where (s ->> 'userId')::bigint = ${own}))`);
  return [...first.flatMap((day) => saleDays(day, null, now)), ...homes];
}

/** The days a schedule's or a register's lines stand on, an open end at today. A night line runs into the next day. */
const daysOfLines = (marks: readonly WbMark[], now: Date, beside = 0) =>
  marks.flatMap((mark) => saleDays(mark.ref === null ? null : plusDays(mark.ref, -beside), mark.ref2 === null ? null : plusDays(mark.ref2, beside), now));

/** A report's own day, its shift's days, and the days of every sale its versions name or its shift holds. */
async function daysOfHandins(db: WbRead, handins: readonly { id: number | null; shiftId: string | null; day: string | null }[]): Promise<string[]> {
  const shifts = ids(known(handins.map((one) => one.shiftId)));
  return [
    ...known(handins.map((one) => one.day)),
    ...await daysIn(db, sql`
      select ${moscowDay(sql`t.occurred_at`)} as day
        from shift_handin_versions v cross join lateral jsonb_array_elements(v.lines) as l(line)
        join transactions t on t.id = (l.line ->> 'transactionId')::bigint
       where v.handin_id = any(${ids(known(handins.map((one) => one.id)))})
      union select ${moscowDay(sql`e.at`)} from shifts s cross join lateral (values (s.started_at), (s.ended_at)) as e(at) where s.id = any(${shifts})
      union ${homesOfShifts(shifts)}`),
  ];
}

const homesOfShifts = (shifts: SQL) => sql`select ${moscowDay(sql`h.occurred_at`)} as day from sale_homes h
  where h.occurred_at >= ${time(RULE_FROM)} and exists (select 1 from jsonb_array_elements(h.shares) as s where (s ->> 'shiftId')::bigint = any(${shifts}))`;

/**
 * A shift going on that only grew moves the days it runs over, and may be the one a PPV of its models waits for. One that
 * opened, closed, moved, joined another or was dropped moves every sale it holds and every share delivered to it too.
 */
async function daysOfShifts(marks: readonly WbMark[], db: WbRead, now: Date): Promise<DaysAsked> {
  const turned = new Set(placed(marks).map((mark) => mark.rowId));
  const rows = (await db.execute<{ id: string | number; state: string; from: string; to: string }>(sql`
    select s.id, s.state, ${moscowDay(sql`s.started_at`)} as from, ${moscowDay(sql`s.ended_at`)} as to from shifts s where s.id = any(${ids(rowIds(marks))})`)).rows
    .map((row) => ({ ...row, id: Number(row.id) }));
  const grew = rows.filter((row) => row.state === "going" && !turned.has(row.id));
  const other = rows.filter((row) => !grew.includes(row));
  const waiting = await daysIn(db, sql`
    select distinct ${moscowDay(sql`h.occurred_at`)} as day from sale_homes h join pages p on p.id = h.page_id
     where h.home = 'waiting' and h.occurred_at >= ${time(now.getTime() - WAITING)} and p.model_id in (
       select m.model_id from shifts s cross join lateral jsonb_array_elements(s.pages) as g(page) join pages m on m.label = g.page ->> 'pageLabel'
        where s.id = any(${ids(rows.map((row) => row.id))}))`);
  const held = other.length === 0 ? [] : await daysIn(db, sql`
    ${homesOfShifts(ids(other.map((row) => row.id)))}
    union select ${moscowDay(sql`t.occurred_at`)} from sale_decision_deliveries x join sale_owner_decisions d on d.id = x.decision_id join transactions t on t.id = d.transaction_id
     where x.shift_id = any(${ids(other.map((row) => row.id))})`);
  const over = (some: typeof rows) => some.flatMap((row) => saleDays(row.from, row.to, now));
  // Where a moved one was before.
  const were = marks.filter((mark) => turned.has(mark.rowId)).flatMap((mark) => known([mark.at === null ? null : dayOf(mark.at), mark.ref]));
  return { now: [...over(other), ...held, ...were, ...(other.length > 0 ? waiting : [])], soon: [...over(grew), ...waiting] };
}

const ofSale = (sale: (mark: WbMark) => number | string | null): DayInput["daysOf"] =>
  async (marks, db) => ({ now: await salesById(db, marks.map(sale)) });
const ofLines = (beside = 0): DayInput["daysOf"] => (marks, _db, now) => ({ now: daysOfLines(marks, now, beside) });
const ofPeople = (persons: (mark: WbMark) => number | null, users: (mark: WbMark) => number | null): DayInput["daysOf"] =>
  async (marks, db, now) => ({ now: await daysOfPeople(db, { persons: known(marks.map(persons)), users: known(marks.map(users)) }, now) });
/** A page or a model that is new has no sale yet: each comes with a mark of its own. */
const ofPages: DayInput["daysOf"] = (marks, _db, now) => ({ now: marks.some((mark) => mark.op !== "I") ? saleDays(null, null, now) : [] });
const nobody = () => null;

export const DAY_INPUTS: readonly DayInput[] = [
  // The sale and what of it the platform tells apart.
  {
    table: "transactions",
    // One the platform dates ahead of our clock is not of the day yet: asked for again when it is.
    daysOf: (marks, _db, now) => ({ now: marks.flatMap((mark) => near(mark.at)), soon: marks.flatMap((mark) => (mark.at !== null && mark.at >= now ? near(mark.at) : [])) }),
  },
  { table: "creator_post_tips", daysOf: (marks) => ({ now: marks.flatMap((mark) => near(mark.at)) }) },
  { table: "page_dm_messages", daysOf: (marks) => ({ now: marks.flatMap((mark) => near(mark.at)) }) },
  {
    table: "message_media_offers",
    // An offer is deleted only when a page's are all built again.
    daysOf: async (marks, db, now) => ({
      now: marks.some((mark) => mark.op === "D") ? saleDays(null, null, now) : await purchasesOf(db, messageRefs(marks, (mark) => mark.ref2)),
    }),
  },
  { table: "fans", daysOf: async (marks, db) => ({ now: await salesOfFans(db, placed(marks).flatMap((mark) => (mark.op === "I" || mark.rowId === null ? [] : [{ fanId: mark.rowId, pageId: null }]))) }) },
  {
    table: "page_dm_threads",
    daysOf: async (marks, db) => ({ now: await salesOfFans(db, placed(marks).flatMap((mark) => (mark.ref === null ? [] : [{ fanId: Number(mark.ref), pageId: mark.pageId }]))) }),
  },

  // Who wrote, and when.
  {
    table: "message_archive",
    async daysOf(marks, db) {
      const incoming = new Set((await db.execute<{ id: string | number }>(sql`
        select id from message_archive where id = any(${ids(rowIds(marks))}) and not is_sent_by_me`)).rows.map((row) => Number(row.id)));
      const sent = marks.filter((mark) => mark.rowId === null || !incoming.has(mark.rowId));
      const chats = marks.flatMap((mark) => (mark.pageId === null || mark.ref === null || mark.at === null ? [] : [{
        // A fan's own words are read beside a tip (a Campaign's receipt), the page's for two days after.
        pageId: mark.pageId, ref: mark.ref, from: new Date(mark.at.getTime() - NEAR), to: new Date(mark.at.getTime() + (sent.includes(mark) ? LAST_WRITER : NEAR)),
      }]));
      return {
        now: [...await salesOfChats(db, chats), ...await unlocksOf(db, messageRefs(sent, (mark) => mark.ref2))],
        texts: await salesAround(db, pageMoments(sent)),
      };
    },
  },
  {
    table: "client_send_attributions",
    async daysOf(marks, db, now) {
      const chats = marks.flatMap((mark) => (mark.pageId === null || mark.ref === null || mark.at === null ? [] : [{
        pageId: mark.pageId, ref: mark.ref, from: new Date(mark.at.getTime() - REPORT_SLACK), to: new Date(mark.at.getTime() + LAST_WRITER + REPORT_SLACK),
      }]));
      // The message is up to half an hour from its report: the hour before too.
      const around = pageMoments(marks).flatMap((one) => [one, { ...one, at: new Date(one.at.getTime() - HOUR) }]);
      return {
        now: [...await salesOfChats(db, chats), ...await purchasesOf(db, messageRefs(marks, (mark) => mark.ref2))],
        soon: [...await salesAround(db, around), ...await daysOfWork(db, marks, now)],
      };
    },
  },
  {
    table: "ofapi_commands",
    // Hub's own sends through the API are nobody's personal messages. The message may be of the next hour.
    daysOf: async (marks, db) => ({
      soon: await salesAround(db, pageMoments(marks.filter((mark) => mark.ref2 !== null)).flatMap((one) => [one, { ...one, at: new Date(one.at.getTime() + HOUR) }])),
    }),
  },
  {
    table: "page_subscriptions",
    // What a page writes in the first minutes of a subscription is its welcome.
    async daysOf(marks, db) {
      const rows = (await db.execute<{ page_id: string | number; at: Date | string | null }>(sql`
        select platform_account_id as page_id, source_created_at as at from page_subscriptions
         where id = any(${ids(rowIds(marks))}) and source_created_at >= ${time(AUTHORS_FROM.getTime() - PAGE_AROUND)}`)).rows;
      return { soon: await salesAround(db, rows.flatMap((row) => (row.at === null ? [] : [-MINUTE, 2 * MINUTE].map((by) => ({ pageId: Number(row.page_id), at: new Date(new Date(row.at!).getTime() + by) }))))) };
    },
  },
  { table: "page_automated_messages", daysOf: (_marks, _db, now) => ({ texts: saleDays(dayOf(AUTHORS_FROM), null, now) }) },
  { table: "chatter_activity_minutes", daysOf: async (marks, db, now) => ({ soon: await daysOfWork(db, marks, now) }) },

  // Shifts, reports, claims, decisions.
  { table: "shifts", daysOf: daysOfShifts },
  { table: "shift_handins", daysOf: async (marks, db) => ({ soon: await daysOfHandins(db, marks.map((mark) => ({ id: mark.rowId, shiftId: mark.ref, day: mark.ref2 }))) }) },
  { table: "shift_handin_versions", daysOf: async (marks, db) => ({ now: await daysOfHandins(db, marks.map((mark) => ({ id: mark.rowId, shiftId: mark.ref, day: mark.ref2 }))) }) },
  { table: "shift_handin_marks", daysOf: ofSale((mark) => mark.ref) },
  { table: "sale_claims", daysOf: ofSale((mark) => mark.rowId) },
  { table: "sale_owner_decisions", daysOf: ofSale((mark) => mark.rowId) },
  {
    table: "sale_decision_deliveries",
    async daysOf(marks, db) {
      const sales = await db.execute<{ id: string | number | null }>(sql`select transaction_id as id from sale_owner_decisions where id = any(${ids(rowIds(marks))})`);
      return { now: await salesById(db, sales.rows.map((row) => row.id)) };
    },
  },

  // Who the people are, and when they are to work.
  { table: "users", daysOf: (marks, db, now) => ofPeople(nobody, (mark) => mark.userId)(marks.filter((mark) => mark.op !== "I"), db, now) },
  { table: "people", daysOf: ofPeople((mark) => mark.rowId, nobody) },
  { table: "person_logins", daysOf: ofPeople((mark) => mark.rowId, (mark) => mark.userId) },
  { table: "person_working_pages", daysOf: ofPeople((mark) => mark.rowId, nobody) },
  {
    table: "audit_events",
    // When the registry came to say that somebody left.
    async daysOf(marks, db, now) {
      const events = marks.filter((mark) => mark.ref === "person.created" || mark.ref === "person.updated");
      if (events.length === 0) return {};
      const persons = await db.execute<{ id: string | number }>(sql`
        select p.id from audit_events a join people p on p.code = a.metadata ->> 'code' where a.id = any(${ids(rowIds(events))})`);
      return { now: await daysOfPeople(db, { persons: persons.rows.map((row) => Number(row.id)), users: [] }, now) };
    },
  },
  { table: "person_schedule_slots", daysOf: ofLines(1) },
  { table: "person_schedule_leaves", daysOf: ofLines(1) },
  { table: "person_working_periods", daysOf: ofLines() },
  { table: "person_working_page_periods", daysOf: ofLines() },
  { table: "pages", daysOf: ofPages },
  { table: "models", daysOf: ofPages },

  // Pots, and what a day's refresh settles in them.
  {
    table: "pots",
    // A pot that closes gives the others back what they shared with it: as far back as pots go.
    async daysOf(marks, db, now) {
      const since = await daysIn(db, sql`select to_char(pots_from, 'YYYY-MM-DD') as day from pots_switch`);
      return { now: saleDays(known([...since, ...marks.map((mark) => mark.ref)]).sort()[0] ?? null, null, now) };
    },
  },
  { table: "pots_switch", daysOf: (marks, _db, now) => ({ now: marks.flatMap((mark) => (mark.ref === null ? [] : saleDays(mark.ref, null, now))) }) },
  { table: "pot_post_bindings", daysOf: (marks, _db, now) => ({ now: marks.flatMap((mark) => (mark.at === null ? [] : saleDays(dayOf(mark.at), null, now))) }) },
  { table: "pot_distributions", daysOf: (marks) => ({ now: known(marks.map((mark) => mark.ref2)) }) },
  { table: "pot_distribution_parts", daysOf: (marks) => ({ now: known(marks.map((mark) => mark.ref2)) }) },
  { table: "pot_charge_absorptions", daysOf: (marks) => ({ now: known(marks.map((mark) => mark.ref2)) }) },
  { table: "pot_auto_post_holds", daysOf: ofSale((mark) => mark.ref) },
  { table: "reversal_deductions", daysOf: ofSale((mark) => mark.ref) },
  { table: "payment_reversals", daysOf: ofSale((mark) => mark.ref2) },

  // A day somebody asks for by name, with nothing of it changed (a migration, a hand in the database). Its refresh deletes the row.
  { table: "sale_home_refresh_due", daysOf: (marks) => ({ now: known(marks.map((mark) => (mark.op === "D" ? null : mark.ref))) }) },
];
