import { sql, type SQL } from "drizzle-orm";

import { isOwnerLogin } from "./chatter-activity.ts";
import { unbindPendingDeliveriesOfShifts, updateReportDeliveries } from "./sale-claims.ts";
import { STANDING_SALE, sendBeforeSale } from "./sale-facts-cut.ts";
import type { Database } from "../client.ts";

// The shift report as an object of Hub (0400; ecosystem plan 2026-11-12,
// package F): one report per shift row, the person's draft edits saved as
// made, the immutable submitted versions, and «мимо площадки». Raw SQL: the
// tables are the migration's alone. Nothing here writes the old
// `shift_reports` / `shift_report_*` tables (0311, 0318). A version is never
// changed (the database refuses it); a draft's mark is replaced by
// the person's own edit (an empty one stays an empty row); an off-platform line is withdrawn. Nothing is deleted.

type Row = Record<string, unknown>;

const num = (value: unknown) => Number(value);
const nullableNum = (value: unknown) => (value === null || value === undefined ? null : Number(value));
const date = (value: unknown) => (value instanceof Date ? value : new Date(String(value)));
const nullableDate = (value: unknown) => (value === null || value === undefined ? null : date(value));
const text = (value: unknown) => (value === null || value === undefined ? null : String(value));
const ids = (values: readonly number[]) => sql`${sql.param(values.map(String))}::bigint[]`;

function jsonArray<T>(value: unknown): T[] {
  if (Array.isArray(value)) return value as T[];
  if (typeof value === "string") {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  }
  return [];
}

/** A report's `model_comments` (0432): model slug → text; anything that is not a text is dropped. */
export function modelCommentsOf(value: unknown): Record<string, string> {
  const parsed: unknown = typeof value === "string" ? JSON.parse(value) : value;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
  return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

// ── The shift ────────────────────────────────────────────────────────────────

export interface HandinShift {
  id: number;
  userId: number;
  state: "going" | "closed" | "dropped" | "merged";
  startedAt: Date;
  endedAt: Date;
  workedMinutes: number;
  reportDate: string;
  pages: Array<{ pageLabel: string; activeMinutes: number; messages: number; salesFrom: string | null }>;
  pauses: Array<{ from: string; to: string }>;
  mergedInto: number | null;
  /**
   * Read by `findHandinShift(…, { keepOwnReport: true })` only: the row holds a report of its own with a version (a gone
   * shift's report waits for the owner there). Absent — not asked.
   */
  ownReport?: boolean;
}

const SHIFT_COLUMNS = sql`id, user_id, state, started_at, ended_at, worked_minutes, to_char(report_date, 'YYYY-MM-DD') as report_date, pages, pauses, merged_into`;
const SHIFT_SELECT = sql`select ${SHIFT_COLUMNS} from shifts`;

function shiftOf(row: Row): HandinShift {
  return {
    id: num(row.id),
    userId: num(row.user_id),
    state: row.state as HandinShift["state"],
    startedAt: date(row.started_at),
    endedAt: date(row.ended_at),
    workedMinutes: num(row.worked_minutes),
    reportDate: String(row.report_date),
    pages: jsonArray<HandinShift["pages"][number]>(row.pages),
    pauses: jsonArray<HandinShift["pauses"][number]>(row.pauses),
    mergedInto: nullableNum(row.merged_into),
    ...(row.own_report === undefined ? {} : { ownReport: Boolean(row.own_report) }),
  };
}

/**
 * A shift row by id; a merged one resolves to the shift it joined. Null — none. `keepOwnReport`: a dropped or merged row
 * that holds a report of its own with a version is the row itself (its report is read there, never the joined one's);
 * any other resolves as before, so an old link of a merged shift still leads to the shift that remains.
 */
export async function findHandinShift(db: Database, shiftId: number, options: { keepOwnReport?: boolean } = {}): Promise<HandinShift | null> {
  const own = options.keepOwnReport === true
    ? sql`, exists (select 1 from shift_handins h where h.shift_id = shifts.id and h.current_version is not null) as own_report`
    : sql``;
  let found = await db.execute<Row>(sql`select ${SHIFT_COLUMNS} ${own} from shifts where id = ${shiftId}`);
  let shift = found.rows[0] === undefined ? null : shiftOf(found.rows[0]);
  if (shift !== null && shift.ownReport === true && (shift.state === "dropped" || shift.state === "merged")) return shift;
  for (let hops = 0; shift !== null && shift.mergedInto !== null && hops < 10; hops += 1) {
    found = await db.execute<Row>(sql`${SHIFT_SELECT} where id = ${shift.mergedInto}`);
    shift = found.rows[0] === undefined ? null : shiftOf(found.rows[0]);
  }
  return shift;
}

/** `findHandinShift` of many shifts at once, by the id asked; an id with no row is not here. */
export async function findHandinShifts(db: Database, shiftIds: readonly number[]): Promise<Map<number, HandinShift>> {
  if (shiftIds.length === 0) return new Map();
  const result = await db.execute<Row>(sql`
    with recursive way as (
      select id as asked, id as shift_id, merged_into as next, 0 as hops from shifts where id = any(${ids(shiftIds)})
      union all
      select way.asked, s.id, s.merged_into, way.hops + 1 from way join shifts s on s.id = way.next where way.hops < 10
    )
    select way.asked, one.* from (select distinct on (asked) asked, shift_id from way order by asked, hops desc) way
    join lateral (${SHIFT_SELECT} where id = way.shift_id) one on true`);
  return new Map(result.rows.map((row) => [num(row.asked), shiftOf(row)]));
}

/** The living shift rows (going, closed) of the logins that began in [from, to), oldest first. */
export async function listHandinShifts(db: Database, input: { userIds: readonly number[]; from: Date; to: Date }): Promise<HandinShift[]> {
  if (input.userIds.length === 0) return [];
  const result = await db.execute<Row>(sql`${SHIFT_SELECT}
    where user_id = any(${ids(input.userIds)}) and state in ('going', 'closed')
      and started_at >= ${input.from.toISOString()}::timestamptz and started_at < ${input.to.toISOString()}::timestamptz
    order by started_at, id`);
  return result.rows.map(shiftOf);
}

/** Whether a living shift of the logins began after this one. */
export async function hasLaterHandinShift(db: Database, input: { userIds: readonly number[]; shiftId: number; startedAt: Date }): Promise<boolean> {
  const result = await db.execute<{ later: boolean }>(sql`
    select exists (select 1 from shifts where user_id = any(${ids(input.userIds)}) and state in ('going', 'closed')
      and (started_at, id) > (${input.startedAt.toISOString()}::timestamptz, ${input.shiftId}::bigint)) as later`);
  return result.rows[0]!.later;
}

/**
 * The living shift rows (going, closed) whose report date — the row's own, or its handed-in report's — is in [from, to]
 * (Moscow days), oldest first: what «Смены → Отчёты» (`teamShiftReports`) cuts to the reader's pages.
 * One query for the window.
 */
export async function listTeamHandinShifts(db: Database, input: { from: string; to: string }): Promise<HandinShift[]> {
  const result = await db.execute<Row>(sql`
    select s.id, s.user_id, s.state, s.started_at, s.ended_at, s.worked_minutes, to_char(s.report_date, 'YYYY-MM-DD') as report_date,
      s.pages, s.pauses, s.merged_into
    from shifts s
    where s.state in ('going', 'closed')
      and (s.report_date between ${input.from}::date and ${input.to}::date
        or exists (select 1 from shift_handins h where h.shift_id = s.id and h.state = 'submitted'
          and h.report_date between ${input.from}::date and ${input.to}::date))
    order by s.started_at, s.id`);
  return result.rows.map(shiftOf);
}

/** The person's latest living shift that began before `before`: the one an agent's /smena means. Null — none. */
export async function findLatestHandinShift(db: Database, input: { userIds: readonly number[]; before: Date }): Promise<HandinShift | null> {
  if (input.userIds.length === 0) return null;
  const result = await db.execute<Row>(sql`${SHIFT_SELECT}
    where user_id = any(${ids(input.userIds)}) and state in ('going', 'closed') and started_at < ${input.before.toISOString()}::timestamptz
    order by started_at desc, id desc limit 1`);
  return result.rows[0] === undefined ? null : shiftOf(result.rows[0]);
}

// ── The report ───────────────────────────────────────────────────────────────

export type HandinState = "open" | "submitted";

export interface HandinRow {
  id: number;
  shiftId: number;
  userId: number;
  personId: number | null;
  reportDate: string;
  state: HandinState;
  comment: string;
  /** Each model's own comment (0432), model slug → text; a model without a key reads `comment`. */
  modelComments: Record<string, string>;
  currentVersion: number | null;
  submittedAt: Date | null;
  draftUpdatedAt: Date | null;
  /** The «Отчёт» board's phase (0412): draft, checking, confirm, counted, fixing. */
  phase: HandinPhase;
  /** When it entered the phase; null — never moved (a report older than 0412, or a draft). */
  phaseAt: Date | null;
  /** The phase «Исправить» came from (0413); null — not fixing. */
  fixingFrom: "counted" | "confirm" | null;
  /** When the post was last copied and which version it was (0413). */
  postCopiedAt: Date | null;
  postCopiedVersion: number | null;
  /** Sales of the person no version holds, found after it was counted (0413). */
  lateSales: number;
  /** The version the owner kept in force while its shift is gone (0459); null — none kept. */
  goneKeptVersion: number | null;
}

export type HandinPhase = "draft" | "checking" | "confirm" | "counted" | "fixing";

const HANDIN_COLUMNS = sql`h.id, h.shift_id, h.user_id, h.person_id, to_char(h.report_date, 'YYYY-MM-DD') as report_date, h.state, h.comment,
  h.model_comments, h.current_version, h.submitted_at, h.draft_updated_at, h.phase, h.phase_at, h.fixing_from, h.post_copied_at, h.post_copied_version, h.late_sales,
  h.gone_kept_version`;

function handinOf(row: Row): HandinRow {
  return {
    id: num(row.id),
    shiftId: num(row.shift_id),
    userId: num(row.user_id),
    personId: nullableNum(row.person_id),
    reportDate: String(row.report_date),
    state: row.state as HandinState,
    comment: String(row.comment ?? ""),
    modelComments: modelCommentsOf(row.model_comments),
    currentVersion: nullableNum(row.current_version),
    submittedAt: nullableDate(row.submitted_at),
    draftUpdatedAt: nullableDate(row.draft_updated_at),
    // A report handed in before 0412 has a version and no phase of its own: it is counted.
    phase: (row.phase === undefined || row.phase === null ? "draft" : row.phase) as HandinPhase,
    phaseAt: nullableDate(row.phase_at),
    fixingFrom: (row.fixing_from ?? null) as HandinRow["fixingFrom"],
    postCopiedAt: nullableDate(row.post_copied_at),
    postCopiedVersion: nullableNum(row.post_copied_version),
    lateSales: row.late_sales === undefined || row.late_sales === null ? 0 : num(row.late_sales),
    goneKeptVersion: nullableNum(row.gone_kept_version),
  };
}

/** The report of a shift; `lock` takes it for a write (the order: shift_handins → its children). */
export async function findHandinByShift(db: Database, shiftId: number, options: { lock?: boolean } = {}): Promise<HandinRow | null> {
  const result = await db.execute<Row>(sql`
    select ${HANDIN_COLUMNS} from shift_handins h where h.shift_id = ${shiftId} ${options.lock ? sql`for update` : sql``}`);
  return result.rows[0] === undefined ? null : handinOf(result.rows[0]);
}

/** A report by its own id. */
export async function findHandinById(db: Database, handinId: number): Promise<HandinRow | null> {
  const result = await db.execute<Row>(sql`select ${HANDIN_COLUMNS} from shift_handins h where h.id = ${handinId}`);
  return result.rows[0] === undefined ? null : handinOf(result.rows[0]);
}

/** The report of a shift, made the first time anyone writes to it (two doors at once make one row). */
export async function ensureHandin(
  db: Database,
  input: { shiftId: number; userId: number; personId: number | null; reportDate: string },
): Promise<HandinRow> {
  await db.execute(sql`
    insert into shift_handins (shift_id, user_id, person_id, report_date)
    values (${input.shiftId}, ${input.userId}, ${input.personId}, ${input.reportDate}::date)
    on conflict (shift_id) do nothing`);
  const found = await findHandinByShift(db, input.shiftId, { lock: true });
  if (found === null) throw new Error(`shift_handins: the report of shift ${input.shiftId} is missing after its insert`);
  return found;
}

/** The reports of the shifts named, by shift id. */
export async function listHandinsOfShifts(db: Database, shiftIds: readonly number[]): Promise<Map<number, HandinRow>> {
  if (shiftIds.length === 0) return new Map();
  const result = await db.execute<Row>(sql`select ${HANDIN_COLUMNS} from shift_handins h where h.shift_id = any(${ids(shiftIds)})`);
  return new Map(result.rows.map((row) => {
    const handin = handinOf(row);
    return [handin.shiftId, handin];
  }));
}

/**
 * The draft's comment. With a model: that model's own (0432), the rest left as it is. Without one: the general comment,
 * and every model's own is dropped (one comment for every post again).
 */
export async function setHandinComment(db: Database, input: { handinId: number; comment: string; modelSlug?: string | null; at: Date }): Promise<void> {
  const change = input.modelSlug == null
    ? sql`comment = ${input.comment}, model_comments = '{}'::jsonb`
    : sql`model_comments = model_comments || jsonb_build_object(${input.modelSlug}::text, ${input.comment}::text)`;
  await db.execute(sql`
    update shift_handins set ${change}, draft_updated_at = ${input.at.toISOString()}::timestamptz,
      updated_at = clock_timestamp()
    where id = ${input.handinId}`);
}

async function touchDraft(db: Database, handinId: number, at: Date) {
  await db.execute(sql`
    update shift_handins set draft_updated_at = ${at.toISOString()}::timestamptz, updated_at = clock_timestamp() where id = ${handinId}`);
}

// ── The draft's marks ────────────────────────────────────────────────────────

/** The person's word on a sale: the ledger's three, and on one's own sale `give` (to `toUserId`) and `pot` (0412). */
export type HandinStatement = "mine" | "not_mine" | "share" | "give" | "pot";

export interface HandinMarkRow {
  transactionId: number;
  statement: HandinStatement | null;
  shareWithUserId: number | null;
  /** With `give`: the colleague. */
  toUserId?: number | null;
  note: string | null;
  updatedAt: Date;
  /** Written by an agent key «со слов»; null — by a person. */
  byAgentKeyId?: number | null;
}

export async function listHandinMarks(db: Database, handinId: number): Promise<HandinMarkRow[]> {
  const result = await db.execute<Row>(sql`
    select transaction_id, statement, share_with_user_id, to_user_id, note, updated_at, updated_by_agent_key_id
    from shift_handin_marks where handin_id = ${handinId} order by transaction_id`);
  return result.rows.map((row) => ({
    transactionId: num(row.transaction_id),
    statement: (row.statement ?? null) as HandinStatement | null,
    shareWithUserId: nullableNum(row.share_with_user_id),
    toUserId: nullableNum(row.to_user_id),
    note: text(row.note),
    updatedAt: date(row.updated_at),
    byAgentKeyId: nullableNum(row.updated_by_agent_key_id),
  }));
}

/**
 * What the person says of one sale: the statement and the note together. Neither — the line is back to the rule's
 * word (the row stays, empty: nothing here deletes; the record is the submitted version).
 */
export async function setHandinMark(
  db: Database,
  input: {
    handinId: number;
    transactionId: number;
    statement: HandinStatement | null;
    shareWithUserId: number | null;
    /** With `give`: the colleague; absent — none. */
    toUserId?: number | null;
    note: string | null;
    byUserId: number | null;
    byAgentKeyId: number | null;
    at: Date;
    /** The proposal of Gengar the person accepted, the word came from (0416); absent — the person's own choice. */
    byProposalId?: number | null;
  },
): Promise<void> {
  {
    const toUserId = input.statement === "give" ? input.toUserId ?? null : null;
    await db.execute(sql`
      insert into shift_handin_marks (handin_id, transaction_id, statement, share_with_user_id, to_user_id, note, updated_at, updated_by_user_id, updated_by_agent_key_id, by_proposal_id)
      values (${input.handinId}, ${input.transactionId}, ${input.statement}, ${input.shareWithUserId}, ${toUserId}, ${input.note},
        ${input.at.toISOString()}::timestamptz, ${input.byUserId}, ${input.byAgentKeyId}, ${input.byProposalId ?? null})
      on conflict (handin_id, transaction_id) do update set
        statement = excluded.statement, share_with_user_id = excluded.share_with_user_id, to_user_id = excluded.to_user_id, note = excluded.note,
        updated_at = excluded.updated_at, updated_by_user_id = excluded.updated_by_user_id,
        updated_by_agent_key_id = excluded.updated_by_agent_key_id, by_proposal_id = excluded.by_proposal_id`);
  }
  await touchDraft(db, input.handinId, input.at);
}

// ── «Мимо площадки» ──────────────────────────────────────────────────────────

export type OffPlatformState = "pending" | "confirmed" | "rejected" | "withdrawn";

export interface OffPlatformRow {
  id: number;
  handinId: number;
  userId: number;
  amountMills: number;
  fromWhom: string;
  whatFor: string;
  state: OffPlatformState;
  createdAt: Date;
  /** The page a confirmed amount counts on (0404); null — not decided, or decided before pages were named. */
  pageId: number | null;
  decidedAt: Date | null;
  decidedNote: string | null;
}

function offPlatformOf(row: Row): OffPlatformRow {
  return {
    id: num(row.id),
    handinId: num(row.handin_id),
    userId: num(row.user_id),
    amountMills: num(row.amount_mills),
    fromWhom: String(row.from_whom),
    whatFor: String(row.what_for),
    state: row.state as OffPlatformState,
    createdAt: date(row.created_at),
    pageId: nullableNum(row.page_id),
    decidedAt: nullableDate(row.decided_at),
    decidedNote: text(row.decided_note),
  };
}

const OFF_PLATFORM_COLUMNS = sql`id, handin_id, user_id, amount_mills, from_whom, what_for, state, created_at, page_id, decided_at, decided_note`;

/** The report's off-platform lines, oldest first, the withdrawn ones left out. */
export async function listOffPlatform(db: Database, handinId: number): Promise<OffPlatformRow[]> {
  const result = await db.execute<Row>(sql`
    select ${OFF_PLATFORM_COLUMNS}
    from off_platform_sales where handin_id = ${handinId} and state <> 'withdrawn' order by id`);
  return result.rows.map(offPlatformOf);
}

export async function insertOffPlatform(
  db: Database,
  input: { handinId: number; userId: number; amountMills: number; fromWhom: string; whatFor: string; byUserId: number | null; byAgentKeyId: number | null; at: Date },
): Promise<OffPlatformRow> {
  const result = await db.execute<Row>(sql`
    insert into off_platform_sales (handin_id, user_id, amount_mills, from_whom, what_for, created_at, created_by_user_id, created_by_agent_key_id)
    values (${input.handinId}, ${input.userId}, ${input.amountMills}, ${input.fromWhom}, ${input.whatFor}, ${input.at.toISOString()}::timestamptz,
      ${input.byUserId}, ${input.byAgentKeyId})
    returning ${OFF_PLATFORM_COLUMNS}`);
  await touchDraft(db, input.handinId, input.at);
  return offPlatformOf(result.rows[0]!);
}

/** Withdraws a pending line of the report; false — none such (another report's, decided, already withdrawn). */
export async function withdrawOffPlatform(db: Database, input: { handinId: number; id: number; at: Date }): Promise<boolean> {
  const result = await db.execute(sql`
    update off_platform_sales set state = 'withdrawn'
    where id = ${input.id} and handin_id = ${input.handinId} and state = 'pending'`);
  if ((result.rowCount ?? 0) === 0) return false;
  await touchDraft(db, input.handinId, input.at);
  return true;
}

// ── Versions ─────────────────────────────────────────────────────────────────

export type HandinDoor = "extension" | "workboard" | "telegram";

/** One line of a submitted version, as stored (no fan's name: the fan is the transaction's). */
export interface HandinVersionLine {
  /** Hub's `transactions.id`; null — an off-platform line (`offPlatformId`). */
  transactionId: number | null;
  offPlatformId: number | null;
  /** mine — the person's by the rule (or the person's «долёт»); near — on the shift's pages, not the person's by the rule. */
  group: "mine" | "near";
  pageLabel: string | null;
  kind: string;
  occurredAt: string | null;
  netMills: number;
  /**
   * The rule's home, why, the person's share by it, whose it is when not the person's, the bought PPV's sender; a waiting
   * PPV's last moment for its sender's shift (`waitsUntil`, ISO; absent — not waiting, or a line from before it was kept).
   */
  rule: { home: string; reason: string; shareMills: number; toUserId: number | null; senderUserId: number | null; waitsUntil?: string };
  /** Another report of the person held it when this was submitted: it counted 0 here. */
  alreadyIn: { shiftId: number; reportDate: string } | null;
  statement: HandinStatement | null;
  shareWithUserId: number | null;
  /** With `give`: the colleague it was given to (0412); absent — none. */
  toUserId?: number | null;
  note: string | null;
  /** The note was Gengar's, taken in at confirmation (0412); absent — the person's. */
  noteByAgent?: boolean;
  amountMills: number;
  /** Outside the shift's window, added to it: a sale of the last 7 days no report of the person held («долёт»). */
  added: boolean;
  /**
   * «Моё» on a sale the rule or another person's report gives to someone else: it counts nothing (`amountMills` 0) until
   * the other side or the owner settles it, and `claimedMills` says what it claims (review R2b-2).
   */
  disputed: boolean;
  /** What a disputed line claims (the sale's net); absent — not disputed. */
  claimedMills?: number;
  /** A claim on it settled (0404): the other side agreed, or the owner decided; the amount is what that gives. Absent — not settled. */
  settled?: "agreed" | "owner";
}

export interface HandinVersionPage {
  pageLabel: string;
  amountMills: number;
}

export interface HandinVersionOffPlatform {
  id: number;
  amountMills: number;
  fromWhom: string;
  whatFor: string;
  state: OffPlatformState;
  /** A confirmed amount's page: it counts in that page's sum (0404). Absent — none. */
  pageLabel?: string | null;
}

/**
 * Why the system made a version on someone's decision (0404): a claim settled — agreed by the other side or decided by
 * the owner — or the owner's word on «мимо площадки». Null — the person handed it in.
 */
export type HandinVersionMadeFor =
  /**
   * A claim: settled (`agreed` by both; `taken` by the person's word alone, the side told), decided, or undone —
   * `withdrawn`: the person took their word back, the sale as the rule has it; `disputed`: the side said «Не согласен»
   * to a take, the sale as the rule has it until the decision, the taker's line waiting.
   */
  | { kind: "claim"; claimId: number; transactionId: number; outcome: "agreed" | "taken" | "first" | "second" | "half" | "split" | "nobody" | "pot" | "rule" | "withdrawn" | "disputed" }
  | { kind: "off_platform"; offPlatformId: number; decision: "confirmed" | "rejected" }
  /**
   * A decision about the sale recorded «со слов» through the agent's door (review R2b-3): `said` — made, the version
   * carries what it gives; `cancelled` — cancelled, the version carries what rules without it.
   */
  | { kind: "decision"; decisionId: number; transactionId: number; outcome: "said" | "cancelled" }
  /** The shift row was cancelled after it was counted (0413): a version with no lines; no decision, no sale named. */
  | { kind: "decision"; decisionId: null; transactionId: null; outcome: "cancelled" }
  /**
   * The shift row was merged into another after the hand-in (0426): `merged` — a version with no lines under the shift
   * that is gone (its report moved on, or the owner cancelled it: «Отменить отчёт», 0459); `moved` — the report's last
   * lines again, under the shift that remains.
   */
  | { kind: "decision"; decisionId: null; transactionId: null; outcome: "merged" | "moved" };

export interface HandinVersionRow {
  id: number;
  handinId: number;
  version: number;
  submittedAt: Date;
  door: HandinDoor;
  actorUserId: number | null;
  agentKeyId: number | null;
  telegramMessageRef: string | null;
  telegramSenderId: number | null;
  totalMills: number;
  pages: HandinVersionPage[];
  lines: HandinVersionLine[];
  offPlatform: HandinVersionOffPlatform[];
  comment: string;
  /** Each model's own comment, as the draft had it (0432). */
  modelComments: Record<string, string>;
  dayPaid: boolean | null;
  ruleVersion: string;
  /** Made by the system on a decision; null — handed in by the person. */
  madeFor: HandinVersionMadeFor | null;
  /** The shift's report date when this version was made (0408); null — a version older than the column. */
  reportDate: string | null;
}

const VERSION_COLUMNS = sql`v.id, v.handin_id, v.version, v.submitted_at, v.door, v.actor_user_id, v.agent_key_id, v.telegram_message_ref,
  v.telegram_sender_id, v.total_mills, v.pages, v.lines, v.off_platform, v.comment, v.model_comments, v.day_paid, v.rule_version, v.made_for,
  to_char(v.report_date, 'YYYY-MM-DD') as version_report_date`;

function versionOf(row: Row): HandinVersionRow {
  return {
    id: num(row.id),
    handinId: num(row.handin_id),
    version: num(row.version),
    submittedAt: date(row.submitted_at),
    door: row.door as HandinDoor,
    actorUserId: nullableNum(row.actor_user_id),
    agentKeyId: nullableNum(row.agent_key_id),
    telegramMessageRef: text(row.telegram_message_ref),
    telegramSenderId: nullableNum(row.telegram_sender_id),
    totalMills: num(row.total_mills),
    pages: jsonArray<HandinVersionPage>(row.pages),
    lines: jsonArray<HandinVersionLine>(row.lines),
    offPlatform: jsonArray<HandinVersionOffPlatform>(row.off_platform),
    comment: String(row.comment ?? ""),
    modelComments: modelCommentsOf(row.model_comments),
    dayPaid: row.day_paid === null || row.day_paid === undefined ? null : Boolean(row.day_paid),
    ruleVersion: String(row.rule_version),
    madeFor: madeForOf(row.made_for),
    reportDate: text(row.version_report_date),
  };
}

function madeForOf(value: unknown): HandinVersionMadeFor | null {
  if (value === null || value === undefined) return null;
  const parsed: unknown = typeof value === "string" ? JSON.parse(value) : value;
  return typeof parsed === "object" && parsed !== null && "kind" in parsed ? (parsed as HandinVersionMadeFor) : null;
}

/**
 * A handed-in version's report date: its own (0408), the report's for a version older than the column. The one date of
 * a version for every reader — the ledger's feed, the post, the sale homes feed — whatever the shift's date became
 * after the hand-in.
 */
export function versionReportDate(version: Pick<HandinVersionRow, "reportDate">, handin: Pick<HandinRow, "reportDate">): string {
  return version.reportDate ?? handin.reportDate;
}

/**
 * A new version of the report, the next number after its current one; the report becomes `submitted` with it. Run in
 * the caller's transaction after `findHandinByShift(…, { lock: true })`: two submissions never take one number.
 */
export async function insertHandinVersion(
  db: Database,
  input: {
    handin: HandinRow;
    door: HandinDoor;
    actorUserId: number | null;
    agentKeyId: number | null;
    telegramMessageRef: string | null;
    telegramSenderId: number | null;
    totalMills: number;
    pages: readonly HandinVersionPage[];
    lines: readonly HandinVersionLine[];
    offPlatform: readonly HandinVersionOffPlatform[];
    comment: string;
    /** Each model's own comment (0432): the draft's, the candidate's or the version's it is made from. */
    modelComments: Readonly<Record<string, string>>;
    dayPaid: boolean | null;
    ruleVersion: string;
    /** Made by the system on a decision (0404); absent — the person handed it in. */
    madeFor?: HandinVersionMadeFor | null;
    /** The shift's report date now (`shifts.report_date`): the version's, and the report's from now on. */
    reportDate: string;
    at: Date;
  },
): Promise<HandinVersionRow> {
  const version = (input.handin.currentVersion ?? 0) + 1;
  const at = input.at.toISOString();
  const madeFor = input.madeFor == null ? null : JSON.stringify(input.madeFor);
  const result = await db.execute<Row>(sql`
    insert into shift_handin_versions (handin_id, version, submitted_at, door, actor_user_id, agent_key_id, telegram_message_ref,
      telegram_sender_id, total_mills, pages, lines, off_platform, comment, model_comments, day_paid, rule_version, made_for, report_date, shift_id)
    values (${input.handin.id}, ${version}, ${at}::timestamptz, ${input.door}, ${input.actorUserId}, ${input.agentKeyId},
      ${input.telegramMessageRef}, ${input.telegramSenderId}, ${input.totalMills}, ${JSON.stringify(input.pages)}::jsonb,
      ${JSON.stringify(input.lines)}::jsonb, ${JSON.stringify(input.offPlatform)}::jsonb, ${input.comment},
      ${JSON.stringify(input.modelComments)}::jsonb, ${input.dayPaid},
      ${input.ruleVersion}, ${madeFor}::jsonb, ${input.reportDate}::date, ${input.handin.shiftId})
    returning id, handin_id, version, submitted_at, door, actor_user_id, agent_key_id, telegram_message_ref,
      telegram_sender_id, total_mills, pages, lines, off_platform, comment, model_comments, day_paid, rule_version, made_for,
      to_char(report_date, 'YYYY-MM-DD') as version_report_date`);
  // The report's date is its newest version's: the one place every reader takes it from once it is handed in.
  await db.execute(sql`
    update shift_handins set state = 'submitted', current_version = ${version}, submitted_at = ${at}::timestamptz,
      report_date = ${input.reportDate}::date, updated_at = clock_timestamp()
    where id = ${input.handin.id}`);
  await updateReportDeliveries(db, {
    transactionIds: input.lines.flatMap((line) => line.transactionId !== null && line.amountMills > 0 && line.alreadyIn == null ? [line.transactionId] : []),
    userId: input.handin.userId, shiftId: input.handin.shiftId, state: "applied", reportDate: input.reportDate,
  });
  // What the version did not take of the pending deliveries bound to this shift waits unbound: a handed-in report is
  // closed, the share lands in the person's next open shift (runtime sale-landing.ts); the feed hears of it (0452).
  await unbindPendingDeliveriesOfShifts(db, [input.handin.shiftId]);
  return versionOf(result.rows[0]!);
}

/** Every version of the report, oldest first. */
export async function listHandinVersions(db: Database, handinId: number): Promise<HandinVersionRow[]> {
  const result = await db.execute<Row>(sql`select ${VERSION_COLUMNS} from shift_handin_versions v where v.handin_id = ${handinId} order by v.version`);
  return result.rows.map(versionOf);
}

/** The newest version of each report named, by report id. */
export async function listCurrentHandinVersions(db: Database, handinIds: readonly number[]): Promise<Map<number, HandinVersionRow>> {
  if (handinIds.length === 0) return new Map();
  const result = await db.execute<Row>(sql`
    select ${VERSION_COLUMNS} from shift_handin_versions v join shift_handins h on h.id = v.handin_id and h.current_version = v.version
    where v.handin_id = any(${ids(handinIds)})`);
  return new Map(result.rows.map((row) => {
    const version = versionOf(row);
    return [version.handinId, version];
  }));
}

/**
 * The sales a person's reports hold now: every sale line of the newest version of each submitted report of the
 * person's logins whose report date is `since` or later, by transaction id — which report holds it. A line that only
 * says the sale is in another report of the person (`alreadyIn`: it counts nothing here) holds nothing — the report
 * it points at does, whichever of the two was handed in last. Nor does a line at $0 with nothing on it («Рядом»): only
 * a line that counts, carries the person's word, a dispute or a settlement holds its sale (runtime
 * shift-report-phases.ts `holdsSale`), so an empty line never keeps the sale out of a later draft, and a «не моё»
 * never comes back by «долёт».
 */
export async function listReportedSales(
  db: Database,
  input: { userIds: readonly number[]; since: string },
): Promise<Map<number, { handinId: number; shiftId: number; reportDate: string }>> {
  if (input.userIds.length === 0) return new Map();
  const result = await db.execute<Row>(sql`
    select (line ->> 'transactionId')::bigint as transaction_id, h.id as handin_id, h.shift_id, to_char(h.report_date, 'YYYY-MM-DD') as report_date
    from shift_handins h
    join shift_handin_versions v on v.handin_id = h.id and v.version = h.current_version
    cross join lateral jsonb_array_elements(v.lines) as line
    where h.user_id = any(${ids(input.userIds)}) and h.state = 'submitted' and h.report_date >= ${input.since}::date
      and line ->> 'transactionId' is not null and line ->> 'alreadyIn' is null
      and (coalesce((line ->> 'amountMills')::bigint, 0) <> 0 or line ->> 'statement' is not null
        or coalesce((line ->> 'disputed')::boolean, false) or line ->> 'settled' is not null)
    order by h.submitted_at`);
  const out = new Map<number, { handinId: number; shiftId: number; reportDate: string }>();
  for (const row of result.rows) {
    out.set(num(row.transaction_id), { handinId: num(row.handin_id), shiftId: num(row.shift_id), reportDate: String(row.report_date) });
  }
  return out;
}

/**
 * Of the sales named, the ones the newest version of a submitted report of the person's logins counts (more than 0),
 * whatever its report date, by transaction id — which report; the report `exceptHandinId` aside. As `listReportedSales`
 * with no date bound, for the few sales a person's word may count anew.
 */
export async function listCountedSalesOfUsers(
  db: Database,
  input: { userIds: readonly number[]; transactionIds: readonly number[]; exceptHandinId: number | null },
): Promise<Map<number, { handinId: number; shiftId: number; reportDate: string }>> {
  if (input.userIds.length === 0 || input.transactionIds.length === 0) return new Map();
  const except = input.exceptHandinId === null ? sql`` : sql`and h.id <> ${input.exceptHandinId}`;
  const result = await db.execute<Row>(sql`
    select (line ->> 'transactionId')::bigint as transaction_id, h.id as handin_id, h.shift_id, to_char(h.report_date, 'YYYY-MM-DD') as report_date
    from shift_handins h
    join shift_handin_versions v on v.handin_id = h.id and v.version = h.current_version
    cross join lateral jsonb_array_elements(v.lines) as line
    where h.user_id = any(${ids(input.userIds)}) and h.state = 'submitted' ${except}
      and (line ->> 'transactionId')::bigint = any(${ids([...new Set(input.transactionIds)])})
      and line ->> 'alreadyIn' is null and coalesce((line ->> 'amountMills')::bigint, 0) > 0
    order by h.submitted_at`);
  const out = new Map<number, { handinId: number; shiftId: number; reportDate: string }>();
  for (const row of result.rows) {
    out.set(num(row.transaction_id), { handinId: num(row.handin_id), shiftId: num(row.shift_id), reportDate: String(row.report_date) });
  }
  return out;
}

/** The ledger's feed: versions made after the cursor (`afterId`), oldest first, settled for `settleSeconds` at least. */
/**
 * The ledger's feed order (0405, review R2-b): every version committed and not placed yet gets its place, after every
 * place given before, in id order, one read at a time (an advisory lock). A version whose transaction commits later is
 * invisible now and is placed by a later read, after every place given now: a cursor of places never passes a version
 * the feed has not served. Returns how many were placed.
 */
export async function placeHandinVersionsInFeed(db: Database): Promise<number> {
  return db.transaction(async (raw) => {
    const tx = raw as unknown as Database;
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('shift_handin_feed', 0))`);
    const placed = await tx.execute(sql`
      insert into shift_handin_feed (seq, version_id)
      select (select last_seq from feed_positions where feed = 'shift_handin_feed') + row_number() over (order by v.id), v.id
      from shift_handin_versions v
      where not exists (select 1 from shift_handin_feed f where f.version_id = v.id)
      order by v.id`);
    return Number((placed as { rowCount?: number | null }).rowCount ?? 0);
  });
}

/** A version of the feed as it is served. */
export type HandinFeedRow = HandinVersionRow & { seq: number; shiftId: number; userId: number; personCode: string | null; reportDate: string };

/** A version the feed held back for the key's pages: who and when, and the pages outside them; no sums, no lines. */
export interface HandinFeedHeld {
  id: number;
  seq: number;
  shiftId: number;
  person: string | null;
  reportDate: string;
  /** The version's pages outside the key's pages. */
  pageLabels: string[];
}

/**
 * Feed rows by a condition, in the feed's order, at most `limit` places, each with the version's pages outside
 * `pageIds`. `more` — places follow the last one read (one place beyond the limit is asked for, to know).
 */
async function feedRows(db: Database, where: ReturnType<typeof sql>, pageIds: readonly number[], limit: number) {
  const result = await db.execute<Row>(sql`
    -- The shift the version was made under (0426; null — older: the report's shift): a report moved by a merge keeps
    -- its versions under the shifts they counted for, and the ledger's «a shift's highest version» stays one per sale.
    select ${VERSION_COLUMNS}, f.seq, coalesce(v.shift_id, h.shift_id) as shift_id, h.user_id, p.code as person_code,
      to_char(coalesce(v.report_date, h.report_date), 'YYYY-MM-DD') as report_date,
      array(
        select distinct line ->> 'pageLabel' from jsonb_array_elements(v.lines) as line
        join pages pg on pg.label = line ->> 'pageLabel'
        where not (pg.id = any(${ids(pageIds)}))
        order by 1
      ) as outside
    from shift_handin_feed f
    join shift_handin_versions v on v.id = f.version_id
    join shift_handins h on h.id = v.handin_id
    left join people p on p.id = h.person_id
    where ${where}
    order by f.seq
    limit ${limit + 1}`);
  const rows = result.rows.slice(0, limit);
  const served: HandinFeedRow[] = [];
  const held: HandinFeedHeld[] = [];
  for (const row of rows) {
    const outside = (Array.isArray(row.outside) ? row.outside : []).map(String);
    const base = { seq: num(row.seq), shiftId: num(row.shift_id), userId: num(row.user_id), personCode: text(row.person_code), reportDate: String(row.report_date) };
    if (outside.length > 0) {
      held.push({ id: num(row.id), seq: base.seq, shiftId: base.shiftId, person: base.personCode, reportDate: base.reportDate, pageLabels: outside });
      continue;
    }
    served.push({ ...versionOf(row), ...base });
  }
  const lastRow = rows.at(-1);
  return { served, held, last: lastRow === undefined ? null : num(lastRow.seq), more: result.rows.length > limit };
}

/**
 * The versions placed after a place of the feed, in the feed's order, up to `limit` places: those of the pages served;
 * a version with a line of a page outside them is held back (review R2b-4). `last` — the last place read, held or not:
 * the next cursor. `limit` counts places, so `served` may be fewer (none even) while `more` says places follow.
 */
export async function listHandinVersionsAfter(
  db: Database,
  input: { afterSeq: number; limit: number; pageIds: readonly number[] },
): Promise<{ served: HandinFeedRow[]; held: HandinFeedHeld[]; last: number | null; more: boolean }> {
  return feedRows(db, sql`f.seq > ${input.afterSeq}`, input.pageIds, input.limit);
}

/**
 * The versions held back for an agent key (0408 `shift_handin_feed_held`) that it may read now — every page of their
 * lines among `pageIds` — get a NEW place at the end of the feed, in the order of their old ones, and leave the key's
 * held list: one transaction, under the lock places are given under. From then on the ordinary cursor serves them, so
 * an answer that never arrived is asked again and brings them again; served once at the old place, behind the cursor,
 * a version was lost with that one answer. A place only ever moves to the end: a cursor that had not reached the old
 * place meets the version at the new one, a cursor that had passed it meets it once more (a reader keeps versions by
 * id, and a report's newest version is its highest `version`, not the last one read). Returns how many were released.
 */
export async function releaseHandinFeedHeld(db: Database, input: { agentKeyId: number; pageIds: readonly number[] }): Promise<number> {
  return db.transaction(async (raw) => {
    const tx = raw as unknown as Database;
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('shift_handin_feed', 0))`);
    const moved = await tx.execute<Row>(sql`
      update shift_handin_feed f set seq = ready.seq, placed_at = clock_timestamp()
      from (
        select old.version_id, (select last_seq from feed_positions where feed = 'shift_handin_feed') + row_number() over (order by old.seq) as seq
        from shift_handin_feed_held k
        join shift_handin_feed old on old.version_id = k.version_id
        join shift_handin_versions v on v.id = k.version_id
        where k.agent_key_id = ${input.agentKeyId}
          and not exists (
            select 1 from jsonb_array_elements(v.lines) as line
            join pages pg on pg.label = line ->> 'pageLabel'
            where not (pg.id = any(${ids(input.pageIds)}))
          )
      ) ready
      where f.version_id = ready.version_id
      returning f.version_id`);
    const versionIds = moved.rows.map((row) => num(row.version_id));
    if (versionIds.length > 0) {
      await tx.execute(sql`
        delete from shift_handin_feed_held where agent_key_id = ${input.agentKeyId} and version_id = any(${ids(versionIds)})`);
    }
    return versionIds.length;
  });
}

/** The versions held back for an agent key now: who and when, and the pages outside `pageIds`; in the feed's order. */
export async function listHandinFeedHeld(db: Database, input: { agentKeyId: number; pageIds: readonly number[] }): Promise<HandinFeedHeld[]> {
  const kept = await db.execute<Row>(sql`select version_id from shift_handin_feed_held where agent_key_id = ${input.agentKeyId}`);
  const versionIds = kept.rows.map((row) => num(row.version_id));
  if (versionIds.length === 0) return [];
  return (await feedRows(db, sql`f.version_id = any(${ids(versionIds)})`, input.pageIds, versionIds.length)).held;
}

/** Keeps the versions held back for an agent key: listed on its every read until it may read them. */
export async function holdHandinFeedVersions(db: Database, input: { agentKeyId: number; versionIds: readonly number[] }): Promise<void> {
  if (input.versionIds.length === 0) return;
  await db.execute(sql`
    insert into shift_handin_feed_held (agent_key_id, version_id)
    select ${input.agentKeyId}, unnest(${ids(input.versionIds)})
    on conflict do nothing`);
}

/** Every page by its label and its model: a report of long ago names one no longer active. */
export async function listHandinPages(db: Database): Promise<{ id: number; label: string; platform: string; active: boolean; modelSlug: string; modelName: string }[]> {
  const result = await db.execute<Row>(sql`
    select p.id, p.label, p.platform, p.status = 'active' as active, m.slug, m.name from pages p join models m on m.id = p.model_id`);
  return result.rows.map((row) => ({
    id: num(row.id), label: String(row.label), platform: String(row.platform), active: row.active === true, modelSlug: String(row.slug), modelName: String(row.name),
  }));
}

// ── Who the report is of ─────────────────────────────────────────────────────

export interface HandinPerson {
  personId: number;
  code: string;
  displayName: string;
  kind: string;
  role: string;
  state: string;
  reportTag: string | null;
  telegramUserId: number | null;
  /** When the switch «сдаёт смену в системе» was turned on; null — off. */
  submitsShiftSince: Date | null;
  /** The person has pay terms (any model): a person whose shifts are paid. */
  hasPayTerms: boolean;
  /** Every login of the person. */
  userIds: number[];
}

/** The person of a login with the switch and what the checks need; null — the login belongs to no person. */
export async function findHandinPersonOfUser(db: Database, userId: number): Promise<HandinPerson | null> {
  const found = await listHandinPeopleOfUsers(db, [userId]);
  return found.get(userId) ?? null;
}

/** The person of each login named, by login. */
export async function listHandinPeopleOfUsers(db: Database, userIds: readonly number[]): Promise<Map<number, HandinPerson>> {
  if (userIds.length === 0) return new Map();
  const result = await db.execute<Row>(sql`
    select l.user_id, p.id as person_id, p.code, p.display_name, p.kind, p.role, p.state, p.report_tag, p.telegram_user_id,
      (select r.granted_at from person_rights r where r.person_id = p.id and r."right" = 'submits_shift') as submits_since,
      exists (select 1 from person_pay_terms t where t.person_id = p.id) as has_pay_terms,
      (select array_agg(o.user_id order by o.user_id) from person_logins o where o.person_id = p.id) as user_ids
    from person_logins l join people p on p.id = l.person_id
    where l.user_id = any(${ids(userIds)})`);
  const out = new Map<number, HandinPerson>();
  for (const row of result.rows) {
    out.set(num(row.user_id), {
      personId: num(row.person_id),
      code: String(row.code),
      displayName: String(row.display_name),
      kind: String(row.kind),
      role: String(row.role),
      state: String(row.state),
      reportTag: text(row.report_tag),
      telegramUserId: nullableNum(row.telegram_user_id),
      submitsShiftSince: nullableDate(row.submits_since),
      hasPayTerms: Boolean(row.has_pay_terms),
      userIds: jsonArray<unknown>(row.user_ids).map(Number),
    });
  }
  return out;
}

/** A person by code or Telegram id, with their logins: who an agent writes for. */
export async function findHandinPersonBy(
  db: Database,
  input: { code?: string; telegramUserId?: number },
): Promise<{ personId: number; userIds: number[] } | null> {
  const where = input.code !== undefined ? sql`p.code = ${input.code}` : sql`p.telegram_user_id = ${input.telegramUserId ?? -1}`;
  const result = await db.execute<Row>(sql`
    select p.id, (select array_agg(o.user_id order by o.user_id) from person_logins o where o.person_id = p.id) as user_ids
    from people p where ${where} limit 1`);
  const row = result.rows[0];
  if (row === undefined) return null;
  return { personId: num(row.id), userIds: jsonArray<unknown>(row.user_ids).map(Number) };
}

/** Display names of logins: the person's name when the login has one, else the login. */
export async function listHandinNames(db: Database, userIds: readonly number[]): Promise<Map<number, string>> {
  if (userIds.length === 0) return new Map();
  const result = await db.execute<Row>(sql`
    select u.id, coalesce(p.display_name, u.username) as name
    from users u left join person_logins l on l.user_id = u.id left join people p on p.id = l.person_id
    where u.id = any(${ids([...new Set(userIds)])})`);
  return new Map(result.rows.map((row) => [num(row.id), String(row.name)]));
}

/** How long a shift on a page makes one a colleague of it. */
const COLLEAGUE_MS = 30 * 86_400_000;

/**
 * The people a «делим с…» may name, by page: the living chatters and team leads who work it or had a shift on it in the
 * last thirty days before `now`, the person's own logins left out, by name. `until` — when one who does not work the page
 * is no colleague of it any more.
 */
export async function listPageColleagues(
  db: Database,
  input: { pageIds: readonly number[]; exceptUserIds: readonly number[]; now: Date },
): Promise<Array<{ userId: number; name: string; pageId: number; until: Date | null }>> {
  if (input.pageIds.length === 0) return [];
  const result = await db.execute<Row>(sql`
    select u.id, coalesce(p.display_name, u.username) as name, pg.id as page_id, w.person_id is not null as works, last.ended_at
    from users u
    join person_logins l on l.user_id = u.id
    join people p on p.id = l.person_id
    cross join pages pg
    left join person_working_pages w on w.person_id = p.id and w.page_id = pg.id
    left join lateral (
      select max(s.ended_at) as ended_at from shifts s join person_logins sl on sl.user_id = s.user_id
       where sl.person_id = p.id and s.state in ('going', 'closed') and s.started_at <= ${input.now.toISOString()}::timestamptz
         and s.pages @> jsonb_build_array(jsonb_build_object('pageLabel', pg.label))) last on w.person_id is null
    where u.deleted_at is null and u.disabled_at is null and u.role in ('chatter', 'team_lead')
      and not (u.id = any(${ids(input.exceptUserIds)}))
      and p.kind = 'human' and p.state <> 'left' and p.role <> 'owner'
      and pg.id = any(${ids(input.pageIds)}) and (w.person_id is not null or last.ended_at is not null)
    order by name, u.id`);
  return result.rows.flatMap((row) => {
    const until = row.works === true ? null : new Date(date(row.ended_at).getTime() + COLLEAGUE_MS);
    return until !== null && until < input.now ? [] : [{ userId: num(row.id), name: String(row.name), pageId: num(row.page_id), until }];
  });
}

/** The people a «делим с…» may name on any of the pages (`listPageColleagues`), each once. */
export async function listHandinColleagues(
  db: Database,
  input: { pageIds: readonly number[]; exceptUserIds: readonly number[]; now?: Date },
): Promise<Array<{ userId: number; name: string }>> {
  return colleaguesOf(await listPageColleagues(db, { ...input, now: input.now ?? new Date() }));
}

/** The people of these rows, each once, in their order. Pure. */
export function colleaguesOf(rows: ReadonlyArray<{ userId: number; name: string }>): Array<{ userId: number; name: string }> {
  return [...new Map(rows.map(({ userId, name }) => [userId, { userId, name }])).values()];
}

/** The names of agent keys (a version handed in «со слов»). */
export async function listHandinAgentKeyNames(db: Database, keyIds: readonly number[]): Promise<Map<number, string>> {
  if (keyIds.length === 0) return new Map();
  const result = await db.execute<Row>(sql`select id, name from agent_keys where id = any(${ids([...new Set(keyIds)])})`);
  return new Map(result.rows.map((row) => [num(row.id), String(row.name)]));
}

// ── The fans of sales (names are read live: a version keeps none) ───────────

export interface HandinSaleFan {
  fanRef: string | null;
  name: string | null;
  username: string | null;
  alias: string | null;
}

export async function listHandinSaleFans(db: Database, transactionIds: readonly number[]): Promise<Map<number, HandinSaleFan>> {
  if (transactionIds.length === 0) return new Map();
  const result = await db.execute<Row>(sql`
    select t.id, f.platform_user_id as fan_ref,
      coalesce(nullif(btrim(f.display_name), ''), f.username) as name,
      f.username,
      nullif(btrim(pf.page_alias), '') as alias
    from transactions t
    left join fans f on f.id = t.fan_id
    left join page_fans pf on pf.platform_account_id = t.platform_account_id and pf.fan_id = t.fan_id
    where t.id = any(${ids([...new Set(transactionIds)])})`);
  return new Map(result.rows.map((row) => [num(row.id), {
    fanRef: text(row.fan_ref),
    name: text(row.name),
    username: text(row.username),
    alias: text(row.alias),
  }]));
}

/** The canonical kind of each sale (message_purchase, tip, …): a stored line keeps the rule's kind word. */
export async function listHandinSaleKinds(db: Database, transactionIds: readonly number[]): Promise<Map<number, string>> {
  if (transactionIds.length === 0) return new Map();
  const result = await db.execute<Row>(sql`
    select id, canonical_type::text as kind from transactions where id = any(${ids([...new Set(transactionIds)])})`);
  return new Map(result.rows.map((row) => [num(row.id), String(row.kind)]));
}

// ── The facts a line's «почему» shows (the same facts the rule reads, exposed) ──

/** Who last wrote to each sale's fan on its page before it, within `days`, and when; a sale with none is left out. */
export async function listHandinLastWrites(
  db: Database,
  input: { sales: ReadonlyArray<{ transactionId: number; pageId: number; fanRef: string; at: Date }>; days: number },
): Promise<Map<number, { userId: number; at: Date }>> {
  if (input.sales.length === 0) return new Map();
  // The same moment, the same tie-break and the owner passed over as the rule reads the last writer by
  // (`listSaleLastWriters`): the «почему» agrees with the rule.
  const send = sendBeforeSale(sql`make_interval(days => ${input.days})`);
  const result = await db.execute<Row>(sql`
    select s.id as transaction_id, w.user_id, w.sent_at
    from unnest(
      ${sql.param(input.sales.map((sale) => String(sale.transactionId)))}::bigint[],
      ${sql.param(input.sales.map((sale) => String(sale.pageId)))}::bigint[],
      ${sql.param(input.sales.map((sale) => sale.fanRef))}::text[],
      ${sql.param(input.sales.map((sale) => sale.at.toISOString()))}::timestamptz[]
    ) as s(id, page_id, fan_ref, at)
    join lateral (
      select a.user_id, ${send.sentAt} as sent_at from ${send.from}
      where ${send.where}
        and not ${isOwnerLogin(sql`a.user_id`)}
      order by ${send.sentAt} desc, a.observed_at desc, a.platform_message_id desc limit 1
    ) w on true`);
  return new Map(result.rows.map((row) => [num(row.transaction_id), { userId: num(row.user_id), at: date(row.sent_at) }]));
}

/**
 * A subscription that renews: the same fan's charge of the same price on the same page 27 to 32 days before, within
 * half an hour of the same time of day (as Gengar's report reads an auto-renewal of a tier). By sale: the charge before.
 */
export async function listHandinRenewals(db: Database, transactionIds: readonly number[]): Promise<Map<number, Date>> {
  if (transactionIds.length === 0) return new Map();
  const result = await db.execute<Row>(sql`
    select t.id, prev.occurred_at
    from transactions t
    join lateral (
      select p.occurred_at from transactions p
      where p.platform_account_id = t.platform_account_id and p.fan_id = t.fan_id and p.id <> t.id
        and p.canonical_type = 'subscription' and p.is_active and p.gross_amount_mills = t.gross_amount_mills
        and p.occurred_at >= t.occurred_at - interval '32 days 1 hour' and p.occurred_at <= t.occurred_at - interval '27 days'
        and least(
          mod(extract(epoch from (t.occurred_at - p.occurred_at))::numeric, 86400),
          86400 - mod(extract(epoch from (t.occurred_at - p.occurred_at))::numeric, 86400)
        ) <= 1800
      order by p.occurred_at desc limit 1
    ) prev on true
    where t.id = any(${ids([...new Set(transactionIds)])}) and t.canonical_type = 'subscription' and t.fan_id is not null`);
  return new Map(result.rows.map((row) => [num(row.id), date(row.occurred_at)]));
}

/** The sales that count in the newest version of another person's report, by sale: whose, which shift and date. */
export async function listHandinOtherReports(
  db: Database,
  input: { transactionIds: readonly number[]; exceptUserIds: readonly number[] },
): Promise<Map<number, Array<{ userId: number; shiftId: number; reportDate: string }>>> {
  if (input.transactionIds.length === 0) return new Map();
  const result = await db.execute<Row>(sql`
    select (line ->> 'transactionId')::bigint as transaction_id, h.user_id, h.shift_id, to_char(h.report_date, 'YYYY-MM-DD') as report_date
    from shift_handins h
    join shift_handin_versions v on v.handin_id = h.id and v.version = h.current_version
    cross join lateral jsonb_array_elements(v.lines) as line
    where h.state = 'submitted' and not (h.user_id = any(${ids(input.exceptUserIds)}))
      and (line ->> 'transactionId')::bigint = any(${ids(input.transactionIds)})
      and (coalesce((line ->> 'amountMills')::bigint, 0) > 0 or coalesce((line ->> 'claimedMills')::bigint, 0) > 0)`);
  const out = new Map<number, Array<{ userId: number; shiftId: number; reportDate: string }>>();
  for (const row of result.rows) {
    const list = out.get(num(row.transaction_id)) ?? [];
    list.push({ userId: num(row.user_id), shiftId: num(row.shift_id), reportDate: String(row.report_date) });
    out.set(num(row.transaction_id), list);
  }
  return out;
}

// ── Sales a person adds by hand («Добавить → продажу») ───────────────────────

export interface HandinSaleRow {
  transactionId: number;
  pageId: number;
  pageLabel: string;
  platform: string;
  modelSlug: string;
  modelName: string;
  kind: string;
  occurredAt: Date;
  netMills: number;
  fan: { fanRef: string | null; name: string | null; username: string | null; alias?: string | null };
  /** Its home as `sale_homes` keeps it; null — not computed yet. */
  home: { home: string; reason: string; pot: string | null; waitsUntil?: Date | null; shares: Array<{ userId: number; workRef: string | null; shiftId: number | null; mills: number }> } | null;
}

const SALE_SELECT = sql`
  select t.id, t.platform_account_id as page_id, p.label, p.platform, m.slug as model_slug, m.name as model_name,
    t.canonical_type::text as kind, t.occurred_at,
    t.creator_net_amount_mills as net, f.platform_user_id as fan_ref,
    coalesce(nullif(btrim(f.display_name), ''), f.username) as fan_name,
    f.username as fan_username,
    nullif(btrim(pf.page_alias), '') as fan_alias,
    h.home, h.reason, h.pot, h.waits_until, h.shares
  from transactions t
  join pages p on p.id = t.platform_account_id
  join models m on m.id = p.model_id
  left join fans f on f.id = t.fan_id
  left join page_fans pf on pf.platform_account_id = t.platform_account_id and pf.fan_id = t.fan_id
  left join sale_homes h on h.transaction_id = t.id`;

function saleOf(row: Row): HandinSaleRow {
  return {
    transactionId: num(row.id),
    pageId: num(row.page_id),
    pageLabel: String(row.label),
    platform: String(row.platform),
    modelSlug: String(row.model_slug),
    modelName: String(row.model_name),
    kind: String(row.kind),
    occurredAt: date(row.occurred_at),
    netMills: num(row.net),
    fan: { fanRef: text(row.fan_ref), name: text(row.fan_name), username: text(row.fan_username), alias: text(row.fan_alias) },
    home: row.home === null || row.home === undefined ? null : {
      home: String(row.home),
      reason: String(row.reason),
      pot: text(row.pot),
      waitsUntil: nullableDate(row.waits_until),
      shares: jsonArray<{ userId: number; workRef: string | null; shiftId: number | null; mills: number }>(row.shares),
    },
  };
}

/**
 * Which of these sales had at least one personal (non-mass) message from any of `userIds` to that fan on that page
 * before the sale: uses `(page_id, fan_ref)` on `client_send_attributions`.
 */
export async function listSalesMessagedByUsers(
  db: Database,
  input: {
    userIds: readonly number[];
    sales: ReadonlyArray<{ transactionId: number; pageId: number; fanRef: string; at: Date }>;
  },
): Promise<Set<number>> {
  if (input.userIds.length === 0 || input.sales.length === 0) return new Set();
  const result = await db.execute<Row>(sql`
    select s.id as transaction_id
    from unnest(
      ${sql.param(input.sales.map((sale) => String(sale.transactionId)))}::bigint[],
      ${sql.param(input.sales.map((sale) => String(sale.pageId)))}::bigint[],
      ${sql.param(input.sales.map((sale) => sale.fanRef))}::text[],
      ${sql.param(input.sales.map((sale) => sale.at.toISOString()))}::timestamptz[]
    ) as s(id, page_id, fan_ref, at)
    where exists (
      select 1 from client_send_attributions a
      where a.page_id = s.page_id and a.fan_ref = s.fan_ref
        and a.user_id = any(${ids(input.userIds)})
        and a.observed_at <= s.at
        and not exists (
          select 1 from message_archive m
          where m.account_id = a.page_id and m.platform = a.platform
            and m.message_ref = a.platform_message_id
            and coalesce(m.message_type, 1) = 2
        )
    )`);
  return new Set(result.rows.map((row) => num(row.transaction_id)));
}

/** Check the page grant against the stored transactions, including sales added to a shift from another page. */
export async function areHandinSalesOnPages(db: Database, transactionIds: readonly number[], pageIds: readonly number[]): Promise<boolean> {
  const distinct = [...new Set(transactionIds)];
  if (distinct.length === 0) return true;
  const result = await db.execute<{ covered: number }>(sql`
    select count(*)::int as covered from transactions
    where id = any(${ids(distinct)}) and platform_account_id = any(${ids(pageIds)})`);
  return result.rows[0]!.covered === distinct.length;
}

/** The sales named, with their homes: the lines a person added by hand. Money a fan paid only (no refund or reversal). */
export async function listHandinSalesByIds(db: Database, transactionIds: readonly number[]): Promise<HandinSaleRow[]> {
  if (transactionIds.length === 0) return [];
  const result = await db.execute<Row>(sql`${SALE_SELECT}
    where t.id = any(${ids([...new Set(transactionIds)])}) and ${STANDING_SALE}
    order by t.occurred_at, t.id`);
  return result.rows.map(saleOf);
}

const SALE_RULE_SINCE_ISO = "2026-11-02T00:00:00+03:00";

/**
 * SQL predicate matching `isTeamHiddenSaleHome` (`home === 'nobody'`) and failing closed on fresh post-rule sales
 * whose `sale_homes` row has not been computed yet (`home IS NULL`): excludes both before LIMIT/OFFSET so uncomputed
 * nobody sales never leak to chatters or team leads.
 */
export function teamVisibleSaleHomeSql(alias: SQL = sql`h`, txAlias: SQL = sql`t`): SQL {
  return sql`((${alias}.home is not null and ${alias}.home <> 'nobody') or ${txAlias}.occurred_at < ${SALE_RULE_SINCE_ISO}::timestamptz)`;
}

/** The sales of the pages in [from, to), the newest first, at most `limit`: what a person may add by hand. */
export async function listHandinSalesOnPages(
  db: Database,
  input: {
    pageIds: readonly number[];
    from: Date;
    to: Date;
    limit: number;
    hideNobody?: boolean;
    /** When `hideNobody` is set, still expose unclaimed `nobody` sales whose fan any of these users personally messaged before the sale. */
    includeNobodyForUserIds?: readonly number[];
  },
): Promise<HandinSaleRow[]> {
  if (input.pageIds.length === 0) return [];
  const allowMessagedNobody = input.hideNobody === true && input.includeNobodyForUserIds !== undefined && input.includeNobodyForUserIds.length > 0
    ? sql`or (h.home = 'nobody' and h.reason <> 'owner_nobody'
        and not exists (select 1 from sale_owner_decisions d where d.transaction_id = t.id and d.state = 'active')
        -- H8, as «Найти продажу»: a sale any handed-in report counts, or its holder gave to the pot, is no nobody's to take.
        and not exists (
          select 1 from shift_handins rh
          join shift_handin_versions rv on rv.handin_id = rh.id and rv.version = rh.current_version
          cross join lateral jsonb_array_elements(rv.lines) as rl
          where rh.state = 'submitted'
            and (rl ->> 'transactionId')::bigint = t.id and rl ->> 'alreadyIn' is null
            and coalesce((rl ->> 'amountMills')::bigint, 0) > 0)
        and not exists (select 1 from shift_handin_marks pm where pm.transaction_id = t.id and pm.statement = 'pot')
        and f.platform_user_id is not null
        and exists (
          select 1 from client_send_attributions a
          where a.page_id = t.platform_account_id and a.fan_ref = f.platform_user_id
            and a.user_id = any(${ids(input.includeNobodyForUserIds)})
            and a.observed_at <= t.occurred_at
            and not exists (
              select 1 from message_archive m
              where m.account_id = a.page_id and m.platform = a.platform
                and m.message_ref = a.platform_message_id
                and coalesce(m.message_type, 1) = 2
            )
        ))`
    : sql``;
  const visibleHome = input.hideNobody === true ? sql`and (${teamVisibleSaleHomeSql()} ${allowMessagedNobody})` : sql``;
  const result = await db.execute<Row>(sql`${SALE_SELECT}
    where t.platform_account_id = any(${ids(input.pageIds)}) and t.is_active and t.gross_amount_mills > 0
      and t.canonical_type in ('subscription', 'tip', 'message_purchase', 'post_purchase', 'stream_tip')
      and t.occurred_at >= ${input.from.toISOString()}::timestamptz and t.occurred_at < ${input.to.toISOString()}::timestamptz
      ${visibleHome}
    order by t.occurred_at desc, t.id desc
    limit ${input.limit}`);
  return result.rows.map(saleOf);
}

/**
 * Exact-match lookup for «Добавить продажу»: searches active sales strictly within the caller's granted pages, by the
 * platform's transaction reference OR by (fan + amountMills), since `since` when given (the caller's window). Returns up
 * to `limit` (default 2) rows so the caller distinguishes exact-1 from 0/>1 without ever exposing a candidate list. A
 * sale the newest version of any handed-in report already counts is not matched (H8), however old that report,
 * whoever's — the caller's own, this report included: `findOwnSalesForReportClaim` then says where it is theirs; a
 * colleague's: nobody's sale no more, a take of it is the board's word on its row, never a search. Nor one its holder
 * gave to the pot (the owner decides it).
 */
export async function findSalesForReportClaim(
  db: Database,
  input: {
    pageIds: readonly number[];
    transactionRef?: string | undefined;
    fan?: string | undefined;
    amountMills?: number | undefined;
    /** Only sales from this moment on. */
    since?: Date;
    limit?: number;
  },
): Promise<HandinSaleRow[]> {
  if (input.pageIds.length === 0) return [];
  const matchSql = reportClaimMatchSql(input);
  if (matchSql === null) return [];
  const result = await db.execute<Row>(sql`${SALE_SELECT}
    where t.platform_account_id = any(${ids(input.pageIds)})
      and t.is_active and t.gross_amount_mills > 0
      and t.canonical_type in ('subscription', 'tip', 'message_purchase', 'post_purchase', 'stream_tip')
      and h.home = 'nobody'
      ${input.since === undefined ? sql`` : sql`and t.occurred_at >= ${input.since.toISOString()}::timestamptz`}
      and not exists (select 1 from sale_owner_decisions d where d.transaction_id = t.id and d.state = 'active')
      and not exists (select 1 from sale_claims c where c.transaction_id = t.id and c.state = 'agreed')
      -- H8: a sale any handed-in report counts already (a colleague's, or the caller's own — this report's too: the
      -- second search says it is theirs) is no nobody's sale to take; nor one its holder gave to the pot (the owner's word).
      and not exists (
        select 1 from shift_handins rh
        join shift_handin_versions rv on rv.handin_id = rh.id and rv.version = rh.current_version
        cross join lateral jsonb_array_elements(rv.lines) as rl
        where rh.state = 'submitted'
          and (rl ->> 'transactionId')::bigint = t.id and rl ->> 'alreadyIn' is null
          and coalesce((rl ->> 'amountMills')::bigint, 0) > 0)
      and not exists (
        select 1 from shift_handin_marks pm
        where pm.transaction_id = t.id and pm.statement = 'pot')
      and ${matchSql}
    order by t.occurred_at desc, t.id desc
    limit ${input.limit ?? 2}`);
  return result.rows.map(saleOf);
}

/** Where a sale «Найти продажу» names already is the caller's own (`findOwnSalesForReportClaim`). */
export type OwnSaleOfReportClaim =
  | { transactionId: number; where: "report"; shiftId: number; reportDate: string }
  | { transactionId: number; where: "arriving" };

/** Caller's own already-counted or pending-delivery sale shown info-only in «Найти продажу» (H8-safe). */
export interface OwnSaleForClaimableRow {
  transactionId: number;
  pageLabel: string;
  platform: string;
  kind: string;
  occurredAt: Date;
  netMills: number;
  fan: { fanRef: string | null; name: string | null; username: string | null; alias: string | null };
  where: "report" | "arriving";
  shiftId: number | null;
  reportDate: string | null;
  /** `report` — what that report counts of the sale (its line's amount); `arriving` — null (the decision's share). */
  countedMills: number | null;
}

/**
 * Caller's own sales for «Найти продажу» (`shiftReportClaimable.own`, H8-safe):
 * 1) sales counted (`amountMills > 0`, `alreadyIn IS NULL`) in another submitted report of their logins since `since`;
 * 2) pending deliveries of active decisions (any sale date): the caller keeps those that wait for the person's shift
 *    (runtime `arrivingShares`).
 * Strictly limited to `pageIds` and `userIds`: reveals zero hidden nobody or colleague rows.
 */
export async function listOwnSalesForClaimable(
  db: Database,
  input: {
    pageIds: readonly number[];
    userIds: readonly number[];
    exceptHandinId: number | null;
    since: string;
    limit?: number;
  },
): Promise<OwnSaleForClaimableRow[]> {
  if (input.pageIds.length === 0 || input.userIds.length === 0) return [];
  const except = input.exceptHandinId === null ? sql`` : sql`and rh.id <> ${input.exceptHandinId}`;
  const result = await db.execute<Row>(sql`
    with reported as (
      select distinct on ((rl ->> 'transactionId')::bigint)
        (rl ->> 'transactionId')::bigint as transaction_id,
        'report' as place,
        rh.shift_id,
        to_char(rh.report_date, 'YYYY-MM-DD') as report_date,
        (rl ->> 'amountMills')::bigint as counted_mills
      from shift_handins rh
      join shift_handin_versions rv on rv.handin_id = rh.id and rv.version = rh.current_version
      cross join lateral jsonb_array_elements(rv.lines) as rl
      where rh.user_id = any(${ids(input.userIds)})
        and rh.state = 'submitted'
        ${except}
        and rh.report_date >= ${input.since}::date
        and rl ->> 'transactionId' is not null
        and rl ->> 'alreadyIn' is null
        and coalesce((rl ->> 'amountMills')::bigint, 0) > 0
      order by (rl ->> 'transactionId')::bigint, rh.report_date desc, rh.shift_id desc
    ), arriving as (
      select distinct
        d.transaction_id,
        'arriving' as place,
        null::bigint as shift_id,
        null::text as report_date,
        null::bigint as counted_mills
      from sale_owner_decisions d
      join sale_decision_deliveries x on x.decision_id = d.id
      where d.state = 'active'
        and x.state = 'pending'
        and x.recipient_user_id = any(${ids(input.userIds)})
        and not exists (select 1 from reported where reported.transaction_id = d.transaction_id)
    ), combined as (
      select * from reported union all select * from arriving
    )
    select c.place, c.shift_id, c.report_date, c.counted_mills,
      t.id, p.label, p.platform,
      t.canonical_type::text as kind, t.occurred_at,
      t.creator_net_amount_mills as net,
      f.platform_user_id as fan_ref,
      coalesce(nullif(btrim(f.display_name), ''), f.username) as fan_name,
      f.username as fan_username,
      nullif(btrim(pf.page_alias), '') as fan_alias
    from combined c
    join transactions t on t.id = c.transaction_id
    join pages p on p.id = t.platform_account_id
    left join fans f on f.id = t.fan_id
    left join page_fans pf on pf.platform_account_id = t.platform_account_id and pf.fan_id = t.fan_id
    where t.platform_account_id = any(${ids(input.pageIds)})
      and t.is_active and t.gross_amount_mills > 0
      and t.canonical_type in ('subscription', 'tip', 'message_purchase', 'post_purchase', 'stream_tip')
    order by t.occurred_at desc, t.id desc
    limit ${input.limit ?? 500}`);
  return result.rows.map((row) => ({
    transactionId: num(row.id),
    pageLabel: String(row.label),
    platform: String(row.platform),
    kind: String(row.kind),
    occurredAt: date(row.occurred_at),
    netMills: num(row.net),
    fan: { fanRef: text(row.fan_ref), name: text(row.fan_name), username: text(row.fan_username), alias: text(row.fan_alias) },
    where: String(row.place) === "report" ? "report" as const : "arriving" as const,
    shiftId: row.shift_id === null || row.shift_id === undefined ? null : num(row.shift_id),
    reportDate: text(row.report_date),
    countedMills: row.counted_mills === null || row.counted_mills === undefined ? null : num(row.counted_mills),
  }));
}

/**
 * «Найти продажу» found no nobody's sale (H8): the sale the words name may be the caller's own already — a line of a
 * handed-in report of their logins that counts it (`amountMills > 0`; any report, the one asked from included), or a
 * share given to them that waits for their next shift (a pending delivery of an active split, not handed to the owner:
 * the board's own rule, runtime `arrivingShares`; review 2026-12, R21). Only the caller's own rows, only within their
 * pages: what the answer tells them is theirs anyway, so nothing hidden leaks. The distinct sales found, at most `limit`.
 */
export async function findOwnSalesForReportClaim(
  db: Database,
  input: {
    pageIds: readonly number[];
    transactionRef?: string | undefined;
    fan?: string | undefined;
    amountMills?: number | undefined;
    /** The caller's logins. */
    userIds: readonly number[];
    limit?: number;
  },
): Promise<OwnSaleOfReportClaim[]> {
  if (input.pageIds.length === 0 || input.userIds.length === 0) return [];
  const matchSql = reportClaimMatchSql(input);
  if (matchSql === null) return [];
  const result = await db.execute<Row>(sql`
    with matched as (
      -- Every sale the words name (no cut before the caller's own rows are picked: the distinct ones are counted after).
      select t.id from transactions t
      left join fans f on f.id = t.fan_id
      left join page_fans pf on pf.platform_account_id = t.platform_account_id and pf.fan_id = t.fan_id
      where t.platform_account_id = any(${ids(input.pageIds)})
        and t.is_active and t.gross_amount_mills > 0
        and t.canonical_type in ('subscription', 'tip', 'message_purchase', 'post_purchase', 'stream_tip')
        and ${matchSql}
    ), found as (
      select distinct on (m.id) m.id as transaction_id, 'report' as place, rh.shift_id, to_char(rh.report_date, 'YYYY-MM-DD') as report_date
      from matched m
      join shift_handins rh on rh.user_id = any(${ids(input.userIds)}) and rh.state = 'submitted'
      join shift_handin_versions rv on rv.handin_id = rh.id and rv.version = rh.current_version
      cross join lateral jsonb_array_elements(rv.lines) as rl
      where (rl ->> 'transactionId')::bigint = m.id and rl ->> 'alreadyIn' is null and coalesce((rl ->> 'amountMills')::bigint, 0) > 0
      order by m.id, rh.report_date desc, rh.shift_id desc
    ), arriving as (
      select distinct m.id as transaction_id, 'arriving' as place, null::bigint as shift_id, null::text as report_date
      from matched m
      join sale_owner_decisions d on d.transaction_id = m.id and d.state = 'active' and d.kind = 'split'
      join sale_decision_deliveries x on x.decision_id = d.id and x.state = 'pending' and x.owner_since is null
        and x.recipient_user_id = any(${ids(input.userIds)})
      where not exists (select 1 from found where found.transaction_id = m.id)
    )
    select * from found union all select * from arriving
    order by transaction_id
    limit ${input.limit ?? 2}`);
  return result.rows.map((row) => (String(row.place) === "report"
    ? { transactionId: num(row.transaction_id), where: "report" as const, shiftId: num(row.shift_id), reportDate: String(row.report_date) }
    : { transactionId: num(row.transaction_id), where: "arriving" as const }));
}

/**
 * The words «Найти продажу» names a sale by, as SQL over `t` (transactions), `f` (fans), `pf` (page_fans); null — none.
 * A reference is the platform's own id of the sale, never Hub's (owner, 2026-12: Hub's ids run in order, so trying them
 * one by one would find every hidden sale).
 */
function reportClaimMatchSql(input: { transactionRef?: string | undefined; fan?: string | undefined; amountMills?: number | undefined }): SQL | null {
  const ref = input.transactionRef?.trim() ?? "";
  let matchSql: SQL;
  if (ref !== "") {
    matchSql = sql`t.transaction_id = ${ref}`;
  } else {
    const fan = (input.fan ?? "").trim().replace(/^@+/u, "");
    if (fan === "" || input.amountMills === undefined) return null;
    const fanWithoutTrailingSlash = fan.replace(/\/+$/u, "");
    // A note is matched only by a word with a letter or a digit: «+» or «+✅» is a mark thousands of fans share.
    const aliasMeaningful = /[\p{L}\p{N}]/u.test(fan);
    const aliasTrimmedMatch = fanWithoutTrailingSlash === "" || !aliasMeaningful
      ? sql`false`
      : sql`(nullif(rtrim(btrim(pf.page_alias), '/'), '') is not null
          and lower(rtrim(btrim(pf.page_alias), '/')) = lower(${fanWithoutTrailingSlash}))`;
    matchSql = sql`(lower(coalesce(f.username, '')) = lower(${fan})
      or lower(coalesce(btrim(f.display_name), '')) = lower(${fan})
      or f.platform_user_id = ${fan}
      or ('u' || f.platform_user_id) = ${fan}
      or ${aliasMeaningful ? sql`lower(coalesce(btrim(pf.page_alias), '')) = lower(${fan})` : sql`false`}
      or ${aliasTrimmedMatch}
      or (${aliasMeaningful ? sql`true` : sql`false`} and position('/' in coalesce(pf.page_alias, '')) > 0
        and length(btrim(split_part(btrim(pf.page_alias), '/', 1))) >= 2
        and lower(btrim(split_part(btrim(pf.page_alias), '/', 1))) = lower(${fan})))
      and (t.creator_net_amount_mills = ${input.amountMills} or t.gross_amount_mills = ${input.amountMills})`;
  }
  return matchSql;
}

/** A shift a delivered share may land in (runtime sale-landing.ts `landingShiftOf`). */
export interface RecipientOpenShift {
  shiftId: number;
  userId: number;
  state: "going" | "closed";
  reportDate: string;
  startedAt: Date;
  endedAt: Date;
  /** The pages it holds sales of (`salesFrom` set), in its order. */
  pages: string[];
}

/**
 * The living shifts of the logins handed in by the board (the right granted before the shift began) whose report is
 * still a draft (no report row yet, or an open one in phase `draft`): never one being checked, waiting for «Подтверждаю»
 * or counted. Oldest first, for the landing rule.
 */
export async function listRecipientOpenShifts(
  db: Database,
  input: { userIds: readonly number[] },
): Promise<RecipientOpenShift[]> {
  if (input.userIds.length === 0) return [];
  const result = await db.execute<Row>(sql`
    select s.id as shift_id, s.user_id, s.state, to_char(s.report_date, 'YYYY-MM-DD') as report_date, s.started_at, s.ended_at, s.pages
    from shifts s
    left join shift_handins h on h.shift_id = s.id
    where s.user_id = any(${ids(input.userIds)}) and s.state in ('going', 'closed')
      and exists (select 1 from person_logins l join person_rights r using (person_id)
        where l.user_id = s.user_id and r."right" = 'submits_shift' and r.granted_at <= s.started_at)
      and (h.id is null or (h.state = 'open' and h.phase = 'draft'))
    order by s.started_at asc, s.id asc`);
  return result.rows.map((row) => ({
    shiftId: num(row.shift_id),
    userId: num(row.user_id),
    state: row.state === "going" ? "going" as const : "closed" as const,
    reportDate: String(row.report_date),
    startedAt: date(row.started_at),
    endedAt: date(row.ended_at),
    pages: jsonArray<{ pageLabel?: string; salesFrom?: string | null }>(row.pages)
      .flatMap((page) => (page.salesFrom == null || page.pageLabel === undefined || page.pageLabel === "" ? [] : [String(page.pageLabel)])),
  }));
}

/**
 * «Продажи → Список продаж»: which of a team's sales a list shows, by their home as `sale_homes` keeps it (the wire's
 * names are the contract's, routes-sale-chain.ts). `mine` — a share is one of `userIds`'; `people` — a shift's or a
 * look-in's; `owner` — the owner decides; `pot`, `waiting` — the home of that name; `nobody` — a nobody's sale no
 * handed-in report counts; `none` — no home yet, or a sale before the rule.
 */
export const TEAM_SALE_HOME_FILTERS = ["all", "mine", "people", "owner", "pot", "waiting", "nobody", "none"] as const;
export type TeamSaleHomeFilter = (typeof TEAM_SALE_HOME_FILTERS)[number];

function teamSaleHomeSql(filter: Exclude<TeamSaleHomeFilter, "all">, userIds: readonly number[], from: Date) {
  switch (filter) {
    case "mine":
      return sql`exists (select 1 from jsonb_array_elements(h.shares) as share where (share ->> 'userId')::bigint = any(${ids(userIds)}))`;
    case "people":
      return sql`h.home in ('shift', 'visit')`;
    case "owner":
      return sql`h.home = 'decide'`;
    case "none":
      return sql`(h.home is null or h.home in ('before_rule', 'unknown'))`;
    case "nobody":
      // A nobody's sale a handed-in report counts by the person's word stays nobody's by the rule, but it is no open
      // nobody's sale: out, as the owner's «Отдать» list leaves it out. A version holding a sale of the window was
      // handed in after the sale, so the versions before `from` are not read.
      return sql`(h.home = 'nobody' and t.id not in (
        select (rl ->> 'transactionId')::bigint
        from shift_handins rh
        join shift_handin_versions rv on rv.handin_id = rh.id and rv.version = rh.current_version
        cross join lateral jsonb_array_elements(rv.lines) as rl
        where rh.state = 'submitted' and rv.submitted_at >= ${from.toISOString()}::timestamptz
          and rl ->> 'transactionId' is not null and rl ->> 'alreadyIn' is null
          and coalesce((rl ->> 'amountMills')::bigint, 0) > 0))`;
    default:
      return sql`h.home = ${filter}`;
  }
}

/**
 * The sales of the pages (every page: "all") in [from, to) with their homes, the newest first, a page of them; and how
 * many each filter holds over the whole window. Money a fan paid only.
 */
export async function listTeamSalesWithHomes(
  db: Database,
  input: { pageIds: "all" | readonly number[]; from: Date; to: Date; filter: TeamSaleHomeFilter; userIds: readonly number[]; limit: number; offset: number; hideNobody?: boolean },
): Promise<{ sales: HandinSaleRow[]; counts: Record<TeamSaleHomeFilter, number> }> {
  const counts = Object.fromEntries(TEAM_SALE_HOME_FILTERS.map((filter) => [filter, 0])) as Record<TeamSaleHomeFilter, number>;
  if (input.pageIds !== "all" && input.pageIds.length === 0) return { sales: [], counts };
  const pages = input.pageIds === "all" ? sql`true` : sql`t.platform_account_id = any(${ids(input.pageIds)})`;
  const visibleHome = input.hideNobody === true ? sql`and ${teamVisibleSaleHomeSql()}` : sql``;
  const where = sql`where ${pages} and t.is_active and t.gross_amount_mills > 0
      and t.canonical_type in ('subscription', 'tip', 'message_purchase', 'post_purchase', 'stream_tip')
      and t.occurred_at >= ${input.from.toISOString()}::timestamptz and t.occurred_at < ${input.to.toISOString()}::timestamptz
      ${visibleHome}`;
  const only = input.filter === "all" ? sql`` : sql`and ${teamSaleHomeSql(input.filter, input.userIds, input.from)}`;
  // Which sales, first: who bought and what of is asked of these alone, not of every sale of the window.
  const page = () => db.execute<Row>(sql`${SALE_SELECT}
    where t.id = any(array(
      select t.id from transactions t left join sale_homes h on h.transaction_id = t.id
      ${where} ${only}
      order by t.occurred_at desc, t.id desc
      limit ${input.limit} offset ${input.offset}))
    order by t.occurred_at desc, t.id desc`);
  const count = () => db.execute<Row>(sql`
    select count(*) as all_count,
      count(*) filter (where ${teamSaleHomeSql("mine", input.userIds, input.from)}) as mine,
      count(*) filter (where ${teamSaleHomeSql("people", input.userIds, input.from)}) as people,
      count(*) filter (where ${teamSaleHomeSql("owner", input.userIds, input.from)}) as owner,
      count(*) filter (where ${teamSaleHomeSql("pot", input.userIds, input.from)}) as pot,
      count(*) filter (where ${teamSaleHomeSql("waiting", input.userIds, input.from)}) as waiting,
      count(*) filter (where ${teamSaleHomeSql("nobody", input.userIds, input.from)}) as nobody,
      count(*) filter (where ${teamSaleHomeSql("none", input.userIds, input.from)}) as none
    from transactions t
    left join sale_homes h on h.transaction_id = t.id
    ${where}`);
  const [result, counted] = await Promise.all([page(), count()]);
  const row = counted.rows[0];
  if (row !== undefined) {
    for (const filter of TEAM_SALE_HOME_FILTERS) counts[filter] = num(filter === "all" ? row.all_count : row[filter]);
  }
  return { sales: result.rows.map(saleOf), counts };
}

/** The pages any of the logins may open (`user_page_assignments`). */
export async function listHandinAccessiblePageIds(db: Database, userIds: readonly number[]): Promise<number[]> {
  if (userIds.length === 0) return [];
  const result = await db.execute<Row>(sql`
    select distinct platform_account_id from user_page_assignments where user_id = any(${ids(userIds)})`);
  return result.rows.map((row) => num(row.platform_account_id));
}

// ── The history of the report ────────────────────────────────────────────────

/** One event of the report's history (object_events, 0382): who, on whose behalf, through which door. */
export async function insertHandinEvent(
  db: Database,
  input: {
    handinId: number;
    event: string;
    door: HandinDoor | "api" | "system";
    actorUserId: number | null;
    agentKeyId: number | null;
    onBehalfOfUserId: number | null;
    changes: Record<string, unknown>;
    at: Date;
  },
): Promise<void> {
  await db.execute(sql`
    insert into object_events (object_type, object_id, event, actor_user_id, actor_agent_key_id, on_behalf_of_user_id, door, changes, created_at)
    values ('shift_report', ${String(input.handinId)}, ${input.event}, ${input.agentKeyId === null ? input.actorUserId : null}, ${input.agentKeyId},
      ${input.onBehalfOfUserId}, ${input.door}, ${JSON.stringify(input.changes)}::jsonb, ${input.at.toISOString()}::timestamptz)`);
}

// ── The check «смена не сдана» ───────────────────────────────────────────────

export interface MissingHandinCandidate {
  shiftId: number;
  userId: number;
  startedAt: Date;
  endedAt: Date;
  reportDate: string;
  pageLabels: string[];
  personId: number;
  personName: string;
  submitsShiftSince: Date;
}

/**
 * Closed shifts that ended in [endedAfter, endedBefore) of people the check is for — a human, not the owner, with the
 * switch on since before the shift began and with pay terms — whose report is not submitted.
 */
export async function listMissingHandins(db: Database, input: { endedAfter: Date; endedBefore: Date }): Promise<MissingHandinCandidate[]> {
  const result = await db.execute<Row>(sql`
    select s.id as shift_id, s.user_id, s.started_at, s.ended_at, to_char(s.report_date, 'YYYY-MM-DD') as report_date,
      (select array_agg(page ->> 'pageLabel' order by page ->> 'pageLabel') from jsonb_array_elements(s.pages) as page) as page_labels,
      p.id as person_id, p.display_name, r.granted_at
    from shifts s
    join person_logins l on l.user_id = s.user_id
    join people p on p.id = l.person_id
    join person_rights r on r.person_id = p.id and r."right" = 'submits_shift'
    left join shift_handins h on h.shift_id = s.id
    where s.state = 'closed'
      and s.ended_at >= ${input.endedAfter.toISOString()}::timestamptz and s.ended_at < ${input.endedBefore.toISOString()}::timestamptz
      and p.kind = 'human' and p.role <> 'owner' and p.state <> 'left'
      and exists (select 1 from person_pay_terms t where t.person_id = p.id)
      and s.started_at >= r.granted_at
      -- A report handed in that waits for its check or its confirmation is not «не сдана» (0412).
      and (h.id is null or (h.state <> 'submitted' and h.phase = 'draft'))
    order by s.ended_at, s.id`);
  return result.rows.map((row) => ({
    shiftId: num(row.shift_id),
    userId: num(row.user_id),
    startedAt: date(row.started_at),
    endedAt: date(row.ended_at),
    reportDate: String(row.report_date),
    pageLabels: jsonArray<unknown>(row.page_labels).map(String),
    personId: num(row.person_id),
    personName: String(row.display_name),
    submitsShiftSince: date(row.granted_at),
  }));
}
