import { sql, type SQL } from "drizzle-orm";

import {
  fillOnlyfansJoinDays,
  listOnlyfansRegistrationAnchors,
  readOnlyfansJoinDayCandidates,
  type Database,
} from "@agency_hub_core/db";

import type { AppContext } from "../bootstrap.ts";
import { capturePayloadResponse, parseOfapiJsonBytes } from "./ofapi-capture-contract.ts";
import { asRecord } from "./ofapi-payloads.ts";
import {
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
 * The archive, each read in bounded steps up to where it stood when the run began:
 * - `sync_raw_payloads` (`dm_conversations`, `ofapi_users_list`): ONE walk of the table by its key, a span of ids at a
 *   time, the live OnlyFans pages' rows only;
 * - the journal (`observations`) of the same answers and the gateway's captured ones
 *   (`ofapi.interactive_response.v1`, `ofapi.collection_read_response.v1`, their path filtered in SQL: `/chats`,
 *   `/users/list`, `/users/<id or name>`): by kind, a week of `received_at` at a time, the live pages' rows only;
 * - the `subscriptions.expired` webhooks of every OFAPI account a live page ever had (`ofapi_account_bindings`), or
 *   of the page itself, a span of ids at a time.
 * The journaled answers are cut down in SQL to each user object's own id and `joinDate` (nothing else leaves the
 * database); each date stays bound to the user object it sits on (services/onlyfans-registration.ts
 * `joinDateOfOfapiUser`), never found by a walk of the envelope. A body that is missing or not JSON is counted.
 *
 * Dropped: a page's own account, an account two answers disagree about (counted), a fan of a test page (0414), a fan
 * an erasure was run for (by id or username, finished or not: fail-closed; the write checks it again itself). Before
 * it writes, the known days with the new ones must grow with the numbers as the estimate requires (the watch's rule):
 * otherwise it refuses, and a dry-run says it would. A dry-run by default; prints counts only, never a fan's number or
 * name, and a failure names only its step and the database's error code (repositories' errors carry the bound values).
 */

const GATEWAY_KINDS = ["ofapi.interactive_response.v1", "ofapi.collection_read_response.v1"] as const;
const JOURNAL_KINDS = ["dm_conversations", "ofapi_users_list"] as const;
const RAW_ENDPOINTS = ["dm_conversations", "ofapi_users_list"] as const;
const GATEWAY_PATH = "^/acct_[^/]+/(chats|users/[^/]+)$";
const DEFAULT_CHUNK = 200;
/** A gateway answer keeps its whole body: fewer of them a read. */
const GATEWAY_CHUNK = 50;
const ID_SPAN = 20_000;
const WINDOW_MS = 7 * 86_400_000;
const WRITE_CHUNK = 500;
const CANDIDATE_CHUNK = 1000;
const DAY_MS = 86_400_000;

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

/** The JSON body of a captured gateway answer: `undefined` for an answer that is no 2xx, null for one not readable. */
function gatewayBody(payload: unknown): unknown {
  const response = asRecord(asRecord(payload)?.response);
  if (response === null) return null;
  if (typeof response.status === "number" && (response.status < 200 || response.status >= 300)) return undefined;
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
 * Null for an answer that cannot be read (its body, or its path's encoding).
 */
export function joinDatesFromGatewayCapture(payload: unknown, now: Date): Found[] | null {
  const pathname = asRecord(asRecord(payload)?.request)?.pathname;
  if (typeof pathname !== "string") return null;
  const segments = pathname.split("/").filter((segment) => segment.length > 0);
  if (segments.length < 2 || !segments[0]!.startsWith("acct_")) return [];
  const isChats = segments.length === 2 && segments[1] === "chats";
  const isUsersList = segments.length === 3 && segments[1] === "users" && segments[2] === "list";
  const isUser = segments.length === 3 && segments[1] === "users" && !isUsersList;
  if (!isChats && !isUsersList && !isUser) return [];
  let asked: string | null = null;
  if (isUser) {
    try {
      asked = decodeURIComponent(segments[2]!);
    } catch {
      return null;
    }
  }
  const raw = gatewayBody(payload);
  if (raw === undefined) return [];
  const body = asRecord(raw);
  if (body === null) return null;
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
  const username = typeof profile.username === "string" ? profile.username.toLowerCase() : null;
  return asked === found.platformUserId || asked!.toLowerCase() === username ? [found] : [];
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

// ── Failures: the step and the database's code, nothing of its message ──────

/** A failed step of the backfill. Carries no cause: a repository's error message holds the query's bound values. */
export class OnlyfansRegistrationBackfillError extends Error {
  constructor(readonly stage: string, readonly sqlState: string | null) {
    super(`OnlyFans registration backfill failed at ${stage}${sqlState === null ? "" : ` (SQLSTATE ${sqlState})`}`);
    this.name = "OnlyfansRegistrationBackfillError";
  }
}

/** The SQLSTATE an error (or one of its causes) carries; null without one. */
function sqlStateOf(error: unknown): string | null {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current !== null && typeof current === "object"; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

/** Runs one step; its failure becomes the step's name and the database's code, and nothing else. */
export async function atBackfillStage<T>(stage: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw new OnlyfansRegistrationBackfillError(stage, sqlStateOf(error));
  }
}

/** What the console prints of a failure: the step and the code only. */
export function formatOnlyfansRegistrationBackfillError(error: unknown): string {
  if (error instanceof OnlyfansRegistrationBackfillError) {
    return `${error.message}; the database's message is not printed (it may hold fans' numbers)`;
  }
  const name = error instanceof Error ? error.name : typeof error;
  const state = sqlStateOf(error);
  return `OnlyFans registration backfill failed (${name}${state === null ? "" : `, SQLSTATE ${state}`})`;
}

// ── The run ─────────────────────────────────────────────────────────────────

export interface OnlyfansRegistrationBackfillSummary {
  apply: boolean;
  /** Rows read per source, and bodies missing or not readable. */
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
  /** Why the write is refused (a dry-run: would be); null when it is not. */
  orderRefusal: string | null;
  /** The write was refused: `--apply` with `orderRefusal`. */
  refused: boolean;
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let start = 0; start < items.length; start += size) out.push(items.slice(start, start + size));
  return out;
}

const bigints = (values: readonly number[]) => sql`${sql.param([...values])}::bigint[]`;
const texts = (values: readonly string[]) => sql`${sql.param([...values])}::text[]`;

/** An answer cut down to what the readers bind: each chats item's fan id and day, each profile's id and day. */
function journaledProjection(body: SQL, endpoint: SQL): SQL {
  return sql`case ${endpoint}
    when 'dm_conversations' then jsonb_build_object('items', coalesce((
      select jsonb_agg(jsonb_build_object('fan', jsonb_build_object('id', i->'fan'->'id', 'joinDate', i->'fan'->'joinDate')))
      from jsonb_array_elements(case when jsonb_typeof(${body}->'items') = 'array' then ${body}->'items' else '[]'::jsonb end) i
      where jsonb_typeof(i->'fan') = 'object'), '[]'::jsonb))
    else jsonb_build_object('userIds', ${body}->'userIds', 'body', jsonb_build_object('data', coalesce((
      select jsonb_object_agg(kv.key, jsonb_build_object('id', kv.value->'id', 'joinDate', kv.value->'joinDate'))
      from jsonb_each(case when jsonb_typeof(${body}->'body'->'data') = 'object' then ${body}->'body'->'data' else '{}'::jsonb end) kv
      where jsonb_typeof(kv.value) = 'object'), '{}'::jsonb)))
  end`;
}

type BodyRow = { id: string | number; body: unknown; missing: boolean };

/** `sync_raw_payloads`, once, by key: a span of ids at a time up to the newest when the run began. */
async function readRawPayloads(
  db: Database,
  input: { pageIds: readonly number[]; chunk: number },
  onRow: (endpoint: string, row: BodyRow) => void,
): Promise<void> {
  if (input.pageIds.length === 0) return;
  const bounds = await db.execute<{ low: string | number | null; high: string | number | null }>(sql`
    select min(id) as low, max(id) as high from sync_raw_payloads
  `);
  const high = Number(bounds.rows[0]?.high ?? 0);
  let cursor = Number(bounds.rows[0]?.low ?? 1) - 1;
  while (cursor < high) {
    const spanEnd = Math.min(high, cursor + ID_SPAN);
    // The jsonb body only, on purpose: OFAPI kinds are never written as
    // `hot_zstd` (0458) — the compressed tier's writer takes an explicit list of
    // Fansly pull kinds — and a native writer that dedups onto a compressed
    // object gives it a jsonb body (capture-payloads.ts, bodyMatches). A kind
    // read here must never join that writer's list.
    const result: { rows: Array<BodyRow & { endpoint: string }> } = await db.execute<BodyRow & { endpoint: string }>(sql`
      select r.id, r.endpoint, x.body is null as missing, ${journaledProjection(sql`x.body`, sql`r.endpoint`)} as body
      from sync_raw_payloads r
      left join capture_json_hot_bodies b on b.bucket_month = r.payload_bucket_month and b.object_id = r.payload_object_id
      cross join lateral (select coalesce(r.response_payload, b.body) as body) x
      where r.id > ${cursor} and r.id <= ${spanEnd}
        and r.page_id = any(${bigints(input.pageIds)}) and r.endpoint = any(${texts(RAW_ENDPOINTS)})
      order by r.id
      limit ${input.chunk}
    `);
    for (const row of result.rows) onRow(`raw:${row.endpoint}`, row);
    cursor = result.rows.length < input.chunk ? spanEnd : Number(result.rows.at(-1)!.id);
  }
}

/** One kind of the journal, a week of `received_at` at a time up to when the run began, the live pages' rows only. */
async function readObservations(
  db: Database,
  input: { kind: string; pageIds: readonly number[]; chunk: number; until: Date; gateway: boolean },
  onRow: (row: BodyRow) => void,
): Promise<void> {
  if (input.pageIds.length === 0) return;
  const first = await db.execute<{ at: Date | string | null }>(sql`
    select min(received_at) as at from observations where kind = ${input.kind}
  `);
  const start = first.rows[0]?.at;
  if (start === null || start === undefined) return;
  const body = input.gateway
    ? sql`jsonb_build_object('request', jsonb_build_object('pathname', x.payload->'request'->'pathname'),
        'response', jsonb_build_object('status', x.payload->'response'->'status', 'body', x.payload->'response'->'body',
          'bodyEncoding', x.payload->'response'->'bodyEncoding'))`
    : journaledProjection(sql`x.payload`, sql`${input.kind}::text`);
  const filter = input.gateway
    ? sql`and coalesce(x.payload->'request'->>'pathname', '') ~ ${GATEWAY_PATH}`
    : sql`and o.platform = 'onlyfans'`;
  for (let from = new Date(start).getTime(); from <= input.until.getTime(); from += WINDOW_MS) {
    const windowFrom = new Date(from);
    const windowTo = new Date(Math.min(from + WINDOW_MS, input.until.getTime() + 1));
    let afterAt: string | null = null;
    let afterId = 0;
    for (;;) {
      const cursor: SQL = afterAt === null ? sql`true` : sql`(o.received_at, o.id) > (${afterAt}::timestamptz, ${afterId})`;
      // jsonb bodies only — see the note in the raw-payload reader above: no
      // OFAPI kind may ever be written as `hot_zstd`.
      const result: { rows: Array<BodyRow & { received_at: string }> } = await db.execute<BodyRow & { received_at: string }>(sql`
        select o.id, o.received_at::text as received_at, x.payload is null as missing, ${body} as body
        from observations o
        left join capture_json_hot_bodies b on b.bucket_month = o.payload_bucket_month and b.object_id = o.payload_object_id
        cross join lateral (select coalesce(o.payload, b.body) as payload) x
        where o.kind = ${input.kind} and o.received_at >= ${windowFrom} and o.received_at < ${windowTo}
          and o.account_id = any(${bigints(input.pageIds)}) and ${cursor}
          ${filter}
        order by o.received_at, o.id
        limit ${input.chunk}
      `);
      for (const row of result.rows) onRow(row);
      if (result.rows.length < input.chunk) break;
      const last: BodyRow & { received_at: string } = result.rows.at(-1)!;
      afterAt = last.received_at;
      afterId = Number(last.id);
    }
  }
}

/** The `subscriptions.expired` webhooks of these accounts or pages, a span of ids at a time, cut to `payload.user`. */
async function readExpiredWebhooks(
  db: Database,
  input: { ofapiAccountIds: readonly string[]; pageIds: readonly number[] },
  onRow: (envelope: unknown) => void,
): Promise<void> {
  const bounds = await db.execute<{ low: string | number | null; high: string | number | null }>(sql`
    select min(id) as low, max(id) as high from ofapi_webhook_events
  `);
  const high = Number(bounds.rows[0]?.high ?? 0);
  for (let after = Number(bounds.rows[0]?.low ?? 1) - 1; after < high; after += ID_SPAN) {
    const result = await db.execute<{ envelope: unknown }>(sql`
      select jsonb_build_object('event', event_type, 'payload', jsonb_build_object('user', jsonb_build_object(
        'id', payload->'payload'->'user'->'id', 'joinDate', payload->'payload'->'user'->'joinDate'))) as envelope
      from ofapi_webhook_events
      where id > ${after} and id <= ${Math.min(high, after + ID_SPAN)} and event_type = 'subscriptions.expired'
        and (ofapi_account_id = any(${texts(input.ofapiAccountIds)}) or platform_account_id = any(${bigints(input.pageIds)}))
    `);
    for (const row of result.rows) onRow(row.envelope);
  }
}

export async function runOnlyfansRegistrationBackfill(
  app: Pick<AppContext, "db">,
  options: { apply: boolean; chunk?: number },
  now: Date = new Date(),
): Promise<OnlyfansRegistrationBackfillSummary> {
  const chunk = Math.max(10, Math.min(options.chunk ?? DEFAULT_CHUNK, 2000));
  const pages = await atBackfillStage("pages", () => app.db.execute<{
    id: string | number; external_page_id: string | null; is_test: boolean; accounts: string[] | null;
  }>(sql`
    select p.id, p.external_page_id, m.is_test,
      array(select account from (
        select p.ofapi_account_id as account
        union select b.account_id from ofapi_account_bindings b where b.page_id = p.id
      ) bound where account is not null) as accounts
    from pages p join models m on m.id = p.model_id where p.platform = 'onlyfans'
  `));
  const livePages = pages.rows.filter((page) => !page.is_test);
  const livePageIds = livePages.map((page) => Number(page.id));
  // Every OFAPI account a live page ever had: its webhooks keep the account they came through.
  const liveOfapiAccounts = [...new Set(livePages.flatMap((page) => page.accounts ?? []))];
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
  const fromJournal = (source: string, row: BodyRow) => {
    if (row.missing) return take(source, null);
    return take(source, source.endsWith("dm_conversations")
      ? joinDatesFromChatsItems(asRecord(row.body)?.items, now)
      : joinDatesFromJournaledUsersList(row.body, now));
  };

  await atBackfillStage("sync_raw_payloads", () => readRawPayloads(app.db, { pageIds: livePageIds, chunk }, fromJournal));
  for (const kind of JOURNAL_KINDS) {
    await atBackfillStage(`observations ${kind}`, () => readObservations(
      app.db, { kind, pageIds: livePageIds, chunk, until: now, gateway: false }, (row) => fromJournal(`journal:${kind}`, row),
    ));
  }
  for (const kind of GATEWAY_KINDS) {
    await atBackfillStage(`observations ${kind}`, () => readObservations(
      app.db, { kind, pageIds: livePageIds, chunk: Math.min(chunk, GATEWAY_CHUNK), until: now, gateway: true },
      (row) => take(`journal:${kind}`, row.missing ? null : joinDatesFromGatewayCapture(row.body, now)),
    ));
  }
  await atBackfillStage("ofapi_webhook_events", () => readExpiredWebhooks(
    app.db, { ofapiAccountIds: liveOfapiAccounts, pageIds: livePageIds },
    (envelope) => take("webhook:subscriptions.expired", joinDatesFromWebhookEnvelope(envelope, now)),
  ));

  const found = collector.consistent();
  let noRow = 0;
  let erased = 0;
  let testRealm = 0;
  let sameStored = 0;
  let differentStored = 0;
  const toWrite: Found[] = [];
  for (const part of chunks([...found.keys()], CANDIDATE_CHUNK)) {
    const candidates = await atBackfillStage("fans", () => readOnlyfansJoinDayCandidates(app.db, part));
    noRow += part.length - candidates.length;
    for (const candidate of candidates) {
      const day = found.get(candidate.platformUserId)!;
      if (candidate.erased) erased += 1;
      else if (candidate.testRealm) testRealm += 1;
      else if (candidate.createdAtExternal === null) toWrite.push({ platformUserId: candidate.platformUserId, day });
      else if (candidate.createdAtExternal.getTime() === day.getTime()) sameStored += 1;
      else differentStored += 1;
    }
  }

  // The known days with the new ones, as the estimate will read them.
  const combined = new Map<number, number>();
  for (const anchor of await atBackfillStage("anchors", () => listOnlyfansRegistrationAnchors(app.db))) {
    combined.set(Number(anchor.platformUserId), Math.floor(anchor.createdAtExternal.getTime() / DAY_MS));
  }
  for (const one of toWrite) combined.set(Number(one.platformUserId), Math.floor(one.day.getTime() / DAY_MS));
  const uids = [...combined.keys()].sort((left, right) => left - right);
  const order = onlyfansAnchorInversions(uids.map((uid) => combined.get(uid)!));
  const orderRefusal = onlyfansInversionsQuarantine(order.inversions, order.severe)
    ? `the known days with the new ones are out of order (${order.inversions}, ${order.severe} by more than a day)`
    : null;
  const refused = options.apply && orderRefusal !== null;

  let written = 0;
  if (options.apply && !refused) {
    for (const part of chunks(toWrite, WRITE_CHUNK)) {
      written += (await atBackfillStage("write", () => fillOnlyfansJoinDays(app.db, part))).length;
    }
  }

  return {
    apply: options.apply,
    read,
    unreadable,
    told: collector.told,
    accounts: found.size,
    conflicting: collector.conflicting,
    pageOwnAccounts: pageOwnAccounts.size,
    testRealm,
    erased,
    noRow,
    sameStored,
    differentStored,
    toWrite: toWrite.length,
    written,
    inversions: order.inversions,
    severeInversions: order.severe,
    orderRefusal,
    refused,
  };
}

/** The summary for the console: counts only. */
export function formatOnlyfansRegistrationBackfill(summary: OnlyfansRegistrationBackfillSummary): string {
  const reads = Object.entries(summary.read).sort(([left], [right]) => left.localeCompare(right))
    .map(([source, rows]) => `  ${source}: ${rows}`);
  const outcome = summary.refused
    ? `REFUSED: ${summary.orderRefusal}; nothing written`
    : summary.apply
      ? `written: ${summary.written} of ${summary.toWrite}`
      : summary.orderRefusal !== null
        ? `would write: ${summary.toWrite}, but --apply would refuse: ${summary.orderRefusal}`
        : `would write: ${summary.toWrite} (run with --apply)`;
  return [
    `${summary.apply ? "" : "[dry-run] "}OnlyFans registration backfill`,
    "rows read:",
    ...reads,
    `  missing or unreadable bodies: ${summary.unreadable}`,
    `days told: ${summary.told}; accounts: ${summary.accounts}; told two days (skipped): ${summary.conflicting}`,
    `dropped: pages' own accounts ${summary.pageOwnAccounts}, test realm ${summary.testRealm}, erased ${summary.erased}, no row in Hub ${summary.noRow}`,
    `stored already: the same day ${summary.sameStored}, another day (kept) ${summary.differentStored}`,
    `order with the known days: ${summary.inversions} out of order, ${summary.severeInversions} by more than a day`,
    outcome,
  ].join("\n");
}
