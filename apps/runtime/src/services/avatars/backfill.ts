import { sql } from "drizzle-orm";

import type { AppContext } from "../../bootstrap.ts";
import { asRecord, idToString } from "../ofapi-payloads.ts";
import { isCapturePayloadUnavailable, loadObservationPayload } from "../payload-reader.ts";
import { onlyFansProfileAvatar, takeOnlyFansFanAvatars, takeOnlyFansPageAvatar } from "./onlyfans.ts";

// `avatars:backfill-onlyfans`, once after the release: the avatars OnlyFans has named already, so the screens do not
// wait a week for the fans' next account check. The pages' own come from their metadata, the fans' from the journaled
// checks of the last days, the newest answer about a fan alone. Repeated, it changes nothing newer.

const JOURNAL_KIND = "ofapi_users_list";
/** The account check asks about a paying fan once a week. */
const JOURNAL_DAYS = 8;
const CHUNK = 50;

export interface OnlyFansAvatarsBackfill {
  pages: number;
  answers: number;
  unreadable: number;
  fans: number;
  cleared: number;
}

/** The profiles one journaled answer returned, by the id both its key and the profile name. */
export function profilesOfUsersList(payload: unknown): Map<string, Record<string, unknown>> {
  const data = asRecord(asRecord(asRecord(payload)?.body)?.data);
  return new Map(Object.entries(data ?? {}).flatMap(([id, value]) => {
    const profile = asRecord(value);
    return profile !== null && idToString(profile.id) === id ? [[id, profile] as const] : [];
  }));
}

export async function backfillOnlyFansAvatars(app: AppContext, now = new Date()): Promise<OnlyFansAvatarsBackfill> {
  const done: OnlyFansAvatarsBackfill = { pages: 0, answers: 0, unreadable: 0, fans: 0, cleared: 0 };
  const pages = await app.db.execute<{ id: string; avatar: string | null }>(sql`
    select id::text as id, metadata->>'avatarUrl' as avatar from pages
     where platform = 'onlyfans' and status = 'active' and deleted_at is null order by id`);
  for (const page of pages.rows) {
    // Nobody knows when the metadata was right: whatever the roster has named since is newer.
    if (await takeOnlyFansPageAvatar(app.db, { pageId: Number(page.id), avatarUrl: page.avatar, seenAt: new Date(0) })) done.pages += 1;
  }

  const known = new Set<string>();
  let before: { at: string; id: string } | null = null;
  for (;;) {
    const chunk: { rows: { id: string; at: string }[] } = await app.db.execute<{ id: string; at: string }>(sql`
      select o.id::text as id, o.received_at::text as at from observations o
       where o.kind = ${JOURNAL_KIND} and o.platform = 'onlyfans'
         and o.received_at >= ${new Date(now.getTime() - JOURNAL_DAYS * 86_400_000).toISOString()}::timestamptz
         and ${before === null ? sql`true` : sql`(o.received_at, o.id) < (${before.at}::timestamptz, ${before.id}::bigint)`}
       order by o.received_at desc, o.id desc limit ${CHUNK}`);
    for (const { id } of chunk.rows) {
      const answer = await loadObservationPayload(app, Number(id)).catch((error: unknown) => {
        if (isCapturePayloadUnavailable(error)) return null;
        throw error;
      });
      if (answer === null) {
        done.unreadable += 1;
        continue;
      }
      done.answers += 1;
      // An answer that says nothing of a fan's picture leaves the word to the one before it.
      const profiles = [...profilesOfUsersList(answer.payload)].filter(([ref, profile]) => !known.has(ref) && onlyFansProfileAvatar(profile) !== null);
      for (const [ref] of profiles) known.add(ref);
      const fans = await fansOf(app, profiles);
      const taken = await takeOnlyFansFanAvatars(app.db, { fans, answeredAt: answer.receivedAt });
      done.fans += taken.observed;
      done.cleared += taken.cleared;
    }
    if (chunk.rows.length < CHUNK) return done;
    before = chunk.rows.at(-1)!;
  }
}

async function fansOf(app: AppContext, profiles: readonly (readonly [string, Record<string, unknown>])[]) {
  if (profiles.length === 0) return [];
  const byRef = new Map(profiles);
  const result = await app.db.execute<{ id: string; ref: string }>(sql`
    select id::text as id, platform_user_id as ref from fans
     where platform = 'onlyfans' and platform_user_id = any(${sql.param([...byRef.keys()])}::text[])`);
  return result.rows.map(({ id, ref }) => ({ fanId: Number(id), profile: byRef.get(ref)! }));
}
