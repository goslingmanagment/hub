import { sql, type SQL } from "drizzle-orm";

import type { Database } from "../client.ts";
import { mirrorCustomsLeadRight, signedInLoginSql } from "./team-roles.ts";

// The people registry (0384–0386; ecosystem plan 2026-11-12, package A): one
// record per person of the agency, with the logins and agent keys that are
// theirs, the pages they work, their schedule slots, their narrow rights,
// their pay terms by model and the agents' proposals about them. Raw SQL: the
// tables are defined by their migrations alone. Nothing here deletes a person,
// a term or a proposal; a link, a working page or a right is taken off by its
// owner's edit (audited by the service).

type Row = Record<string, unknown>;

function date(value: unknown): Date {
  return value instanceof Date ? value : new Date(String(value));
}
function nullableDate(value: unknown): Date | null {
  return value === null || value === undefined ? null : date(value);
}
/** A `date` column as `YYYY-MM-DD` (the driver may hand a Date at local midnight or the text). */
function day(value: unknown): string {
  if (value instanceof Date) {
    const y = value.getFullYear();
    const m = String(value.getMonth() + 1).padStart(2, "0");
    const d = String(value.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }
  return String(value).slice(0, 10);
}
function nullableDay(value: unknown): string | null {
  return value === null || value === undefined ? null : day(value);
}
function nullableNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}
function nullableText(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}
function ids(values: readonly number[]) {
  return sql`${sql.param(values.map(String))}::bigint[]`;
}

export type PersonRowKind = "human" | "agent" | "service";
export type PersonRowRole = "owner" | "team_lead" | "chatter" | "content_manager" | "contractor" | "agent" | "service";
export type PersonRowState = "invited" | "set_up" | "working" | "left";
export type PersonRowOrigin = "owner" | "import" | "proposal";

export interface PersonOnboardingStepRow {
  step: string;
  doneAt: string | null;
  note: string | null;
}
export interface PersonImportNoteRow {
  code: string;
  text: string;
  /** The owner's «Сверено» (ISO); absent or null — not yet. */
  settledAt?: string | null;
  settledByUserId?: number | null;
}

export interface PersonRow {
  id: number;
  code: string;
  displayName: string;
  kind: PersonRowKind;
  role: PersonRowRole;
  state: PersonRowState;
  leftOn: string | null;
  telegramUserId: number | null;
  telegramHandle: string | null;
  reportTag: string | null;
  onboarding: PersonOnboardingStepRow[];
  note: string | null;
  importNotes: PersonImportNoteRow[];
  origin: PersonRowOrigin;
  createdAt: Date;
  updatedAt: Date;
}

const PERSON_COLUMNS = sql`
  p.id, p.code, p.display_name, p.kind, p.role, p.state, p.left_on, p.telegram_user_id, p.telegram_handle, p.report_tag,
  p.onboarding, p.note, p.import_notes, p.origin, p.created_at, p.updated_at`;

function jsonArray<T>(value: unknown): T[] {
  if (Array.isArray(value)) return value as T[];
  if (typeof value === "string") {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  }
  return [];
}

function personOf(row: Row): PersonRow {
  return {
    id: Number(row.id),
    code: String(row.code),
    displayName: String(row.display_name),
    kind: row.kind as PersonRowKind,
    role: row.role as PersonRowRole,
    state: row.state as PersonRowState,
    leftOn: nullableDay(row.left_on),
    telegramUserId: nullableNumber(row.telegram_user_id),
    telegramHandle: nullableText(row.telegram_handle),
    reportTag: nullableText(row.report_tag),
    onboarding: jsonArray<PersonOnboardingStepRow>(row.onboarding),
    note: nullableText(row.note),
    importNotes: jsonArray<PersonImportNoteRow>(row.import_notes),
    origin: row.origin as PersonRowOrigin,
    createdAt: date(row.created_at),
    updatedAt: date(row.updated_at),
  };
}

export async function listPersonRows(db: Database, personIds?: readonly number[]): Promise<PersonRow[]> {
  const where = personIds === undefined ? sql`` : sql`where p.id = any(${ids(personIds)})`;
  const result = await db.execute<Row>(sql`select ${PERSON_COLUMNS} from people p ${where} order by p.display_name, p.code`);
  return result.rows.map(personOf);
}

/** The code and the name of these people, whoever left too. */
export async function listPersonNames(db: Database, personIds: readonly number[]): Promise<Map<number, { code: string; name: string }>> {
  if (personIds.length === 0) return new Map();
  const result = await db.execute<Row>(sql`select id, code, display_name from people where id = any(${sql.param(personIds.map(String))}::bigint[])`);
  return new Map(result.rows.map((row) => [Number(row.id), { code: String(row.code), name: String(row.display_name) }]));
}

/** One person by code; `lock` takes the row for an edit (the order: people → its children). */
export async function findPersonRowByCode(db: Database, code: string, options: { lock?: boolean } = {}): Promise<PersonRow | null> {
  const result = await db.execute<Row>(sql`
    select ${PERSON_COLUMNS} from people p where p.code = ${code} ${options.lock ? sql`for update` : sql``}`);
  const row = result.rows[0];
  return row === undefined ? null : personOf(row);
}

export async function findPersonRowById(db: Database, id: number): Promise<PersonRow | null> {
  const result = await db.execute<Row>(sql`select ${PERSON_COLUMNS} from people p where p.id = ${id}`);
  const row = result.rows[0];
  return row === undefined ? null : personOf(row);
}

/**
 * Whether a Telegram account is the owner's own: a person of the registry whose role is owner, who has not left, holds
 * this Telegram id. No id asked, or an owner the registry gives no Telegram id — false: nothing is the owner's word
 * until the registry says whose account it is.
 */
export async function isOwnerTelegramUser(db: Database, telegramUserId: number): Promise<boolean> {
  if (!Number.isSafeInteger(telegramUserId) || telegramUserId <= 0) return false;
  const result = await db.execute<Row>(sql`
    select 1 from people where role = 'owner' and kind = 'human' and state <> 'left' and telegram_user_id = ${telegramUserId} limit 1`);
  return result.rows.length > 0;
}

/** Only the sale-decision writer accepts the second id. Lock the very same owner through commit. */
export async function saleDecisionOwnerId(db: Database, sender: number, lock = false): Promise<number | null> {
  if (!Number.isSafeInteger(sender) || sender <= 0) return null;
  const result = await db.execute<Row>(sql`
    select id from people where role = 'owner' and kind = 'human' and state <> 'left'
      and (telegram_user_id = ${sender} or sale_telegram_id = ${sender})
    ${lock ? sql`for share` : sql``}`);
  return nullableNumber(result.rows[0]?.id);
}

/** Not part of PersonRow: only the owner's own card may carry this field. */
export async function ownSaleTelegram(db: Database, personId: number, userId: number, lock = false) {
  const result = await db.execute<Row>(sql`
    select p.telegram_user_id, p.sale_telegram_id from people p
      join person_logins l on l.person_id = p.id join users u on u.id = l.user_id
     where p.id = ${personId} and p.role = 'owner' and p.kind = 'human' and p.state <> 'left'
       and p.telegram_user_id is not null and u.id = ${userId} and u.role = 'owner'
       and u.disabled_at is null and u.deleted_at is null
    ${lock ? sql`for update of p for share of l, u` : sql``}`);
  const row = result.rows[0];
  return row ? { primaryId: Number(row.telegram_user_id), userId: nullableNumber(row.sale_telegram_id) } : null;
}

export async function setSaleTelegram(db: Database, personId: number, sender: number | null): Promise<PersonRow> {
  const result = await db.execute<Row>(sql`
    update people as p set sale_telegram_id = ${sender}, updated_at = now() where p.id = ${personId}
    returning ${PERSON_COLUMNS}`);
  return personOf(result.rows[0]!);
}

/** The people any of whose parts changed at or after `since`: the record, a login's row, a key's revocation. */
export async function listPersonRowsChangedSince(db: Database, since: Date): Promise<PersonRow[]> {
  const result = await db.execute<Row>(sql`
    select ${PERSON_COLUMNS}
      from people p
     where p.updated_at >= ${since}
        or exists (select 1 from person_logins l join users u on u.id = l.user_id
                    where l.person_id = p.id and u.updated_at >= ${since})
        or exists (select 1 from person_agent_keys k join agent_keys a on a.id = k.agent_key_id
                    where k.person_id = p.id and a.revoked_at >= ${since})
     order by p.updated_at, p.id`);
  return result.rows.map(personOf);
}

export interface NewPersonRow {
  code: string;
  displayName: string;
  kind: PersonRowKind;
  role: PersonRowRole;
  state: PersonRowState;
  leftOn: string | null;
  telegramUserId: number | null;
  telegramHandle: string | null;
  reportTag: string | null;
  onboarding: PersonOnboardingStepRow[];
  note: string | null;
  importNotes: PersonImportNoteRow[];
  origin: PersonRowOrigin;
  createdByUserId: number | null;
}

export async function insertPersonRow(db: Database, input: NewPersonRow): Promise<PersonRow> {
  const result = await db.execute<Row>(sql`
    insert into people as p (code, display_name, kind, role, state, left_on, telegram_user_id, telegram_handle, report_tag,
                             onboarding, note, import_notes, origin, created_by_user_id)
    values (${input.code}, ${input.displayName}, ${input.kind}, ${input.role}, ${input.state}, ${input.leftOn}::date,
            ${input.telegramUserId}, ${input.telegramHandle}, ${input.reportTag}, ${JSON.stringify(input.onboarding)}::jsonb,
            ${input.note}, ${JSON.stringify(input.importNotes)}::jsonb, ${input.origin}, ${input.createdByUserId})
    returning ${PERSON_COLUMNS}`);
  return personOf(result.rows[0]!);
}

export type PersonRowPatch = Partial<Pick<NewPersonRow,
  "displayName" | "role" | "state" | "leftOn" | "telegramUserId" | "telegramHandle" | "reportTag" | "onboarding" | "note" | "importNotes">>;

/** Writes the given fields and moves `updated_at`; with no field it only moves `updated_at` (a child changed). */
export async function updatePersonRow(db: Database, id: number, patch: PersonRowPatch): Promise<PersonRow> {
  const sets: SQL[] = [sql`updated_at = now()`];
  if (patch.displayName !== undefined) sets.push(sql`display_name = ${patch.displayName}`);
  if (patch.role !== undefined) sets.push(sql`role = ${patch.role}`);
  if (patch.state !== undefined) sets.push(sql`state = ${patch.state}`);
  if (patch.leftOn !== undefined) sets.push(sql`left_on = ${patch.leftOn}::date`);
  if (patch.telegramUserId !== undefined) sets.push(sql`telegram_user_id = ${patch.telegramUserId}`);
  if (patch.telegramHandle !== undefined) sets.push(sql`telegram_handle = ${patch.telegramHandle}`);
  if (patch.reportTag !== undefined) sets.push(sql`report_tag = ${patch.reportTag}`);
  if (patch.onboarding !== undefined) sets.push(sql`onboarding = ${JSON.stringify(patch.onboarding)}::jsonb`);
  if (patch.note !== undefined) sets.push(sql`note = ${patch.note}`);
  if (patch.importNotes !== undefined) sets.push(sql`import_notes = ${JSON.stringify(patch.importNotes)}::jsonb`);
  const result = await db.execute<Row>(sql`
    update people as p set ${sql.join(sets, sql`, `)} where p.id = ${id} returning ${PERSON_COLUMNS}`);
  return personOf(result.rows[0]!);
}

// ── logins and keys ──────────────────────────────────────────────────────────

export interface PersonLoginRow {
  personId: number;
  userId: number;
  username: string;
  role: "owner" | "team_lead" | "chatter" | "content_manager";
  hasPassword: boolean;
  disabledAt: Date | null;
  deletedAt: Date | null;
  updatedAt: Date;
  /** The latest use of the login: a device token's or a web session's, whichever is later; null — never. */
  lastSeenAt: Date | null;
}

/** A login's latest use: its device tokens' last use and its web sessions' last request (live or ended). */
const LAST_SEEN = sql`(select s.seen_at from wb_v_login_seen s where s.user_id = u.id) as last_seen_at`;

/** A person's login without what moves by itself: its last use, its row's time. */
export type PersonLoginStateRow = Omit<PersonLoginRow, "updatedAt" | "lastSeenAt">;

function loginStateOf(row: Row): PersonLoginStateRow {
  return {
    personId: Number(row.person_id ?? 0),
    userId: Number(row.user_id),
    username: String(row.username),
    role: row.role as PersonLoginRow["role"],
    hasPassword: row.has_password === true,
    disabledAt: nullableDate(row.disabled_at),
    deletedAt: nullableDate(row.deleted_at),
  };
}

function loginOf(row: Row): PersonLoginRow {
  return { ...loginStateOf(row), updatedAt: date(row.updated_at), lastSeenAt: nullableDate(row.last_seen_at) };
}

/** The people's logins in `listPersonLoginRows`' order. */
export async function listPersonLoginStates(db: Database, personIds: readonly number[]): Promise<PersonLoginStateRow[]> {
  const result = await db.execute<Row>(sql`
    select l.person_id, u.id as user_id, u.username, u.role, u.has_password, u.disabled_at, u.deleted_at
      from person_logins l join users u on u.id = l.user_id
     where l.person_id = any(${ids(personIds)})
     order by l.person_id, u.id`);
  return result.rows.map(loginStateOf);
}

/** Every Hub login with its role and what stands against signing in with it. */
export async function listLoginStates(db: Database): Promise<Omit<PersonLoginStateRow, "personId">[]> {
  const result = await db.execute<Row>(sql`select id as user_id, username, role, has_password, disabled_at, deleted_at from users order by id`);
  return result.rows.map((row) => {
    const { personId: _nobody, ...login } = loginStateOf(row);
    return login;
  });
}

/** When these people's logins were last used; one never used has no row. */
export async function listPersonLoginsSeen(db: Database, personIds: readonly number[]): Promise<{ userId: number; seenAt: Date }[]> {
  const result = await db.execute<Row>(sql`
    select s.user_id, s.seen_at from person_logins l join wb_v_login_seen s on s.user_id = l.user_id
     where l.person_id = any(${ids(personIds)}) and s.seen_at is not null`);
  return result.rows.map((row) => ({ userId: Number(row.user_id), seenAt: date(row.seen_at) }));
}

export async function listPersonLoginRows(db: Database, personIds?: readonly number[]): Promise<PersonLoginRow[]> {
  const where = personIds === undefined ? sql`` : sql`where l.person_id = any(${ids(personIds)})`;
  const result = await db.execute<Row>(sql`
    select l.person_id, u.id as user_id, u.username, u.role, u.has_password, u.disabled_at,
           u.deleted_at, u.updated_at, ${LAST_SEEN}
      from person_logins l join users u on u.id = l.user_id
      ${where}
     order by l.person_id, u.id`);
  return result.rows.map(loginOf);
}

/** Whose a login is and whether it is open: what the schedule and the sales are computed from (nothing secret, all of it tracked). */
export type PersonLoginLink = Pick<PersonLoginRow, "personId" | "userId" | "disabledAt" | "deletedAt">;

export async function listPersonLoginLinks(db: Database, personIds?: readonly number[]): Promise<PersonLoginLink[]> {
  const where = personIds === undefined ? sql`` : sql`where l.person_id = any(${ids(personIds)})`;
  const result = await db.execute<Row>(sql`
    select l.person_id, u.id as user_id, u.disabled_at, u.deleted_at
      from person_logins l join users u on u.id = l.user_id
      ${where}
     order by l.person_id, u.id`);
  return result.rows.map((row) => ({
    personId: Number(row.person_id), userId: Number(row.user_id), disabledAt: nullableDate(row.disabled_at), deletedAt: nullableDate(row.deleted_at),
  }));
}

/** Hub logins no person holds (person id 0). */
export async function listUnlinkedLoginRows(db: Database): Promise<PersonLoginRow[]> {
  const result = await db.execute<Row>(sql`
    select null::bigint as person_id, u.id as user_id, u.username, u.role, u.has_password,
           u.disabled_at, u.deleted_at, u.updated_at, ${LAST_SEEN}
      from users u
     where not exists (select 1 from person_logins l where l.user_id = u.id)
     order by u.id`);
  return result.rows.map(loginOf);
}

/** Every Hub login with its person (null — no person holds it), person code, display name, and live flag: whose a share of a sale is. */
export async function listLoginPeople(db: Database): Promise<Array<{ userId: number; username: string; personId: number | null; personCode: string | null; displayName: string | null; live: boolean }>> {
  const result = await db.execute<Row>(sql`
    select u.id as user_id, u.username, l.person_id, p.code as person_code, p.display_name,
           (u.deleted_at is null and u.disabled_at is null) as live
      from users u
      left join person_logins l on l.user_id = u.id
      left join people p on p.id = l.person_id
     order by u.id`);
  return result.rows.map((row) => ({
    userId: Number(row.user_id),
    username: String(row.username),
    personId: nullableNumber(row.person_id),
    personCode: row.person_code === null || row.person_code === undefined ? null : String(row.person_code),
    displayName: row.display_name === null || row.display_name === undefined ? null : String(row.display_name),
    live: Boolean(row.live),
  }));
}

/** The person holding a login, if any. */
export async function findPersonIdOfLogin(db: Database, userId: number): Promise<number | null> {
  const result = await db.execute<Row>(sql`select person_id from person_logins where user_id = ${userId}`);
  return nullableNumber(result.rows[0]?.person_id);
}

/**
 * The person behind a login as a service that signs people in through Hub needs it (ContentOps, products plan §4.1):
 * the code, the name, the role and the state in the registry, the models of their working pages (lower-case slugs),
 * and the ids of every page of those models (a content manager's page scope).
 * null — the login is nobody's in the registry.
 */
export interface LoginPersonScope {
  code: string;
  displayName: string;
  role: string;
  state: string;
  modelSlugs: string[];
  modelPageIds: number[];
  /** The person's own working pages: a content manager's plan and publications (plan §11 item 13). */
  workingPageIds: number[];
}

export async function findLoginPersonScope(db: Database, userId: number): Promise<LoginPersonScope | null> {
  const result = await db.execute<Row>(sql`
    select p.code, p.display_name, p.role, p.state,
           coalesce((select array_agg(distinct lower(m.slug) order by lower(m.slug))
                       from person_working_pages w join pages pg on pg.id = w.page_id join models m on m.id = pg.model_id
                      where w.person_id = p.id), '{}') as model_slugs,
           coalesce((select array_agg(distinct all_pages.id order by all_pages.id)
                       from person_working_pages w join pages pg on pg.id = w.page_id
                       join pages all_pages on all_pages.model_id = pg.model_id
                      where w.person_id = p.id), '{}') as model_page_ids,
           coalesce((select array_agg(distinct w.page_id order by w.page_id)
                       from person_working_pages w where w.person_id = p.id), '{}') as working_page_ids
      from person_logins l join people p on p.id = l.person_id
     where l.user_id = ${userId}`);
  const row = result.rows[0];
  if (row === undefined) return null;
  return {
    code: String(row.code),
    displayName: String(row.display_name),
    role: String(row.role),
    state: String(row.state),
    modelSlugs: (row.model_slugs as unknown[]).map(String),
    modelPageIds: (row.model_page_ids as unknown[]).map(Number),
    workingPageIds: (row.working_page_ids as unknown[]).map(Number),
  };
}

export async function insertPersonLogin(db: Database, input: { personId: number; userId: number; linkedByUserId: number | null }) {
  await db.execute(sql`
    insert into person_logins (user_id, person_id, linked_by_user_id) values (${input.userId}, ${input.personId}, ${input.linkedByUserId})`);
}

export async function deletePersonLogin(db: Database, input: { personId: number; userId: number }): Promise<boolean> {
  const result = await db.execute(sql`delete from person_logins where person_id = ${input.personId} and user_id = ${input.userId}`);
  return (result.rowCount ?? 0) > 0;
}

export interface PersonAgentKeyRow {
  personId: number;
  agentKeyId: number;
  name: string;
  expiresAt: Date;
  revokedAt: Date | null;
}

export async function listPersonAgentKeyRows(db: Database, personIds?: readonly number[]): Promise<PersonAgentKeyRow[]> {
  const where = personIds === undefined ? sql`` : sql`where k.person_id = any(${ids(personIds)})`;
  const result = await db.execute<Row>(sql`
    select k.person_id, a.id as agent_key_id, a.name, a.expires_at, a.revoked_at
      from person_agent_keys k join agent_keys a on a.id = k.agent_key_id
      ${where}
     order by k.person_id, a.id`);
  return result.rows.map((row) => ({
    personId: Number(row.person_id),
    agentKeyId: Number(row.agent_key_id),
    name: String(row.name),
    expiresAt: date(row.expires_at),
    revokedAt: nullableDate(row.revoked_at),
  }));
}

export async function findPersonIdOfAgentKey(db: Database, agentKeyId: number): Promise<number | null> {
  const result = await db.execute<Row>(sql`select person_id from person_agent_keys where agent_key_id = ${agentKeyId}`);
  return nullableNumber(result.rows[0]?.person_id);
}

/** Every key of the agent that holds this one, itself included: a key's replacement is the same agent. */
export async function listKeyIdsOfSameAgent(db: Database, agentKeyId: number): Promise<number[]> {
  const result = await db.execute<Row>(sql`
    select other.agent_key_id
      from person_agent_keys mine join person_agent_keys other on other.person_id = mine.person_id
     where mine.agent_key_id = ${agentKeyId}`);
  return [...new Set([agentKeyId, ...result.rows.map((row) => Number(row.agent_key_id))])];
}

/**
 * An agent holds one live key at a time. The services (ledger, TaskIndex, ContentOps) learn from Hub only WHOSE a key
 * is (`agentKeyIntrospect` answers the agent) and give it that agent's rights: a second live key of the same agent,
 * however narrow in Hub, would carry them too. A key no agent holds (a reporter, a mirror) is answered inactive there.
 *
 * The one exception is a REPLACEMENT: a new key issued in place of the agent's live key, so that a key is replaced
 * without downtime. The two are equal — the new key carries the old one's pages and capabilities exactly — and the
 * old one ends by itself AGENT_KEY_REPLACEMENT_GRACE_HOURS later, so the agent's rights are carried by nothing they
 * were not carried by before.
 */
export class AgentHoldsLiveKeyError extends Error {
  constructor(readonly personId: number, readonly liveKeyName: string) {
    super(`The agent already holds a live key «${liveKeyName}»: its pages and capabilities change in place, and a new key is `
      + "issued as its replacement (the old one then works one more day); or revoke it first, or keep this key without an agent");
    this.name = "AgentHoldsLiveKeyError";
  }
}

/** How long a replaced key keeps working: the time to put the new key wherever the old one is installed. */
export const AGENT_KEY_REPLACEMENT_GRACE_HOURS = 24;

/** A link that names the key it replaces, and is not that key's replacement. Carries the rule, never a statement. */
export class AgentKeyReplacementError extends Error {
  constructor(readonly reason: "not_agents_live_key" | "grant_differs", message: string) {
    super(message);
    this.name = "AgentKeyReplacementError";
  }
}

function sameSet(left: readonly string[], right: readonly string[]): boolean {
  const a = new Set(left);
  const b = new Set(right);
  return a.size === b.size && [...a].every((value) => b.has(value));
}

/**
 * Links a key to its agent: the one writer of `person_agent_keys`, whoever links (issuance, the person's card, the
 * CLI, an accepted proposal). Refused with AgentHoldsLiveKeyError while the agent holds another live key (not
 * revoked, not expired); the person's row is locked first, so two links at once cannot both pass.
 *
 * `replacesKeyId` — the link is a replacement of that key, the only way an agent comes to hold two live keys. It
 * must be the agent's ONE live key (a second replacement while the first's old key still lives is refused), and the
 * new key must carry its pages and capabilities exactly (AgentKeyReplacementError otherwise). In the same write the
 * replaced key is marked (`replaced_at`) and its end becomes the grace ahead, never later than it was; from then its
 * end no longer slides on use (`recordAgentKeyUse`). The agent's live keys are locked while this is decided, so
 * neither grant changes under the comparison.
 */
export async function insertPersonAgentKey(
  db: Database,
  input: { personId: number; agentKeyId: number; linkedByUserId: number | null; replacesKeyId?: number },
) {
  await db.execute(sql`select id from people where id = ${input.personId} for update`);
  const live = await db.execute<Row>(sql`
    select k.id, k.name, k.capabilities, k.page_ids::text[] as page_ids
      from person_agent_keys pak join agent_keys k on k.id = pak.agent_key_id
     where pak.person_id = ${input.personId} and pak.agent_key_id <> ${input.agentKeyId}
       and k.revoked_at is null and k.expires_at > now()
     order by k.id
       for update of k`);
  const others = live.rows.map((row) => ({
    id: Number(row.id), name: String(row.name), capabilities: row.capabilities as string[], pageIds: row.page_ids as string[],
  }));
  const replaced = input.replacesKeyId === undefined ? undefined : others.find((key) => key.id === input.replacesKeyId);
  if (input.replacesKeyId !== undefined && replaced === undefined) {
    throw new AgentKeyReplacementError("not_agents_live_key", `Key ${input.replacesKeyId} is not a live key of this agent: there is nothing to replace`);
  }
  const holding = others.find((key) => key.id !== replaced?.id);
  if (holding !== undefined) throw new AgentHoldsLiveKeyError(input.personId, holding.name);
  if (replaced !== undefined) {
    const fresh = await db.execute<Row>(sql`select capabilities, page_ids::text[] as page_ids from agent_keys where id = ${input.agentKeyId}`);
    const mine = fresh.rows[0];
    if (mine === undefined || !sameSet(mine.capabilities as string[], replaced.capabilities) || !sameSet(mine.page_ids as string[], replaced.pageIds)) {
      throw new AgentKeyReplacementError("grant_differs", `A replacement carries the pages and capabilities of «${replaced.name}» exactly`);
    }
    await db.execute(sql`
      update agent_keys
         set replaced_at = now(),
             expires_at = least(expires_at, now() + ${`${AGENT_KEY_REPLACEMENT_GRACE_HOURS} hours`}::interval)
       where id = ${replaced.id}`);
  }
  await db.execute(sql`
    insert into person_agent_keys (agent_key_id, person_id, linked_by_user_id)
    values (${input.agentKeyId}, ${input.personId}, ${input.linkedByUserId})`);
}

/**
 * The other key of a replacement in its grace day: the agent's other live key, when one of the two is marked replaced.
 * The pair is equal until the old one ends, so neither is changed in place meanwhile (the callers refuse). Null — the
 * key is in no replacement: the agent's only live key, no agent's, or beside a key from before the one-key rule.
 */
export async function findReplacementPairKey(db: Database, agentKeyId: number): Promise<{ id: number; name: string } | null> {
  const result = await db.execute<Row>(sql`
    select k.id, k.name
      from person_agent_keys mine
      join agent_keys me on me.id = mine.agent_key_id
      join person_agent_keys pak on pak.person_id = mine.person_id and pak.agent_key_id <> mine.agent_key_id
      join agent_keys k on k.id = pak.agent_key_id
     where mine.agent_key_id = ${agentKeyId}
       and k.revoked_at is null and k.expires_at > now()
       and (k.replaced_at is not null or me.replaced_at is not null)
     order by k.id limit 1`);
  const row = result.rows[0];
  return row === undefined ? null : { id: Number(row.id), name: String(row.name) };
}

export async function deletePersonAgentKey(db: Database, input: { personId: number; agentKeyId: number }): Promise<boolean> {
  const result = await db.execute(sql`
    delete from person_agent_keys where person_id = ${input.personId} and agent_key_id = ${input.agentKeyId}`);
  return (result.rowCount ?? 0) > 0;
}

// ── working pages, schedule, rights ──────────────────────────────────────────

export interface PersonWorkingPageRow {
  personId: number;
  pageId: number;
  position: number;
  label: string;
  platform: "fansly" | "onlyfans" | "telegram";
  modelSlug: string;
  modelName: string;
}

export async function listPersonWorkingPageRows(db: Database, personIds?: readonly number[]): Promise<PersonWorkingPageRow[]> {
  const where = personIds === undefined ? sql`` : sql`where w.person_id = any(${ids(personIds)})`;
  const result = await db.execute<Row>(sql`
    select w.person_id, w.page_id, w.position, pg.label, pg.platform, m.slug as model_slug, m.name as model_name
      from person_working_pages w
      join pages pg on pg.id = w.page_id
      join models m on m.id = pg.model_id
      ${where}
     order by w.person_id, w.position`);
  return result.rows.map((row) => ({
    personId: Number(row.person_id),
    pageId: Number(row.page_id),
    position: Number(row.position),
    label: String(row.label),
    platform: row.platform as PersonWorkingPageRow["platform"],
    modelSlug: String(row.model_slug),
    modelName: String(row.model_name),
  }));
}

/** The working pages of everyone, as ids. */
export async function listPersonWorkingPageIds(db: Database): Promise<Array<Pick<PersonWorkingPageRow, "personId" | "pageId">>> {
  const result = await db.execute<Row>(sql`select person_id, page_id from person_working_pages order by person_id, position`);
  return result.rows.map((row) => ({ personId: Number(row.person_id), pageId: Number(row.page_id) }));
}

/** Use one Moscow day for roster and state changes in the registry writer's transaction. */
export async function setStaffingDay(db: Database, day: string): Promise<void> {
  await db.execute(sql`select set_config('agency_hub.staffing_day', ${day}, true)`);
}

/** Who worked on some of these Moscow days, a row for each stretch of them, both ends in. The state a person has now says nothing of then. */
export async function listWorkingPeople(
  db: Database, days: { from: string; to: string },
): Promise<{ person: PersonRow; fromDay: string; toDay: string | null }[]> {
  const result = await db.execute<Row>(sql`
    select ${PERSON_COLUMNS}, w.from_day::text as from_day, w.to_day::text as to_day
      from people p join person_working_periods w on w.person_id = p.id
     where w.from_day <= ${days.to}::date and (w.to_day is null or w.to_day >= ${days.from}::date)`);
  return result.rows.map((row) => ({
    person: personOf({ ...row, state: "working" }), fromDay: String(row.from_day), toDay: nullableText(row.to_day),
  }));
}

/** The pages they worked on some of these days, the same way. */
export async function listWorkingPages(
  db: Database, personIds: readonly number[], days: { from: string; to: string },
): Promise<{ personId: number; pageId: number; fromDay: string; toDay: string | null }[]> {
  const result = await db.execute<Row>(sql`
    select person_id, page_id, from_day::text as from_day, to_day::text as to_day
      from person_working_page_periods
     where person_id = any(${ids(personIds)}) and from_day <= ${days.to}::date and (to_day is null or to_day >= ${days.from}::date)`);
  return result.rows.map((row) => ({
    personId: Number(row.person_id), pageId: Number(row.page_id), fromDay: String(row.from_day), toDay: nullableText(row.to_day),
  }));
}

/** The person's working pages become exactly `pageIds`, in that order. */
export async function replacePersonWorkingPages(db: Database, personId: number, pageIds: readonly number[]) {
  await db.execute(sql`delete from person_working_pages where person_id = ${personId}`);
  if (pageIds.length === 0) return;
  await db.execute(sql`
    insert into person_working_pages (person_id, page_id, position)
    select ${personId}, page_id, (ordinality - 1)::smallint
      from unnest(${ids(pageIds)}) with ordinality as listed(page_id, ordinality)`);
}

export interface PersonScheduleSlotRow {
  id: number;
  personId: number;
  /** Null — every page of the person. */
  pageId: number | null;
  pageLabel: string | null;
  startMinute: number;
  endMinute: number;
  weekdays: string[] | null;
  validFrom: string | null;
  validTo: string | null;
  /**
   * null — a standing line. `cover` / `off` — a one-day line of an approved swap (0422, a question's «Можно»): the
   * covering person's line on top of their own, and the absent person's «none of my lines runs on this page that day».
   * Only `listPersonDayLineRows` returns them; every standing read leaves them out.
   */
  kind: "cover" | "off" | null;
  /** The swap's question; null — a standing line. */
  questionId: number | null;
}

function slotOf(row: Row): PersonScheduleSlotRow {
  return {
    id: Number(row.id),
    personId: Number(row.person_id),
    pageId: nullableNumber(row.page_id),
    pageLabel: nullableText(row.page_label),
    startMinute: Number(row.start_minute),
    endMinute: Number(row.end_minute),
    weekdays: Array.isArray(row.weekdays) ? (row.weekdays as string[]) : null,
    validFrom: nullableDay(row.valid_from),
    validTo: nullableDay(row.valid_to),
    kind: row.kind === "cover" || row.kind === "off" ? row.kind : null,
    questionId: nullableNumber(row.question_id),
  };
}

const SLOT_COLUMNS = sql`
  s.id, s.person_id, s.page_id, (select pg.label from pages pg where pg.id = s.page_id) as page_label, s.start_minute,
  s.end_minute, s.weekdays, s.valid_from, s.valid_to, s.kind, s.question_id`;

/** The owner edits the original slots. Operational readers share the same intervals with leave
 * removed on every page, by the Moscow date the shift starts. A slot spanning a leave yields two
 * pieces with the original id. Open ends stay unbounded. Approved swaps are separate day lines.
 */
export async function listPersonScheduleSlotRows(
  db: Database, personIds?: readonly number[], mode: "effective" | "standing" = "effective",
): Promise<PersonScheduleSlotRow[]> {
  const who = personIds === undefined ? sql`` : sql`and s.person_id = any(${ids(personIds)})`;
  const source = mode === "standing" ? sql`person_schedule_slots` : sql`(
    select s.id, s.person_id, s.page_id, s.start_minute, s.end_minute, s.weekdays, s.kind, s.question_id,
           lower(piece) as valid_from, upper(piece) - 1 as valid_to
      from person_schedule_slots s
      cross join lateral unnest(
        datemultirange(daterange(s.valid_from, s.valid_to, '[]')) - coalesce((
          select range_agg(daterange(l.starts_on, coalesce(l.return_on, l.ends_on + 1), '[)'))
            from person_schedule_leaves l where l.person_id = s.person_id
        ), '{}'::datemultirange)
      ) as intervals(piece)
     where s.kind is null ${who}
  )`;
  const result = await db.execute<Row>(sql`
    select ${SLOT_COLUMNS}
      from ${source} s
     where s.kind is null ${who}
     order by s.person_id, s.page_id nulls first, s.valid_from nulls first, s.id`);
  return result.rows.map(slotOf);
}

/** Leave days still in effect in the requested interval, including the elapsed part of a shortened leave. */
export async function listScheduleLeaves(db: Database, personIds: readonly number[], from: string, to?: string) {
  const result = await db.execute<Row>(sql`
    select id, person_id, starts_on, coalesce(return_on - 1, ends_on) as ends_on
      from person_schedule_leaves
     where person_id = any(${ids(personIds)}) and starts_on <= coalesce(return_on - 1, ends_on)
       and coalesce(return_on - 1, ends_on) >= ${from}::date
       ${to ? sql`and starts_on <= ${to}::date` : sql``}
     order by starts_on, id`);
  return result.rows.map((r) => ({ id: Number(r.id), personId: Number(r.person_id), from: day(r.starts_on), to: day(r.ends_on) }));
}

/** The caller holds the person's registry and swap locks. Never modify the standing slots. */
export async function writeScheduleLeave(db: Database, personId: number, by: number | null,
  change: { from: string; to: string } | { id: number; returnOn: string }) {
  if ("returnOn" in change) {
    await db.execute(sql`update person_schedule_leaves set return_on = ${change.returnOn}::date, ended_by_user_id = ${by}
      where id = ${change.id} and person_id = ${personId}`);
  } else {
    await db.execute(sql`insert into person_schedule_leaves (person_id, starts_on, ends_on, created_by_user_id)
      values (${personId}, ${change.from}::date, ${change.to}::date, ${by})`);
  }
}

/** The swaps' one-day lines (0422) of the Moscow days `from`..`to` not taken back: who covers and who is off, by day. */
export async function listPersonDayLineRows(db: Database, input: { from: string; to: string }): Promise<PersonScheduleSlotRow[]> {
  const result = await db.execute<Row>(sql`
    select ${SLOT_COLUMNS}
      from person_schedule_slots s
     where s.kind is not null and s.revoked_at is null and s.valid_from between ${input.from}::date and ${input.to}::date
     order by s.valid_from, s.person_id, s.page_id, s.id`);
  return result.rows.map(slotOf);
}

/**
 * The ONE writer of a swap's lines (0422), beside the standing writer below: one line a page of a day, of its question.
 * `cover` — the covering person's slot on top of their own; `off` — none of the absent person's lines runs on the page.
 */
export async function insertPersonDayLine(db: Database, input: {
  personId: number;
  pageId: number;
  kind: "cover" | "off";
  day: string;
  startMinute: number;
  endMinute: number;
  questionId: number;
  createdByUserId: number;
}): Promise<void> {
  await db.execute(sql`
    insert into person_schedule_slots (person_id, page_id, start_minute, end_minute, weekdays, valid_from, valid_to, created_by_user_id, kind, question_id)
    values (${input.personId}, ${input.pageId}, ${input.startMinute}, ${input.endMinute}, null, ${input.day}::date, ${input.day}::date,
            ${input.createdByUserId}, ${input.kind}, ${input.questionId})`);
}

/** Takes a swap's lines back (kept, marked); the number taken back. */
export async function revokePersonDayLines(db: Database, input: { questionId: number; byUserId: number; at: Date }): Promise<number> {
  const result = await db.execute<Row>(sql`
    update person_schedule_slots set revoked_at = ${input.at.toISOString()}::timestamptz, revoked_by_user_id = ${input.byUserId}
     where question_id = ${input.questionId} and kind is not null and revoked_at is null
     returning id`);
  return result.rows.length;
}

export async function insertPersonScheduleSlot(db: Database, input: {
  personId: number;
  pageId: number | null;
  startMinute: number;
  endMinute: number;
  weekdays: readonly string[] | null;
  validFrom: string | null;
  createdByUserId: number | null;
}): Promise<PersonScheduleSlotRow> {
  const weekdays = input.weekdays === null ? sql`null` : sql`${sql.param([...input.weekdays])}::text[]`;
  const result = await db.execute<Row>(sql`
    insert into person_schedule_slots as s (person_id, page_id, start_minute, end_minute, weekdays, valid_from, created_by_user_id)
    values (${input.personId}, ${input.pageId}, ${input.startMinute}, ${input.endMinute}, ${weekdays}, ${input.validFrom}::date,
            ${input.createdByUserId})
    returning ${SLOT_COLUMNS}`);
  return slotOf(result.rows[0]!);
}

/** Ends a slot on `validTo` (its last day). */
export async function endPersonScheduleSlot(db: Database, slotId: number, validTo: string) {
  await db.execute(sql`update person_schedule_slots set valid_to = ${validTo}::date where id = ${slotId}`);
}

/** Rewrites a slot in place (the same first day given again: a correction). */
export async function rewritePersonScheduleSlot(db: Database, slotId: number, input: {
  startMinute: number;
  endMinute: number;
  weekdays: readonly string[] | null;
}) {
  const weekdays = input.weekdays === null ? sql`null` : sql`${sql.param([...input.weekdays])}::text[]`;
  await db.execute(sql`
    update person_schedule_slots set start_minute = ${input.startMinute}, end_minute = ${input.endMinute}, weekdays = ${weekdays}
     where id = ${slotId}`);
}

export interface PersonRightRow {
  personId: number;
  right: "customs_lead" | "records_customs" | "submits_shift" | "sees_own_pay" | "reviews_shift_reports";
  grantedAt: Date;
}

export async function listPersonRightRows(db: Database, personIds?: readonly number[]): Promise<PersonRightRow[]> {
  const where = personIds === undefined ? sql`` : sql`where r.person_id = any(${ids(personIds)})`;
  const result = await db.execute<Row>(sql`
    select r.person_id, r."right", r.granted_at from person_rights r ${where} order by r.person_id, r."right"`);
  return result.rows.map((row) => ({
    personId: Number(row.person_id),
    right: row.right as PersonRightRow["right"],
    grantedAt: date(row.granted_at),
  }));
}

/**
 * The person a login is, for «Мои деньги» (ecosystem package H1): their code (the ledger's slug) and since when their
 * switch «видит свои деньги» is on (null — off). Null — the login is nobody's. Only the login's own person: a login
 * belongs to one person at most (person_logins' key is the user).
 */
export async function findOwnPayPerson(db: Database, userId: number): Promise<{ personId: number; code: string; seesOwnPaySince: Date | null } | null> {
  const result = await db.execute<Row>(sql`
    select p.id, p.code,
      (select r.granted_at from person_rights r where r.person_id = p.id and r."right" = 'sees_own_pay') as sees_since
    from person_logins l join people p on p.id = l.person_id
    where l.user_id = ${userId}`);
  const row = result.rows[0];
  if (!row) return null;
  return { personId: Number(row.id), code: String(row.code), seesOwnPaySince: nullableDate(row.sees_since) };
}

/** The person's rights become exactly `rights`; a right kept keeps its grant time. */
export async function replacePersonRights(db: Database, personId: number, rights: readonly string[], grantedByUserId: number | null) {
  const had = (await db.execute<Row>(sql`
    select 1 from person_rights where person_id = ${personId} and "right" = 'customs_lead'`)).rows.length > 0;
  await db.execute(sql`
    delete from person_rights where person_id = ${personId} and not ("right" = any(${sql.param([...rights])}::text[]))`);
  // «Ведёт кастомы» is mirrored into the team records of every model (0415): this function is the right's one writer.
  // Only a change of the right moves the records: a customs record a lead granted on one model stays.
  if (had !== rights.includes("customs_lead")) await mirrorCustomsLeadRight(db, personId, !had, grantedByUserId);
  if (rights.length === 0) return;
  await db.execute(sql`
    insert into person_rights (person_id, "right", granted_by_user_id)
    select ${personId}, listed, ${grantedByUserId} from unnest(${sql.param([...rights])}::text[]) as listed
    on conflict (person_id, "right") do nothing`);
}

// ── pay terms (money: the owner's only) ──────────────────────────────────────

export interface PersonPayTermRow {
  id: number;
  personId: number;
  modelId: number;
  modelSlug: string;
  modelName: string;
  validFrom: string;
  shareBasisPoints: number;
  fixPerShiftMills: bigint;
  note: string | null;
  updatedAt: Date;
}

function termOf(row: Row): PersonPayTermRow {
  return {
    id: Number(row.id),
    personId: Number(row.person_id),
    modelId: Number(row.model_id),
    modelSlug: String(row.model_slug),
    modelName: String(row.model_name),
    validFrom: day(row.valid_from),
    shareBasisPoints: Number(row.share_basis_points),
    fixPerShiftMills: BigInt(String(row.fix_per_shift_mills)),
    note: nullableText(row.note),
    updatedAt: date(row.updated_at),
  };
}

/** By person, model and first day, oldest first. */
export async function listPersonPayTermRows(db: Database, personIds?: readonly number[]): Promise<PersonPayTermRow[]> {
  const where = personIds === undefined ? sql`` : sql`where t.person_id = any(${ids(personIds)})`;
  const result = await db.execute<Row>(sql`
    select t.id, t.person_id, t.model_id, m.slug as model_slug, m.name as model_name, t.valid_from, t.share_basis_points,
           t.fix_per_shift_mills::text as fix_per_shift_mills, t.note, t.updated_at
      from person_pay_terms t join models m on m.id = t.model_id
      ${where}
     order by t.person_id, m.sort_order, m.slug, t.valid_from`);
  return result.rows.map(termOf);
}

/** Sets the term of a person, model and first day; the same day again rewrites it. Returns the row before, if any. */
export async function upsertPersonPayTerm(db: Database, input: {
  personId: number;
  modelId: number;
  validFrom: string;
  shareBasisPoints: number;
  fixPerShiftMills: bigint;
  note: string | null;
  byUserId: number | null;
}): Promise<{ before: { shareBasisPoints: number; fixPerShiftMills: bigint; note: string | null } | null; id: number }> {
  const prior = await db.execute<Row>(sql`
    select id, share_basis_points, fix_per_shift_mills::text as fix_per_shift_mills, note
      from person_pay_terms
     where person_id = ${input.personId} and model_id = ${input.modelId} and valid_from = ${input.validFrom}::date
     for update`);
  const before = prior.rows[0];
  if (before !== undefined) {
    await db.execute(sql`
      update person_pay_terms
         set share_basis_points = ${input.shareBasisPoints}, fix_per_shift_mills = ${input.fixPerShiftMills.toString()}::bigint,
             note = ${input.note}, updated_at = now(), updated_by_user_id = ${input.byUserId}
       where id = ${Number(before.id)}`);
    return {
      id: Number(before.id),
      before: {
        shareBasisPoints: Number(before.share_basis_points),
        fixPerShiftMills: BigInt(String(before.fix_per_shift_mills)),
        note: nullableText(before.note),
      },
    };
  }
  const inserted = await db.execute<Row>(sql`
    insert into person_pay_terms (person_id, model_id, valid_from, share_basis_points, fix_per_shift_mills, note,
                                  created_by_user_id, updated_by_user_id)
    values (${input.personId}, ${input.modelId}, ${input.validFrom}::date, ${input.shareBasisPoints},
            ${input.fixPerShiftMills.toString()}::bigint, ${input.note}, ${input.byUserId}, ${input.byUserId})
    returning id`);
  return { id: Number(inserted.rows[0]!.id), before: null };
}

// ── proposals ────────────────────────────────────────────────────────────────

export type PersonProposalRowState = "open" | "accepted" | "rejected" | "withdrawn";

export interface PersonProposalRow {
  id: number;
  personId: number | null;
  /** The person's code now, or the proposed new code. */
  personCode: string;
  change: Record<string, unknown>;
  reason: string;
  requestedBy: string | null;
  sourceRef: string | null;
  agentKeyId: number;
  agentKeyName: string;
  state: PersonProposalRowState;
  createdAt: Date;
  decidedAt: Date | null;
  decidedByUserId: number | null;
  decisionNote: string | null;
}

const PROPOSAL_COLUMNS = sql`
  r.id, r.person_id, coalesce(p.code, r.proposed_code) as person_code, r.change, r.reason, r.requested_by, r.source_ref,
  r.agent_key_id, a.name as agent_key_name, r.state, r.created_at, r.decided_at, r.decided_by_user_id, r.decision_note`;

function proposalOf(row: Row): PersonProposalRow {
  const change = typeof row.change === "string" ? JSON.parse(row.change) as Record<string, unknown> : row.change as Record<string, unknown>;
  return {
    id: Number(row.id),
    personId: nullableNumber(row.person_id),
    personCode: String(row.person_code),
    change,
    reason: String(row.reason),
    requestedBy: nullableText(row.requested_by),
    sourceRef: nullableText(row.source_ref),
    agentKeyId: Number(row.agent_key_id),
    agentKeyName: String(row.agent_key_name),
    state: row.state as PersonProposalRowState,
    createdAt: date(row.created_at),
    decidedAt: nullableDate(row.decided_at),
    decidedByUserId: nullableNumber(row.decided_by_user_id),
    decisionNote: nullableText(row.decision_note),
  };
}

export async function insertPersonProposal(db: Database, input: {
  personId: number | null;
  proposedCode: string | null;
  change: Record<string, unknown>;
  reason: string;
  requestedBy: string | null;
  sourceRef: string | null;
  agentKeyId: number;
}): Promise<PersonProposalRow> {
  const inserted = await db.execute<Row>(sql`
    insert into person_proposals (person_id, proposed_code, change, reason, requested_by, source_ref, agent_key_id)
    values (${input.personId}, ${input.proposedCode}, ${JSON.stringify(input.change)}::jsonb, ${input.reason},
            ${input.requestedBy}, ${input.sourceRef}, ${input.agentKeyId})
    returning id`);
  return (await findPersonProposal(db, Number(inserted.rows[0]!.id)))!;
}

export async function findPersonProposal(db: Database, id: number, options: { lock?: boolean } = {}): Promise<PersonProposalRow | null> {
  const result = await db.execute<Row>(sql`
    select ${PROPOSAL_COLUMNS}
      from person_proposals r
      join agent_keys a on a.id = r.agent_key_id
      left join people p on p.id = r.person_id
     where r.id = ${id}
     ${options.lock ? sql`for update of r` : sql``}`);
  const row = result.rows[0];
  return row === undefined ? null : proposalOf(row);
}

/** Newest first. */
export async function listPersonProposalRows(db: Database, filter: {
  personId?: number;
  state?: PersonProposalRowState;
  agentKeyId?: number;
  /** Created or decided at or after. */
  since?: Date;
  limit?: number;
} = {}): Promise<PersonProposalRow[]> {
  const where: SQL[] = [sql`true`];
  if (filter.personId !== undefined) where.push(sql`r.person_id = ${filter.personId}`);
  if (filter.state !== undefined) where.push(sql`r.state = ${filter.state}`);
  if (filter.agentKeyId !== undefined) where.push(sql`r.agent_key_id = ${filter.agentKeyId}`);
  if (filter.since !== undefined) where.push(sql`(r.created_at >= ${filter.since} or r.decided_at >= ${filter.since})`);
  const result = await db.execute<Row>(sql`
    select ${PROPOSAL_COLUMNS}
      from person_proposals r
      join agent_keys a on a.id = r.agent_key_id
      left join people p on p.id = r.person_id
     where ${sql.join(where, sql` and `)}
     order by r.created_at desc, r.id desc
     limit ${filter.limit ?? 500}`);
  return result.rows.map(proposalOf);
}

export async function countOpenPersonProposals(db: Database): Promise<Map<number, number>> {
  const result = await db.execute<Row>(sql`
    select person_id, count(*)::int as n from person_proposals where state = 'open' and person_id is not null group by person_id`);
  return new Map(result.rows.map((row) => [Number(row.person_id), Number(row.n)]));
}

/** Decides an open proposal; false when it was not open. */
export async function decidePersonProposal(db: Database, input: {
  id: number;
  state: "accepted" | "rejected";
  decidedByUserId: number | null;
  note: string | null;
  /** A new person's id, once accepted. */
  personId?: number;
}): Promise<boolean> {
  const result = await db.execute(sql`
    update person_proposals
       set state = ${input.state}, decided_at = now(), decided_by_user_id = ${input.decidedByUserId}, decision_note = ${input.note}
           ${input.personId === undefined ? sql`` : sql`, person_id = ${input.personId}, proposed_code = null`}
     where id = ${input.id} and state = 'open'`);
  return (result.rowCount ?? 0) > 0;
}

// ── the catalogue the registry points at ─────────────────────────────────────

export interface PeopleCatalogPage {
  id: number;
  label: string;
  platform: "fansly" | "onlyfans" | "telegram";
  modelId: number;
  modelSlug: string;
}
export interface PeopleCatalogModel {
  id: number;
  slug: string;
  name: string;
}
export interface PeopleCatalogAgentKey {
  id: number;
  name: string;
  expiresAt: Date;
  revokedAt: Date | null;
}

export async function listPeopleCatalogPages(db: Database): Promise<PeopleCatalogPage[]> {
  const result = await db.execute<Row>(sql`
    select pg.id, pg.label, pg.platform, pg.model_id, m.slug as model_slug
      from pages pg join models m on m.id = pg.model_id
     where pg.status = 'active'
     order by pg.id`);
  return result.rows.map((row) => ({
    id: Number(row.id),
    label: String(row.label),
    platform: row.platform as PeopleCatalogPage["platform"],
    modelId: Number(row.model_id),
    modelSlug: String(row.model_slug),
  }));
}

export async function listPeopleCatalogModels(db: Database): Promise<PeopleCatalogModel[]> {
  const result = await db.execute<Row>(sql`select id, slug, name from models order by sort_order, slug`);
  return result.rows.map((row) => ({ id: Number(row.id), slug: String(row.slug), name: String(row.name) }));
}

export async function listPeopleCatalogAgentKeys(db: Database): Promise<PeopleCatalogAgentKey[]> {
  const result = await db.execute<Row>(sql`select id, name, expires_at, revoked_at from agent_keys order by id`);
  return result.rows.map((row) => ({
    id: Number(row.id),
    name: String(row.name),
    expiresAt: date(row.expires_at),
    revokedAt: nullableDate(row.revoked_at),
  }));
}

/** The registry, not a login's permissions, distinguishes a person from a service using a chatter login. */
export async function activeHumanLoginNames(db: Database, userIds: readonly number[]): Promise<Map<number, string>> {
  if (!userIds.length) return new Map();
  const result = await db.execute<Row>(sql`
    select l.user_id, p.display_name
      from person_logins l join people p on p.id = l.person_id
     where l.user_id = any(${ids(userIds)})
       and p.kind = 'human' and p.state <> 'left'`);
  return new Map(result.rows.map((row) => [Number(row.user_id), String(row.display_name)]));
}

/** Every Hub login with its page access, for the import's comparison. */
export interface PeopleCatalogUser {
  id: number;
  username: string;
  role: "owner" | "team_lead" | "chatter";
  hasPassword: boolean;
  disabledAt: Date | null;
  deletedAt: Date | null;
  pageLabels: string[];
}

export async function listPeopleCatalogUsers(db: Database): Promise<PeopleCatalogUser[]> {
  const result = await db.execute<Row>(sql`
    select u.id, u.username, u.role, u.has_password, u.disabled_at, u.deleted_at,
           coalesce(array_agg(pg.label order by pg.label) filter (where pg.label is not null), '{}') as page_labels
      from users u
      left join user_page_assignments a on a.user_id = u.id
      left join pages pg on pg.id = a.platform_account_id
     group by u.id
     order by u.id`);
  return result.rows.map((row) => ({
    id: Number(row.id),
    username: String(row.username),
    role: row.role as PeopleCatalogUser["role"],
    hasPassword: row.has_password === true,
    disabledAt: nullableDate(row.disabled_at),
    deletedAt: nullableDate(row.deleted_at),
    pageLabels: Array.isArray(row.page_labels) ? (row.page_labels as string[]) : [],
  }));
}

/**
 * The content manager of each page (products plan C4): the login of a person of the content manager's role whose
 * working pages include the page, who has not left and whose login has signed in (`signedInLoginSql`, the one rule of
 * who leads: an invited person never signed in is nobody's box yet) — her product's matters (a post to approve, its
 * outcome) wait for her. Several on one page: the lowest login id. A page with none is not in the map (its matters stay the owner's).
 */
export async function listContentManagerLoginsByPage(db: Database): Promise<Map<string, number>> {
  const result = await db.execute<Row>(sql`
    select pg.label, min(u.id) as user_id
      from people p
      join person_working_pages w on w.person_id = p.id
      join pages pg on pg.id = w.page_id
      join person_logins l on l.person_id = p.id
      join users u on u.id = l.user_id
     where p.role = 'content_manager' and p.state <> 'left'
       and u.role = 'content_manager' and ${signedInLoginSql(sql`u`)}
     group by pg.label`);
  return new Map(result.rows.map((row) => [String(row.label), Number(row.user_id)]));
}
