import type { WbSourceHealthDoc } from "@agency_hub_core/shared";
import { sql } from "drizzle-orm";

import type { WbKind } from "../kind.ts";
import type { WbRead } from "../read.ts";

const MINUTE_MS = 60_000;
const LOOK_MS = 5_000;
/** A page's socket says something every 20 seconds, its own pings at least. */
const SILENT_MS = MINUTE_MS;
/** An OnlyFans event is in the archive in two seconds. */
const WAITS_MS = 15_000;
const STOPPED_MS = 5 * MINUTE_MS;

/** A line of `wb_v_source_health` (0508); `held` — a hold of the whole page is in force at the moment asked. */
export interface SourceHealthFacts {
  platform: "fansly" | "onlyfans";
  /** Fansly: the page is collected, it is not paused or held. */
  collected: boolean;
  paused: boolean;
  held: boolean;
  /** Its browser; `step` null — it has none. */
  step: string | null;
  downSince: Date | null;
  ownerStopped: boolean;
  halted: boolean;
  /** The last word of its socket that Hub has. */
  heardAt: Date | null;
  /** The browser keeps frames Hub does not take. */
  bufferHalted: boolean;
  bufferAgeMs: number | null;
  /** OnlyFans: connected, and by its last word signed in. */
  connected: boolean;
  authStatus: string | null;
  authChangedAt: Date | null;
  /** The oldest event not processed yet, and the oldest processed one not in the archive yet. */
  webhookWaitsSince: Date | null;
  archiveWaitsSince: Date | null;
}

const SIGNED_IN: ReadonlySet<string> = new Set(["connected", "reconnected"]);

/** Whether the page's messages reach Hub at `now`. Pure. */
export function sourceHealthOf(facts: SourceHealthFacts, now: Date): WbSourceHealthDoc {
  const ago = (at: Date | null) => (at === null ? Infinity : now.getTime() - at.getTime());
  const stopped = (reason: WbSourceHealthDoc["reason"], since: Date | null): WbSourceHealthDoc =>
    ({ state: "stopped", reason, since: since && new Date(Math.floor(since.getTime() / MINUTE_MS) * MINUTE_MS).toISOString() });
  const delayed = (reason: WbSourceHealthDoc["reason"]): WbSourceHealthDoc => ({ state: "delayed", reason, since: null });
  const live: WbSourceHealthDoc = { state: "live", reason: null, since: null };

  if (facts.platform === "onlyfans") {
    if (!facts.connected || (facts.authStatus !== null && !SIGNED_IN.has(facts.authStatus))) return stopped("of_paused", facts.authChangedAt);
    const waits = [facts.webhookWaitsSince, facts.archiveWaitsSince].filter((at) => at !== null).sort((left, right) => left.getTime() - right.getTime())[0];
    if (waits === undefined || ago(waits) <= WAITS_MS) return live;
    return ago(waits) > STOPPED_MS ? stopped("of_backlog", waits) : delayed("of_backlog");
  }
  if (!facts.collected || facts.step === null || facts.ownerStopped || facts.halted) return stopped("browser_off", facts.heardAt);
  if (facts.paused || facts.held) return stopped("hold", facts.heardAt);
  const silent = ago(facts.heardAt);
  // Down for a moment is a restart or an update: it comes back by itself.
  const down = facts.step !== "ready";
  if (!down && silent <= SILENT_MS) return live;
  const reason = down ? "browser_off" : facts.bufferHalted || (facts.bufferAgeMs ?? 0) > SILENT_MS ? "socket_ahead" : "socket_down";
  return silent > STOPPED_MS || (down && ago(facts.downSince) > STOPPED_MS) ? stopped(reason, facts.heardAt) : delayed(reason);
}

/** Whether a page's messages reach Hub now, one row a page, looked at by timer. It changes with the answer alone, never with the moment. */
export const sourceHealthKind: WbKind<WbSourceHealthDoc, null> = {
  kind: "sourceHealth",
  lane: "chat",
  stage: 1,
  schema: 1,
  inputs: [
    { table: "pages", keysOf: async (marks) => marks.map((mark) => String(mark.rowId)) },
    { view: "wb_v_source_health" },
  ],
  async compute(db, keys, now) {
    return (await factsOf(db, keys, now)).map(({ pageId, ...facts }) => ({
      key: String(pageId), pageId, userId: null, day: null, doc: sourceHealthOf(facts, now), ownerDoc: null,
      audience: { pages: [pageId] }, dueAt: new Date(now.getTime() + LOOK_MS),
    }));
  },
  async allKeys(db) {
    const result = await db.execute<{ key: string }>(sql`select page_id::text as key from wb_v_source_health`);
    return result.rows.map((row) => row.key);
  },
  forViewer: (row) => row.doc,
};

type Stamp = Date | string | null;
const date = (value: Stamp) => (value === null ? null : new Date(value));

async function factsOf(db: WbRead, keys: readonly string[], now: Date): Promise<(SourceHealthFacts & { pageId: number })[]> {
  const result = await db.execute<{
    page_id: string; platform: "fansly" | "onlyfans"; collected: boolean; paused: boolean; held: boolean; step: string | null; down_since: Stamp;
    owner_stopped: boolean; halted: boolean; heard_at: Stamp; buffer_halted: boolean; buffer_age_ms: string | null; connected: boolean;
    auth_status: string | null; auth_changed_at: Stamp; webhook_waits_since: Stamp; archive_waits_since: Stamp;
  }>(sql`
    select h.page_id, h.platform, h.collected, h.paused, coalesce(h.held_until > ${now.toISOString()}::timestamptz, false) as held, h.step, h.down_since,
           h.owner_stopped, h.halted, h.heard_at, h.buffer_halted, h.buffer_age_ms, h.connected, h.auth_status, h.auth_changed_at,
           h.webhook_waits_since, h.archive_waits_since
      from wb_v_source_health h where h.page_id = any(${sql.param([...keys])}::bigint[])`);
  return result.rows.map((row) => ({
    pageId: Number(row.page_id), platform: row.platform, collected: row.collected, paused: row.paused, held: row.held, step: row.step,
    downSince: date(row.down_since), ownerStopped: row.owner_stopped, halted: row.halted, heardAt: date(row.heard_at),
    bufferHalted: row.buffer_halted, bufferAgeMs: row.buffer_age_ms === null ? null : Number(row.buffer_age_ms),
    connected: row.connected, authStatus: row.auth_status, authChangedAt: date(row.auth_changed_at),
    webhookWaitsSince: date(row.webhook_waits_since), archiveWaitsSince: date(row.archive_waits_since),
  }));
}
