import { IN_CONVERSATION_MINUTES } from "@agency_hub_core/contracts";
import { AWAITING_MASS_MIN_CHATS, isLiveSource, listBurstEdgeChats, readWbRows, sourceLinks, type WbMark } from "@agency_hub_core/db";
import type { WbSourceFanDoc, WbSourceSyncDoc } from "@agency_hub_core/shared";
import { sql, type SQL } from "drizzle-orm";

import { readSourceFans, sourceFanFor, storedSourceTexts, type SourceFan } from "../../services/fan-source-rows.ts";
import type { WbComputed, WbKind } from "../kind.ts";
import type { WbRead } from "../read.ts";

const DAY_MS = 86_400_000;
/** No shift is longer: whose subscribers a change of one may move. */
const SHIFT_MAX_MS = 2 * DAY_MS;

/**
 * The members of the sources, one row each: where the talk with them stands and whose turn it is. The document is nobody's:
 * who wrote today, who talks to them now and who took them are logins, and the reader's own row is made of them.
 */
export const sourceFanKind: WbKind<SourceFan, null> = {
  kind: "sourceFan",
  lane: "chat",
  stage: 3,
  schema: 1,
  inputs: [
    // The one a mark is about, by the chat, by the fan or by their own number.
    ...["client_send_attributions", "client_fan_leases", "client_send_custody", "client_outreach_fans"]
      .map((table) => ({ table, keysOf: (marks: readonly WbMark[], db: WbRead) => byChat(db, marks.map((mark) => ({ page: mark.pageId!, chat: mark.ref! }))) })),
    { table: "page_dm_threads", keysOf: (marks, db) => byChat(db, marks.map((mark) => ({ page: mark.pageId!, chat: mark.ref2! }))) },
    ...["page_fans", "transactions", "online_attempts", "fan_queue_items"]
      .map((table) => ({ table, keysOf: (marks: readonly WbMark[], db: WbRead) => members(db, isFan(marks)) })),
    { table: "fans", keysOf: (marks, db) => members(db, sql`l.fan_id = any(${bigints(marks.map((mark) => mark.rowId))})`) },
    { table: "source_fan_holds", keysOf: (marks, db) => members(db, sql`l.id = any(${bigints(marks.map((mark) => mark.rowId))})`) },
    { table: "source_fan_reviews", keysOf: async (marks) => marks.map((mark) => `${mark.ref}:${mark.rowId}`) },
    { table: "page_link_fans", keysOf: (marks, db) => ofLink(db, marks) },
    // Their own turns on the link, and the ones of another link that began at the same moment.
    { table: "page_link_fan_periods", keysOf: (marks, db) => members(db, sql`(l.id = any(${bigints(marks.map((mark) => mark.rowId))}) or ${isFan(marks)})`) },
    { table: "message_archive", keysOf: byMessage },
    // Who is at the fan now: the people who wrote in the last minutes, by their login.
    {
      table: "chatter_activity_instances",
      keysOf: (marks, db, now) => members(db, sql`exists (select 1 from client_send_attributions a
        where a.user_id = any(${bigints(marks.map((mark) => mark.userId))}) and a.page_id = l.platform_account_id and a.fan_ref = f.platform_user_id
          and a.observed_at > ${new Date(now.getTime() - IN_CONVERSATION_MINUTES * 60_000).toISOString()}::timestamptz)`),
    },
    // On whose shift the fan came, and whose was next.
    { table: "shifts", keysOf: byShift },
    // The names people sign with, and the texts that write by themselves: rare, and anybody's.
    ...["people", "person_logins", "users", "page_automated_messages"].map((table) => ({ table, keysOf: (_marks: readonly WbMark[], db: WbRead) => members(db, sql`true`) })),
    { table: "traffic_link_bindings", keysOf: (marks, db) => ofBindings(db, marks.map((mark) => String(mark.rowId))) },
    { rows: "source", keysOf: (changes, db) => ofBindings(db, changes.map((change) => change.key)) },
    { rows: "sourceTexts", keysOf: (changes, db) => members(db, sql`l.platform_account_id = any(${bigints(changes.map((change) => Number(change.key)))})`) },
    // Seen online after «Hi» is the only thing presence changes.
    {
      rows: "sourceSync",
      async keysOf(changes, db) {
        const result = await db.execute<{ key: string }>(sql`
          select key from wb_rows where kind = 'sourceFan' and not deleted and ${ofBinding(changes.map((change) => change.key))}
             and doc ->> 'side' = 'hi' and doc ->> 'lastIn' is null and (doc ->> 'personal')::int = 0`);
        return result.rows.map((row) => row.key);
      },
    },
  ],
  async compute(db, keys, now) {
    const asked = new Map<number, number[]>();
    for (const key of keys) {
      const [binding, member] = key.split(":").map(Number);
      asked.set(binding!, [...asked.get(binding!) ?? [], member!]);
    }
    const links = (await sourceLinks(db, [...asked.keys()])).filter((link) => isLiveSource(link, now));
    const [texts, syncs] = [await storedSourceTexts(db, links.map((link) => link.page)), await onlineOf(db, links.map((link) => link.binding))];
    const rows: WbComputed<SourceFan, null>[] = [];
    // A few questions a source, and there is a handful of them.
    for (const link of links) {
      const digests = texts.get(link.page);
      const online = syncs.get(link.binding);
      if (digests === undefined || online === undefined) throw new Error("The page's templates or presence are not computed yet");
      const fans = await readSourceFans(db, link, digests, { now, members: asked.get(link.binding)!, presence: false, online });
      rows.push(...fans.map(({ fan, dueAt }) => ({
        key: `${link.binding}:${fan.id}`, pageId: link.page, userId: null, day: null, doc: fan, ownerDoc: null, audience: { bindings: [link.binding] }, dueAt,
      })));
    }
    return rows;
  },
  allKeys: (db) => members(db, sql`true`),
  forViewer: (row, viewer): WbSourceFanDoc => sourceFanFor(row.doc, viewer.userId),
};

const bigints = (values: readonly (number | null)[]): SQL => sql`${sql.param(values.map((value) => (value === null ? null : String(value))))}::bigint[]`;
const ofBinding = (bindings: readonly string[]): SQL => sql`split_part(key, ':', 1) = any(${sql.param([...bindings])}::text[])`;

/** The members of the reviewed sources (`sourceMembers`) that are so. */
async function members(db: WbRead, where: SQL): Promise<string[]> {
  const result = await db.execute<{ key: string }>(sql`
    select distinct concat_ws(':', b.id, l.id) as key
      from traffic_link_bindings b
      join page_link_fans l on l.platform_account_id = b.platform_account_id and l.link_kind = b.link_kind and l.platform_link_id = b.platform_link_id
      join fans f on f.id = l.fan_id
     where b.link_kind = 'trial' and exists (select 1 from source_fan_reviews r where r.binding_id = b.id) and ${where}`);
  return result.rows.map((row) => row.key);
}

const byChat = (db: WbRead, chats: readonly { page: number; chat: string }[]) => members(db, sql`(l.platform_account_id, f.platform_user_id) in (
  select page, chat from unnest(${bigints(chats.map((one) => one.page))}, ${sql.param(chats.map((one) => one.chat))}::text[]) as m(page, chat))`);

const isFan = (marks: readonly WbMark[]) => sql`(l.platform_account_id, l.fan_id) in (
  select page, fan::bigint from unnest(${bigints(marks.map((mark) => mark.pageId))}, ${sql.param(marks.map((mark) => mark.ref))}::text[]) as m(page, fan))`;

/** A message moves its own chat, and the chats that got the same text in its hour when it makes the text a mass one. */
async function byMessage(marks: readonly WbMark[], db: WbRead): Promise<readonly string[]> {
  const pages = new Set((await sourceLinks(db)).map((link) => link.page));
  const own = marks.filter((mark) => pages.has(mark.pageId!));
  if (own.length === 0) return [];
  const hours = new Map<string, { pageId: number; at: Date; changed: number }>();
  for (const { pageId, at } of own) {
    if (at === null) continue;
    const hour = `${pageId}:${Math.floor(at.getTime() / 3_600_000)}`;
    hours.set(hour, { pageId: pageId!, at, changed: (hours.get(hour)?.changed ?? 0) + 1 });
  }
  const edge = await listBurstEdgeChats(db, { hours: [...hours.values()], minChats: AWAITING_MASS_MIN_CHATS });
  return byChat(db, [...own.map((mark) => ({ page: mark.pageId!, chat: mark.ref! })), ...edge.map((one) => ({ page: one.pageId, chat: one.conversationRef }))]);
}

/** A member taken off the link is found by the link: they are in no table any more. */
async function ofLink(db: WbRead, marks: readonly WbMark[]): Promise<string[]> {
  const result = await db.execute<{ key: string }>(sql`
    select concat_ws(':', b.id, m.member) as key
      from unnest(${bigints(marks.map((mark) => mark.rowId))}, ${bigints(marks.map((mark) => mark.pageId))}, ${sql.param(marks.map((mark) => mark.ref2))}::text[])
        as m(member, page, link)
      join traffic_link_bindings b on b.platform_account_id = m.page and b.link_kind = 'trial' and b.platform_link_id = m.link`);
  return result.rows.map((row) => row.key);
}

/** Everyone of these sources, and everyone who was: their rows go with the source. */
async function ofBindings(db: WbRead, bindings: readonly string[]): Promise<string[]> {
  const stored = await db.execute<{ key: string }>(sql`select key from wb_rows where kind = 'sourceFan' and not deleted and ${ofBinding(bindings)}`);
  return [...stored.rows.map((row) => row.key), ...await members(db, sql`b.id = any(${sql.param([...bindings])}::bigint[])`)];
}

/** Who came during the shift, and who came before it with no shift between. Every running shift says each minute how long
 * it is, so the days are found once a source and not once a member. */
async function byShift(marks: readonly WbMark[], db: WbRead): Promise<string[]> {
  const starts = [...new Set(marks.map((mark) => mark.at!.toISOString()))];
  const spans = await db.execute<{ page: string; since: string; until: string }>(sql`
    select p.id::text as page, d.until::text,
           coalesce((select max(s.started_at) from shifts s join person_logins pl on pl.user_id = s.user_id
             where s.state in ('closed', 'going') and s.started_at < d.at
               and s.pages @> jsonb_build_array(jsonb_build_object('pageLabel', p.label))), '-infinity')::text as since
      from pages p, (select at, at + make_interval(secs => ${SHIFT_MAX_MS / 1000}) as until from unnest(${sql.param(starts)}::timestamptz[]) as m(at)) d
     where p.id in (select b.platform_account_id from traffic_link_bindings b join source_fan_reviews r on r.binding_id = b.id)`);
  const of = (field: "page" | "since" | "until") => sql.param(spans.rows.map((row) => row[field]));
  return members(db, sql`exists (
    select 1 from page_link_fan_periods p, unnest(${of("page")}::bigint[], ${of("since")}::timestamptz[], ${of("until")}::timestamptz[]) as d(page, since, until)
     where d.page = l.platform_account_id and p.link_fan_id = l.id and p.period_start_at >= d.since and p.period_start_at < d.until)`);
}

/** When the members were last seen online, by source: as `sourceSync` has it. */
async function onlineOf(db: WbRead, bindings: readonly number[]): Promise<Map<number, ReadonlyMap<number, Date>>> {
  const rows = await readWbRows(db, [{ kind: "sourceSync", keys: bindings.map(String) }]);
  return new Map(rows.map((row) => [Number(row.key), new Map(Object.entries((row.doc as WbSourceSyncDoc).online).map(([member, at]) => [Number(member), new Date(at)]))]));
}
