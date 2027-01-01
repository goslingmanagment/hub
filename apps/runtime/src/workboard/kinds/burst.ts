import { dmLiveAheadSql, pulseBursts, type PulsePageBurst, type WbMark } from "@agency_hub_core/db";
import { sql } from "drizzle-orm";

import type { WbComputed, WbKind } from "../kind.ts";
import { byPage } from "../page-keys.ts";
import type { WbRead } from "../read.ts";

const HOUR = 3_600_000;

type MessageMark = Pick<WbMark, "pageId" | "at" | "ref">;

/** The archive wins over an earlier socket copy. Its id also resolves a deletion stub
 * with no creation time or chat. In either direction, reconsider both original hours. */
export async function otherMessageMarks(db: WbRead, marks: readonly WbMark[]): Promise<MessageMark[]> {
  const keys = marks.flatMap(({ pageId, ref2 }) => pageId === null || ref2 === null ? [] : [{ page: pageId, id: ref2 }]);
  if (!keys.length) return [];
  const other = marks[0]!.src === "message_archive"
    ? sql`select l.page_id::int as "pageId",l.created_at as at,l.platform_conversation_id as ref
        from dm_live_messages l where l.page_id=k.page and l.platform_message_id=k.id`
    : sql`select m.account_id::int as "pageId",m.occurred_at as at,m.conversation_ref as ref
        from message_archive m where m.account_id=k.page and m.platform='fansly' and m.message_ref=k.id`;
  const result = await db.execute<MessageMark>(sql`
    select o.* from jsonb_to_recordset(${JSON.stringify(keys)}::jsonb) k(page bigint,id text)
      cross join lateral (${other} limit 1) o`);
  return result.rows.map((row) => ({ ...row, at: row.at === null ? null : new Date(row.at) }));
}

/** A platform clock can lead ours. Keep a timer even for four present chats and a fifth
 * already in the database with a later timestamp. The socket exposes whole seconds. */
async function nextSends(db: WbRead, page: number, now: Date) {
  const instant = sql`${now.toISOString()}::timestamptz`;
  const result = await db.execute<{ hour: number; due: Date }>(sql`
    select extract(epoch from date_trunc('hour',sent))::float8 as hour, min(sent) as due from (
      select m.occurred_at as sent from message_archive m where m.account_id=${page} and m.occurred_at>${instant}
        and m.is_sent_by_me and coalesce(m.message_type,1)<>2 and m.deleted_at is null
      union all select date_trunc('second',l.created_at) from dm_live_messages l where l.page_id=${page}
        and l.created_at>=date_trunc('second',${instant})+interval '1 second'
        and l.is_sent_by_page and l.message_type is distinct from 2 and ${dmLiveAheadSql(sql`l`)}
    ) ahead group by 1`);
  return new Map(result.rows.map(({ hour, due }) => [hour, new Date(due)]));
}

/** The page's texts sent to many chats in the hour, `<md5>:<price>`. */
interface BurstDoc { texts: string[] }

/**
 * The page's mass messages by their text, a row for each clock hour that had one: `<page id>:<the hour, unix seconds>`. The
 * fifth chat of a text makes the four before it a mailing too, so the hour is counted anew with every message the page
 * sends, and the chats of the hour hear of it only when the list of its texts changes. A mailing can still be the last
 * line of a long silent chat. Keep its hour for as long as it qualifies, including edits and deletions in the old archive.
 */
export const burstKind: WbKind<BurstDoc, null> = {
  kind: "burst",
  lane: "chat",
  stage: 1,
  rebuildFirst: true,
  schema: 1,
  inputs: ["message_archive", "dm_live_messages"].map((table) => ({
    table,
    keysOf: async (marks, db) => [...marks, ...await otherMessageMarks(db, marks)].flatMap(({ pageId, at }) =>
      (pageId === null || at === null ? [] : [`${pageId}:${Math.floor(at.getTime() / HOUR) * 3600}`])),
  })),
  async compute(db, keys, now) {
    const rows: WbComputed<BurstDoc, null>[] = [];
    for (const [page, hours] of byPage(keys)) {
      const spans = hours.map((hour) => ({ from: new Date(hour * 1000), to: new Date(hour * 1000 + HOUR) }));
      const bursts = await pulseBursts(db, page, spans, { asOf: now });
      const due = hours.some((hour) => hour * 1000 + HOUR > now.getTime()) ? await nextSends(db, page, now) : new Map<number, Date>();
      for (const hour of new Set([...bursts.map((burst) => burst.hour), ...hours.filter((h) => due.has(h))])) {
        rows.push({
          key: `${page}:${hour}`, pageId: page, userId: null, day: null,
          doc: { texts: bursts.filter((burst) => burst.hour === hour).map((burst) => `${burst.fingerprint}:${burst.price}`).sort() }, ownerDoc: null,
          audience: {}, dueAt: due.get(hour) ?? null,
        });
      }
    }
    return rows;
  },
  async allKeys(db, now) {
    // The pages that have messages, by the first column of the indexes.
    const pages = await db.execute<{ page: string; first: Date }>(sql`
      with recursive paged as (
        select min(account_id) as page from message_archive
        union all select (select min(m.account_id) from message_archive m where m.account_id > paged.page) from paged where paged.page is not null
      ), origins as (
        select page,(select min(m.occurred_at) from message_archive m where m.account_id=paged.page) as first
          from paged where page is not null
        union all select page_id,min(created_at) from dm_live_messages
          where confirmed_at is null or confirm_outcome='excluded' group by page_id
      )
      select page,min(first) as first from origins group by page having min(first) is not null`);
    const keys = [];
    // Count complete hours, in pieces so that one old page never has to fit in one statement.
    const step = 120 * 24 * HOUR;
    for (const { page, first } of pages.rows) {
      const id = Number(page);
      for (const hour of (await nextSends(db, id, now)).keys()) keys.push(`${id}:${hour}`);
      for (let t = Math.floor(new Date(first).getTime() / HOUR) * HOUR; t <= now.getTime(); t += step) {
        const spans = [{ from: new Date(t), to: new Date(t + step) }];
        const bursts = await pulseBursts(db, id, spans, { asOf: now });
        keys.push(...bursts.map((burst) => `${id}:${burst.hour}`));
      }
    }
    return [...new Set(keys)];
  },
  forViewer: () => ({}),
};

/** The mailings of the page and of its model's others on the platform, as the readers of their chats take them. */
export async function modelBursts(db: WbRead, page: number): Promise<PulsePageBurst[]> {
  const result = await db.execute<{ key: string; doc: BurstDoc }>(sql`
    select r.key, r.doc from pages here join pages p on p.id = here.id or (p.model_id = here.model_id and p.platform = here.platform)
      join wb_rows r on r.kind = 'burst' and r.page_id = p.id and not r.deleted
     where here.id = ${page}`);
  return result.rows.flatMap(({ key, doc }) => doc.texts.map((text) => {
    const [of, hour] = key.split(":") as [string, string];
    const [fingerprint, price] = text.split(":") as [string, string];
    return { page: Number(of), hour: Number(hour), fingerprint, price };
  }));
}
