import { pulseBursts, PULSE_TALK_DAYS, readDmLiveAhead, type PulsePageBurst } from "@agency_hub_core/db";
import { sql } from "drizzle-orm";

import type { WbComputed, WbKind } from "../kind.ts";
import { byPage } from "../page-keys.ts";
import type { WbRead } from "../read.ts";

const HOUR = 3_600_000;
/** An hour is nobody's concern once the oldest message of a chat's tail is after it. */
const KEPT_MS = PULSE_TALK_DAYS * 24 * HOUR + HOUR;

/** The page's texts sent to many chats in the hour, `<md5>:<price>`. */
interface BurstDoc { texts: string[] }

/**
 * The page's mass messages by their text, a row for each clock hour that had one: `<page id>:<the hour, unix seconds>`. The
 * fifth chat of a text makes the four before it a mailing too, so the hour is counted anew with every message the page
 * sends, and the chats of the hour hear of it only when the list of its texts changes. Nobody reads these rows but the kinds.
 */
export const burstKind: WbKind<BurstDoc, null> = {
  kind: "burst",
  lane: "chat",
  stage: 1,
  rebuildFirst: true,
  schema: 1,
  inputs: ["message_archive", "dm_live_messages"].map((table) => ({
    table,
    keysOf: async (marks, _db, now) => marks.flatMap(({ pageId, at }) =>
      (pageId === null || at === null || at.getTime() < now.getTime() - KEPT_MS ? [] : [`${pageId}:${Math.floor(at.getTime() / HOUR) * 3600}`])),
  })),
  async compute(db, keys, now) {
    const rows: WbComputed<BurstDoc, null>[] = [];
    for (const [page, hours] of byPage(keys)) {
      const spans = hours.filter((hour) => hour * 1000 >= now.getTime() - KEPT_MS)
        .map((hour) => ({ from: new Date(hour * 1000), to: new Date(hour * 1000 + HOUR) }));
      const bursts = await pulseBursts(db, page, spans, { asOf: now, live: await readDmLiveAhead(db, page, { sentWithin: spans }) });
      for (const hour of new Set(bursts.map((burst) => burst.hour))) {
        rows.push({
          key: `${page}:${hour}`, pageId: page, userId: null, day: null,
          doc: { texts: bursts.filter((burst) => burst.hour === hour).map((burst) => `${burst.fingerprint}:${burst.price}`).sort() }, ownerDoc: null,
          audience: {}, dueAt: new Date(hour * 1000 + KEPT_MS + 1),
        });
      }
    }
    return rows;
  },
  async allKeys(db, now) {
    // The pages that have messages, by the first column of the indexes.
    const pages = await db.execute<{ page: string }>(sql`
      with recursive paged as (
        select min(account_id) as page from message_archive
        union all select (select min(m.account_id) from message_archive m where m.account_id > paged.page) from paged where paged.page is not null
      ) select page from paged where page is not null union select page_id from dm_live_messages where confirmed_at is null or confirm_outcome = 'excluded'`);
    const keys = [];
    for (const page of pages.rows.map((row) => Number(row.page))) {
      const whole = [{ from: new Date(now.getTime() - KEPT_MS), to: new Date(now.getTime() + HOUR) }];
      const bursts = await pulseBursts(db, page, whole, { asOf: now, live: await readDmLiveAhead(db, page, { sentWithin: whole }) });
      keys.push(...bursts.map((burst) => `${page}:${burst.hour}`));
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
