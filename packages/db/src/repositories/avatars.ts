import { sql } from "drizzle-orm";

import type { Database } from "../client.ts";

// The faces of fans and pages (0551): one row a fan or a page, written only by apps/runtime/src/services/avatars.ts and
// what it is called from. A platform's answer names the picture it shows now (`observeAvatars`), the bytes of a Fansly
// one come from its page's sync (`storeRawAvatar`), the worker takes what waits one at a time (`claimWaitingAvatar`) and
// leaves the encoded picture (`completeAvatar`) or gives up for a day (`failAvatar`).

/** The fetch cap, also the table's CHECK. */
export const AVATAR_RAW_MAX_BYTES = 5 * 1024 * 1024;
/** The encoded picture's cap, also the table's CHECK. */
export const AVATAR_IMAGE_MAX_BYTES = 64 * 1024;
/** A picture that would not come out is tried again this long after. */
export const AVATAR_RETRY_MS = 24 * 60 * 60_000;
/** Fetched bytes nobody encoded in this long after a try are dropped. */
const RAW_TTL_MS = 15 * 60_000;

export type AvatarOwner = { fanId: number; pageId?: undefined } | { pageId: number; fanId?: undefined };

export type AvatarObservation = AvatarOwner & {
  /** Fansly's avatar id, or OnlyFans' address without a query. */
  sourceRef: string;
  /** When the platform's answer came. */
  observedAt: Date;
};

export interface ObservedAvatar {
  id: number;
  fanId: number | null;
  pageId: number | null;
  sourceRef: string;
  /** Hub has no picture of `sourceRef` yet and has not failed at it within the day: its bytes are wanted. */
  wanted: boolean;
}

const seconds = (ms: number) => sql`make_interval(secs => ${ms / 1000})`;
const untried = (row: "a" | "avatars") => {
  const at = row === "a" ? sql`a.tried_at` : sql`avatars.tried_at`;
  return sql`(${at} is null or ${at} < clock_timestamp() - ${seconds(AVATAR_RETRY_MS)})`;
};

/**
 * What the platform shows now. An older answer changes nothing; a new picture drops the bytes of the previous one and
 * its failure, and the picture Hub shows stays until the new one is encoded. Returns the rows the answer holds for; an
 * outdated one is not among them.
 */
export async function observeAvatars(db: Database, observations: readonly AvatarObservation[]): Promise<ObservedAvatar[]> {
  return [
    ...await observe(db, "fan_id", observations.flatMap((one) => (one.fanId === undefined ? [] : [{ ...one, owner: one.fanId }]))),
    ...await observe(db, "page_id", observations.flatMap((one) => (one.pageId === undefined ? [] : [{ ...one, owner: one.pageId }]))),
  ];
}

export async function observeAvatar(db: Database, observation: AvatarObservation): Promise<ObservedAvatar | null> {
  return (await observeAvatars(db, [observation]))[0] ?? null;
}

async function observe(
  db: Database, column: "fan_id" | "page_id", observations: readonly { owner: number; sourceRef: string; observedAt: Date }[],
): Promise<ObservedAvatar[]> {
  if (observations.length === 0) return [];
  const newest = new Map<number, (typeof observations)[number]>();
  for (const one of observations) {
    const kept = newest.get(one.owner);
    if (kept === undefined || kept.observedAt <= one.observedAt) newest.set(one.owner, one);
  }
  const rows = [...newest.values()].map((one) => ({ owner: one.owner, ref: one.sourceRef, at: one.observedAt.toISOString() }));
  const owner = sql.identifier(column);
  // In the owners' order: two pages' answers may name the same fans.
  const result = await db.execute<{ id: string; fan: string | null; page: string | null; ref: string; wanted: boolean }>(sql`
    insert into avatars (${owner}, source_ref, observed_at)
    select o.owner, o.ref, o.at from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) as o(owner bigint, ref text, at timestamptz)
    order by o.owner
    on conflict (${owner}) do update set
      source_ref = excluded.source_ref,
      observed_at = excluded.observed_at,
      raw = case when avatars.source_ref = excluded.source_ref then avatars.raw end,
      tried_at = case when avatars.source_ref = excluded.source_ref then avatars.tried_at end
    where avatars.observed_at <= excluded.observed_at
    returning id::text as id, fan_id::text as fan, page_id::text as page, source_ref as ref,
      (raw is null and image_ref is distinct from source_ref and ${untried("avatars")}) as wanted`);
  return result.rows.map((row) => ({
    id: Number(row.id), fanId: row.fan === null ? null : Number(row.fan), pageId: row.page === null ? null : Number(row.page),
    sourceRef: row.ref, wanted: row.wanted,
  }));
}

/** The platform's full profile says there is no picture: the row goes. An account an answer leaves out says nothing and
 * never comes here. A picture seen after that answer stays. */
export async function clearAvatars(db: Database, owners: readonly (AvatarOwner & { observedAt: Date })[]): Promise<number> {
  if (owners.length === 0) return 0;
  const rows = owners.map((one) => ({ fan: one.fanId ?? null, page: one.pageId ?? null, at: one.observedAt.toISOString() }));
  const result = await db.execute(sql`
    delete from avatars a using jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) as o(fan bigint, page bigint, at timestamptz)
     where (a.fan_id = o.fan or a.page_id = o.page) and a.observed_at <= o.at`);
  return result.rowCount ?? 0;
}

export async function clearAvatar(db: Database, owner: AvatarOwner & { observedAt: Date }): Promise<boolean> {
  return await clearAvatars(db, [owner]) > 0;
}

/** `gone` — the row left, or the platform shows another picture by now; `known` — another page's sync brought it first. */
export type StoredRawAvatar = "stored" | "known" | "gone";

/** The bytes a page's sync fetched, only of the picture still asked for. */
export async function storeRawAvatar(db: Database, input: { id: number; sourceRef: string; bytes: Buffer }): Promise<StoredRawAvatar> {
  if (input.bytes.length === 0 || input.bytes.length > AVATAR_RAW_MAX_BYTES) throw new Error("An avatar's bytes are empty or over the cap");
  const result = await db.execute<{ stored: boolean }>(sql`
    update avatars a set
      raw = case when a.image_ref is distinct from a.source_ref then ${input.bytes}::bytea end,
      tried_at = null
     where a.id = ${input.id} and a.source_ref = ${input.sourceRef}
    returning a.raw is not null as stored`);
  const row = result.rows[0];
  if (row === undefined) return "gone";
  return row.stored ? "stored" : "known";
}

export interface WaitingAvatar {
  id: number;
  sourceRef: string;
  /** A Fansly picture's bytes; null — an OnlyFans one, to be downloaded. */
  raw: Buffer | null;
  /** The OnlyFans page whose exit the download goes through; null — none of the owner's pages is in work. */
  egressPageId: number | null;
}

/**
 * The next picture to encode, the first of those that wait: Fansly bytes that came, or an OnlyFans address. It is marked
 * as tried at once, so a picture that brings the process down is not the first thing the next one takes. A Fansly
 * picture with no bytes waits for its page's sync, which alone may ask for it.
 */
export async function claimWaitingAvatar(db: Database): Promise<WaitingAvatar | null> {
  const result = await db.execute<{ id: string; ref: string; raw: Buffer | null; egress: string | null }>(sql`
    with next as materialized (
      select a.id from avatars a
       where (a.raw is not null or a.image_ref is distinct from a.source_ref)
         and (a.raw is not null or a.source_ref like 'https://%')
         and ${untried("a")}
       order by a.id limit 1
       for update skip locked
    )
    update avatars a set tried_at = clock_timestamp() from next where a.id = next.id
    returning a.id::text as id, a.source_ref as ref, a.raw, (
      select p.id from pages p
       where p.platform = 'onlyfans' and p.status = 'active' and p.deleted_at is null
         and (p.id = a.page_id or exists (select from page_fans pf where pf.platform_account_id = p.id and pf.fan_id = a.fan_id))
       order by p.id limit 1
    )::text as egress`);
  const row = result.rows[0];
  return row === undefined ? null
    : { id: Number(row.id), sourceRef: row.ref, raw: row.raw, egressPageId: row.egress === null ? null : Number(row.egress) };
}

/** The picture made of `sourceRef`, unless the platform shows another by now. The same bytes keep their key: no browser asks
 * again and no row of Workboard is made anew. Returns the key it is shown by, or null. */
export async function completeAvatar(
  db: Database, input: { id: number; sourceRef: string; image: Buffer; sha256: string; newKey: string },
): Promise<string | null> {
  const result = await db.execute<{ key: string }>(sql`
    update avatars a set
      image = ${input.image}::bytea, image_ref = a.source_ref, image_sha256 = ${input.sha256}::text,
      key = case when a.image_sha256 = ${input.sha256}::text then a.key else ${input.newKey}::text end,
      raw = null, tried_at = null
     where a.id = ${input.id} and a.source_ref = ${input.sourceRef}
    returning a.key`);
  return result.rows[0]?.key ?? null;
}

/** No picture came out of it: the bytes go, and the next try is a day away. */
export async function failAvatar(db: Database, input: { id: number; sourceRef: string }): Promise<void> {
  await db.execute(sql`update avatars set raw = null, tried_at = clock_timestamp() where id = ${input.id} and source_ref = ${input.sourceRef}`);
}

/** The bytes of a try that never ended (the process went down in the middle of it). */
export async function sweepRawAvatars(db: Database): Promise<number> {
  const result = await db.execute(sql`
    update avatars set raw = null
     where raw is not null and tried_at < clock_timestamp() - ${seconds(RAW_TTL_MS)}`);
  return result.rowCount ?? 0;
}

export interface AvatarByKey {
  fanId: number | null;
  pageId: number | null;
  image: Buffer;
}

export async function findAvatarByKey(db: Database, key: string): Promise<AvatarByKey | null> {
  const result = await db.execute<{ fan: string | null; page: string | null; image: Buffer }>(sql`
    select fan_id::text as fan, page_id::text as page, image from avatars where key = ${key}`);
  const row = result.rows[0];
  return row === undefined ? null
    : { fanId: row.fan === null ? null : Number(row.fan), pageId: row.page === null ? null : Number(row.page), image: row.image };
}

/** Whether the fan is a fan of any of these pages. */
export async function fanIsOnPages(db: Database, fanId: number, pageIds: readonly number[]): Promise<boolean> {
  if (pageIds.length === 0) return false;
  const result = await db.execute<{ found: boolean }>(sql`
    select exists (select 1 from page_fans where fan_id = ${fanId} and platform_account_id = any(${sql.param([...pageIds])}::bigint[])) as found`);
  return result.rows[0]?.found === true;
}
