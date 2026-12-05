import { sql, type SQL } from "drizzle-orm";

import {
  fillOnlyfansJoinDays,
  listOnlyfansRegistrationAnchors,
  readOnlyfansJoinDays,
  type Database,
} from "@agency_hub_core/db";

import type { AppContext } from "../bootstrap.ts";
import { capturePayloadResponse, parseOfapiJsonBytes } from "./ofapi-capture-contract.ts";
import { asRecord } from "./ofapi-payloads.ts";
import {
  isOnlyfansRegistrationUid,
  joinDateOfOfapiUser,
  joinDatesFromUsersList,
  onlyfansAnchorInversions,
  onlyfansInversionsQuarantine,
} from "./onlyfans-registration.ts";

/**
 * «Регистрация» on OnlyFans, the one-off backfill (owner, 2026-12-05): the registration days OnlyFans already told
 * Hub, read back from the archive and written onto the fans Hub has a row of and holds no day for. No platform
 * request, no new row, no fan brought back, never over a stored day, never an estimate.
 *
 * The archive: the chats lists (`dm_conversations`) and the account checks (`ofapi_users_list`), in `sync_raw_payloads`
 * and in the journal (`observations`), the gateway's captured answers (`ofapi.interactive_response.v1`,
 * `ofapi.collection_read_response.v1`: `/chats`, `/users/list`, `/users/<id or name>`) and the `subscriptions.expired`
 * webhooks. Bodies inline or in `capture_json_hot_bodies`; a body that is not JSON is skipped. Each date is bound to
 * the user object it sits on (services/onlyfans-registration.ts `joinDateOfOfapiUser`), never found by a walk of the
 * envelope. Read in chunks by index, never a whole table at once.
 *
 * Dropped: a number no OnlyFans account has (a stand-in's, `999000000001+`), a page's own account, an account two
 * answers disagree about (counted), a fan of a test page (0414), an erased fan (`erasure_log`). Before it writes, the
 * known days with the new ones must grow with the numbers as the estimate requires (the watch's rule): otherwise it
 * refuses. A dry-run by default; prints counts only, never a fan's number or name.
 */

const GATEWAY_KINDS = ["ofapi.interactive_response.v1", "ofapi.collection_read_response.v1"] as const;
const JOURNAL_KINDS = ["dm_conversations", "ofapi_users_list"] as const;
const RAW_ENDPOINTS = ["dm_conversations", "ofapi_users_list"] as const;
const WEBHOOK_ID_SPAN = 20_000;
const WRITE_CHUNK = 500;

type Found = { platformUserId: string; day: Date };

/** The registration days of a chats list's items: each item's `fan`, about itself. */
export function joinDatesFromChatsItems(items: unknown, now: Date): Found[] {
  if (!Array.isArray(items)) return [];
  return items.flatMap((item) => {
    const found = joinDateOfOfapiUser(asRecord(asRecord(item)?.fan), now);
    return found === null ? [] : [found];
  });
}

/** A journaled account check (`{userIds, body}`): profiles under their own key, of the ids asked. */
export function joinDatesFromJournaledUsersList(payload: unknown, now: Date): Found[] {
  const record = asRecord(payload);
  const asked = Array.isArray(record?.userIds) ? record.userIds.filter((id): id is string => typeof id === "string") : null;
  return [...joinDatesFromUsersList(record?.body ?? null, asked, now)].map(([platformUserId, day]) => ({ platformUserId, day }));
}

/** A `subscriptions.expired` webhook envelope: `payload.user`, never the top-level `user_id`. */
export function joinDatesFromWebhookEnvelope(envelope: unknown, now: Date): Found[] {
  const record = asRecord(envelope);
  if (record?.event !== "subscriptions.expired") return [];
  const found = joinDateOfOfapiUser(asRecord(asRecord(record.payload)?.user), now);
  return found === null ? [] : [found];
}

/** The JSON body of a captured gateway answer (2xx only); null for a body that is not JSON. */
function gatewayBody(payload: unknown): unknown {
  const response = asRecord(asRecord(payload)?.response);
  if (response === null) return null;
  if (typeof response.status === "number" && (response.status < 200 || response.status >= 300)) return null;
  if (asRecord(response.body) !== null) return response.body;
  const captured = capturePayloadResponse(payload);
  if (captured !== null) {
    const parsed = parseOfapiJsonBytes(captured.bodyBytes, captured.headers);
    return parsed.validJson ? parsed.body : null;
  }
  if (typeof response.body !== "string") return null;
  try {
    return JSON.parse(response.body) as unknown;
  } catch {
    return null;
  }
}

/**
 * A captured gateway answer, by its request's path: `/<account>/chats` (the items' fans), `/<account>/users/list`
 * (profiles under their own key), `/<account>/users/<id or name>` (the one profile, when it is the one asked for).
 */
export function joinDatesFromGatewayCapture(payload: unknown, now: Date): Found[] {
  const pathname = asRecord(asRecord(payload)?.request)?.pathname;
  if (typeof pathname !== "string") return [];
  const segments = pathname.split("/").filter((segment) => segment.length > 0);
  if (segments.length < 2 || !segments[0]!.startsWith("acct_")) return [];
  const isChats = segments.length === 2 && segments[1] === "chats";
  const isUsersList = segments.length === 3 && segments[1] === "users" && segments[2] === "list";
  const isUser = segments.length === 3 && segments[1] === "users" && !isUsersList;
  if (!isChats && !isUsersList && !isUser) return [];
  const body = asRecord(gatewayBody(payload));
  if (body === null) return [];
  if (isChats) {
    const data = Array.isArray(body.data) ? body.data : asRecord(body.data)?.list;
    return joinDatesFromChatsItems(data, now);
  }
  if (isUsersList) {
    return [...joinDatesFromUsersList(body, null, now)].map(([platformUserId, day]) => ({ platformUserId, day }));
  }
  const profile = asRecord(body.data) ?? body;
  const found = joinDateOfOfapiUser(profile, now);
  if (found === null) return [];
  const asked = decodeURIComponent(segments[2]!);
  const username = typeof profile.username === "string" ? profile.username.toLowerCase() : null;
  return asked === found.platformUserId || asked.toLowerCase() === username ? [found] : [];
}

/** Every day told per account; an account told two different days is dropped and counted. */
export class OnlyfansJoinDateCollector {
  private readonly days = new Map<string, number>();
  private readonly conflicted = new Set<string>();
  told = 0;

  add(found: Found) {
    this.told += 1;
    if (this.conflicted.has(found.platformUserId)) return;
    const day = found.day.getTime();
    const previous = this.days.get(found.platformUserId);
    if (previous === undefined) {
      this.days.set(found.platformUserId, day);
    } else if (previous !== day) {
      this.days.delete(found.platformUserId);
      this.conflicted.add(found.platformUserId);
    }
  }

  get conflicting(): number {
    return this.conflicted.size;
  }

  consistent(): Map<string, Date> {
    return new Map([...this.days].map(([platformUserId, day]) => [platformUserId, new Date(day)]));
  }
}

export interface OnlyfansRegistrationBackfillSummary {
  apply: boolean;
  /** Rows read per source, and bodies that could not be read. */
  read: Record<string, number>;
  unreadable: number;
  /** Days told, accounts with one day, accounts told two days (skipped). */
  told: number;
  accounts: number;
  conflicting: number;
  /** Dropped: a page's own account, a fan of a test page, an erased fan, no row in Hub. */
  pageOwnAccounts: number;
  testRealm: number;
  erased: number;
  noRow: number;
  /** Rows with a day already: the same one, another one (kept). */
  sameStored: number;
  differentStored: number;
  /** Rows to write, and written. */
  toWrite: number;
  written: number;
  /** The known days with the new ones, by account number: out of order, by more than a day. */
  inversions: number;
  severeInversions: number;
  /** Why the write was refused; null when it was not. */
  refused: string | null;
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let start = 0; start < items.length; start += size) out.push(items.slice(start, start + size));
  return out;
}

async function readRawPayloads(
  db: Database,
  input: { pageIds: readonly number[]; chunk: number },
  onRow: (endpoint: string, body: unknown) => void,
): Promise<void> {
  for (const pageId of input.pageIds) {
    for (const endpoint of RAW_ENDPOINTS) {
      let after = 0;
      for (;;) {
        const result = await db.execute<{ id: string | number; body: unknown }>(sql`
          select r.id, coalesce(r.response_payload, b.body) as body
          from sync_raw_payloads r
          left join capture_json_hot_bodies b on b.bucket_month = r.payload_bucket_month and b.object_id = r.payload_object_id
          where r.page_id = ${pageId} and r.endpoint = ${endpoint} and r.id > ${after}
          order by r.id
          limit ${input.chunk}
        `);
        for (const row of result.rows) onRow(`raw:${endpoint}`, row.body);
        if (result.rows.length < input.chunk) break;
        after = Number(result.rows.at(-1)!.id);
      }
    }
  }
}

type ObservationChunkRow = { id: string | number; received_at: string; payload: unknown };

async function readObservations(
  db: Database,
  input: { kinds: readonly string[]; pageIds: readonly number[]; chunk: number; platformOnlyfans: boolean },
  onRow: (kind: string, payload: unknown) => void,
): Promise<void> {
  if (input.pageIds.length === 0) return;
  for (const kind of input.kinds) {
    let afterAt: string | null = null;
    let afterId = 0;
    for (;;) {
      const cursor: SQL = afterAt === null ? sql`true` : sql`(o.received_at, o.id) > (${afterAt}::timestamptz, ${afterId})`;
      const result: { rows: ObservationChunkRow[] } = await db.execute<ObservationChunkRow>(sql`
        select o.id, o.received_at::text as received_at, coalesce(o.payload, b.body) as payload
        from observations o
        left join capture_json_hot_bodies b on b.bucket_month = o.payload_bucket_month and b.object_id = o.payload_object_id
        where o.kind = ${kind} and ${cursor}
          and o.account_id = any(${sql.param([...input.pageIds])}::bigint[])
          and ${input.platformOnlyfans ? sql`o.platform = 'onlyfans'` : sql`true`}
        order by o.received_at, o.id
        limit ${input.chunk}
      `);
      for (const row of result.rows) onRow(`journal:${kind}`, row.payload);
      if (result.rows.length < input.chunk) break;
      const last: ObservationChunkRow = result.rows.at(-1)!;
      afterAt = last.received_at;
      afterId = Number(last.id);
    }
  }
}

async function readExpiredWebhooks(
  db: Database,
  input: { ofapiAccountIds: readonly string[] },
  onRow: (envelope: unknown) => void,
): Promise<void> {
  const top = await db.execute<{ max: string | number | null }>(sql`select max(id) as max from ofapi_webhook_events`);
  const maxId = Number(top.rows[0]?.max ?? 0);
  for (let after = 0; after < maxId; after += WEBHOOK_ID_SPAN) {
    const result = await db.execute<{ payload: unknown }>(sql`
      select payload from ofapi_webhook_events
      where id > ${after} and id <= ${after + WEBHOOK_ID_SPAN} and event_type = 'subscriptions.expired'
        and ofapi_account_id = any(${sql.param([...input.ofapiAccountIds])}::text[])
      order by id
    `);
    for (const row of result.rows) onRow(row.payload);
  }
}

/** The refs of the OnlyFans fans an erasure completed for (`fan:onlyfans:<ref>`: an id or a username). */
async function erasedOnlyfansRefs(db: Database): Promise<string[]> {
  const result = await db.execute<{ ref: string }>(sql`
    select substring(scope_ref from '^fan:onlyfans:(.+)$') as ref from erasure_log
    where scope_type = 'fan' and not dry_run and resolution_kind = 'completed' and scope_ref like 'fan:onlyfans:%'
  `);
  return result.rows.map((row) => row.ref).filter((ref) => ref !== null && ref.length > 0);
}

/** Of these OnlyFans accounts, those linked to a test page (0414). */
async function testRealmUids(db: Database, platformUserIds: readonly string[]): Promise<Set<string>> {
  const out = new Set<string>();
  for (const part of chunks(platformUserIds, 1000)) {
    const result = await db.execute<{ platform_user_id: string }>(sql`
      select f.platform_user_id from fans f
      where f.platform = 'onlyfans' and f.platform_user_id = any(${sql.param(part)}::text[])
        and exists (select 1 from page_fans pf join pages p on p.id = pf.platform_account_id
          join models m on m.id = p.model_id where pf.fan_id = f.id and m.is_test)
    `);
    for (const row of result.rows) out.add(row.platform_user_id);
  }
  return out;
}

export async function runOnlyfansRegistrationBackfill(
  app: Pick<AppContext, "db">,
  options: { apply: boolean; chunk?: number },
  now: Date = new Date(),
): Promise<OnlyfansRegistrationBackfillSummary> {
  const chunk = Math.max(10, Math.min(options.chunk ?? 200, 2000));
  const pages = await app.db.execute<{ id: string | number; external_page_id: string | null; ofapi_account_id: string | null; is_test: boolean }>(sql`
    select p.id, p.external_page_id, p.ofapi_account_id, m.is_test
    from pages p join models m on m.id = p.model_id where p.platform = 'onlyfans'
  `);
  const livePages = pages.rows.filter((page) => !page.is_test);
  const livePageIds = livePages.map((page) => Number(page.id));
  const liveOfapiAccounts = livePages.flatMap((page) => page.ofapi_account_id === null ? [] : [page.ofapi_account_id]);
  // Every page's own account, a test page's too: never a fan.
  const pageAccounts = new Set(pages.rows.flatMap((page) => page.external_page_id === null ? [] : [page.external_page_id]));

  const collector = new OnlyfansJoinDateCollector();
  const read: Record<string, number> = {};
  let unreadable = 0;
  const pageOwnAccounts = new Set<string>();
  const take = (source: string, found: Found[] | null) => {
    read[source] = (read[source] ?? 0) + 1;
    if (found === null) {
      unreadable += 1;
      return;
    }
    for (const one of found) {
      if (pageAccounts.has(one.platformUserId)) pageOwnAccounts.add(one.platformUserId);
      else collector.add(one);
    }
  };
  const fromJournalBody = (source: string, body: unknown) => {
    if (asRecord(body) === null) return take(source, null);
    return take(source, source.endsWith("dm_conversations")
      ? joinDatesFromChatsItems(asRecord(body)!.items, now)
      : joinDatesFromJournaledUsersList(body, now));
  };

  await readRawPayloads(app.db, { pageIds: livePageIds, chunk }, fromJournalBody);
  await readObservations(app.db, { kinds: JOURNAL_KINDS, pageIds: livePageIds, chunk, platformOnlyfans: true }, fromJournalBody);
  await readObservations(app.db, { kinds: GATEWAY_KINDS, pageIds: livePageIds, chunk, platformOnlyfans: false }, (source, payload) => (
    take(source, asRecord(payload) === null ? null : joinDatesFromGatewayCapture(payload, now))
  ));
  if (liveOfapiAccounts.length > 0) {
    await readExpiredWebhooks(app.db, { ofapiAccountIds: liveOfapiAccounts }, (envelope) => (
      take("webhook:subscriptions.expired", asRecord(envelope) === null ? null : joinDatesFromWebhookEnvelope(envelope, now))
    ));
  }

  const found = collector.consistent();
  const accounts = found.size;
  const erasedRefs = await erasedOnlyfansRefs(app.db);
  const erasedIds = new Set(erasedRefs);
  let erased = 0;
  for (const platformUserId of [...found.keys()]) {
    if (!isOnlyfansRegistrationUid(platformUserId) || erasedIds.has(platformUserId)) {
      found.delete(platformUserId);
      erased += 1;
    }
  }
  const testUids = await testRealmUids(app.db, [...found.keys()]);
  for (const platformUserId of testUids) found.delete(platformUserId);

  let noRow = 0;
  let sameStored = 0;
  let differentStored = 0;
  const toWrite: Found[] = [];
  for (const part of chunks([...found.keys()], 1000)) {
    const stored = await readOnlyfansJoinDays(app.db, part);
    for (const platformUserId of part) {
      const day = found.get(platformUserId)!;
      if (!stored.has(platformUserId)) noRow += 1;
      else if (stored.get(platformUserId) === null) toWrite.push({ platformUserId, day });
      else if (stored.get(platformUserId)!.getTime() === day.getTime()) sameStored += 1;
      else differentStored += 1;
    }
  }

  // The known days with the new ones, as the estimate will read them.
  const combined = new Map<number, number>();
  for (const anchor of await listOnlyfansRegistrationAnchors(app.db)) {
    combined.set(Number(anchor.platformUserId), Math.floor(anchor.createdAtExternal.getTime() / 86_400_000));
  }
  for (const one of toWrite) combined.set(Number(one.platformUserId), Math.floor(one.day.getTime() / 86_400_000));
  const uids = [...combined.keys()].sort((left, right) => left - right);
  const order = onlyfansAnchorInversions(uids, uids.map((uid) => combined.get(uid)!));
  const refused = !options.apply ? null
    : onlyfansInversionsQuarantine(order.inversions, order.severe)
      ? `the known days with the new ones are out of order (${order.inversions}, ${order.severe} by more than a day)`
      : null;

  let written = 0;
  if (options.apply && refused === null) {
    for (const part of chunks(toWrite, WRITE_CHUNK)) {
      written += (await fillOnlyfansJoinDays(app.db, part, { skipRefs: erasedRefs })).length;
    }
  }

  return {
    apply: options.apply,
    read,
    unreadable,
    told: collector.told,
    accounts,
    conflicting: collector.conflicting,
    pageOwnAccounts: pageOwnAccounts.size,
    testRealm: testUids.size,
    erased,
    noRow,
    sameStored,
    differentStored,
    toWrite: toWrite.length,
    written,
    inversions: order.inversions,
    severeInversions: order.severe,
    refused,
  };
}

/** The summary for the console: counts only. */
export function formatOnlyfansRegistrationBackfill(summary: OnlyfansRegistrationBackfillSummary): string {
  const reads = Object.entries(summary.read).sort(([left], [right]) => left.localeCompare(right))
    .map(([source, rows]) => `  ${source}: ${rows}`);
  return [
    `${summary.apply ? "" : "[dry-run] "}OnlyFans registration backfill`,
    "rows read:",
    ...reads,
    `  unreadable bodies: ${summary.unreadable}`,
    `days told: ${summary.told}; accounts: ${summary.accounts}; told two days (skipped): ${summary.conflicting}`,
    `dropped: pages' own accounts ${summary.pageOwnAccounts}, test realm ${summary.testRealm}, erased or not an account ${summary.erased}, no row in Hub ${summary.noRow}`,
    `stored already: the same day ${summary.sameStored}, another day (kept) ${summary.differentStored}`,
    `order with the known days: ${summary.inversions} out of order, ${summary.severeInversions} by more than a day`,
    summary.refused !== null
      ? `REFUSED: ${summary.refused}; nothing written`
      : summary.apply ? `written: ${summary.written} of ${summary.toWrite}` : `would write: ${summary.toWrite} (run with --apply)`,
  ].join("\n");
}
