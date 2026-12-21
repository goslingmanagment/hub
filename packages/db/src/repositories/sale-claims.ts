import { sql } from "drizzle-orm";

import { livePageSql, liveUserSql, testPageSql, testUserSql } from "./realm.ts";
import { SALE_RULE_SINCE_DAY, enqueueSaleHomeRefreshForSales } from "./sale-homes.ts";
import type { Database } from "../client.ts";
import type { HandinVersionLine, HandinVersionOffPlatform, HandinVersionPage } from "./shift-handins.ts";

// Заявки и договорённости (0404; ecosystem plan 2026-11-12, package G): the
// statements of handed-in reports that touch another person, their answers,
// the owner's decisions of whose a sale is, and the owner's word on «мимо
// площадки». Raw SQL: the tables are the migration's alone. Nothing here is
// deleted: a claim is withdrawn or decided, a decision superseded.

type Row = Record<string, unknown>;

const num = (value: unknown) => Number(value);
const nullableNum = (value: unknown) => (value === null || value === undefined ? null : Number(value));
const date = (value: unknown) => (value instanceof Date ? value : new Date(String(value)));
const nullableDate = (value: unknown) => (value === null || value === undefined ? null : date(value));
const text = (value: unknown) => (value === null || value === undefined ? null : String(value));
const ids = (values: readonly number[]) => sql`${sql.param(values.map(String))}::bigint[]`;

function jsonOf<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined) return fallback;
  if (typeof value === "string") return JSON.parse(value) as T;
  return value as T;
}

// ── One at a time ────────────────────────────────────────────────────────────

/**
 * The writers of whose a sale is and of what a report counts of it take their turn: a decision made, replaced, cancelled
 * or tied to its sale, an agreement of two sides, and a hand-in — which writes what those give. Taken first in the
 * writer's transaction, before any row (so: this lock, then decisions and claims, then reports) and held to its commit.
 * Under it a hand-in reads what it writes from — the decisions and agreements of its sales, the person's other reports —
 * as it stays until it commits, and a decision finds every version handed in: neither writes over what the other has
 * just written, and two hand-ins of one person never take the same sale. Never across a call to the ledger.
 */
export async function lockSaleSettlements(db: Database): Promise<void> {
  await db.execute(sql`select pg_advisory_xact_lock(hashtextextended('sale_settlements', 0))`);
}

// ── The reports a claim is read from ─────────────────────────────────────────

/** The newest version of a handed-in report, with whose report it is. */
export interface CurrentReport {
  handinId: number;
  shiftId: number;
  userId: number;
  reportDate: string;
  versionId: number;
  version: number;
  submittedAt: Date;
  lines: HandinVersionLine[];
  pages: HandinVersionPage[];
  offPlatform: HandinVersionOffPlatform[];
}

/** The newest version of every report handed in whose report date is `since` or later (of the logins named, when given). */
export async function listCurrentReportsSince(db: Database, input: { since: string; handinIds?: readonly number[]; userIds?: readonly number[] }): Promise<CurrentReport[]> {
  const only = sql`${input.handinIds === undefined ? sql`` : sql`and h.id = any(${ids(input.handinIds)})`}
    ${input.userIds === undefined ? sql`` : sql`and h.user_id = any(${ids(input.userIds)})`}`;
  const result = await db.execute<Row>(sql`
    select h.id as handin_id, h.shift_id, h.user_id, to_char(h.report_date, 'YYYY-MM-DD') as report_date,
      v.id as version_id, v.version, v.submitted_at, v.lines, v.pages, v.off_platform
    from shift_handins h
    join shift_handin_versions v on v.handin_id = h.id and v.version = h.current_version
    where h.state = 'submitted' and h.report_date >= ${input.since}::date ${only}
    order by v.submitted_at, v.id`);
  return result.rows.map((row) => ({
    handinId: num(row.handin_id),
    shiftId: num(row.shift_id),
    userId: num(row.user_id),
    reportDate: String(row.report_date),
    versionId: num(row.version_id),
    version: num(row.version),
    submittedAt: date(row.submitted_at),
    lines: jsonOf<HandinVersionLine[]>(row.lines, []),
    pages: jsonOf<HandinVersionPage[]>(row.pages, []),
    offPlatform: jsonOf<HandinVersionOffPlatform[]>(row.off_platform, []),
  }));
}

/** The newest versions of every handed-in report that holds one of the sales (any report date). */
export async function listCurrentReportsOfSales(db: Database, transactionIds: readonly number[]): Promise<CurrentReport[]> {
  if (transactionIds.length === 0) return [];
  const result = await db.execute<Row>(sql`
    select h.id as handin_id, h.shift_id, h.user_id, to_char(h.report_date, 'YYYY-MM-DD') as report_date,
      v.id as version_id, v.version, v.submitted_at, v.lines, v.pages, v.off_platform
    from shift_handins h
    join shift_handin_versions v on v.handin_id = h.id and v.version = h.current_version
    where h.state = 'submitted' and exists (
      select 1 from jsonb_array_elements(v.lines) as line where (line ->> 'transactionId')::bigint = any(${ids(transactionIds)})
    )
    order by v.submitted_at, v.id`);
  return result.rows.map((row) => ({
    handinId: num(row.handin_id),
    shiftId: num(row.shift_id),
    userId: num(row.user_id),
    reportDate: String(row.report_date),
    versionId: num(row.version_id),
    version: num(row.version),
    submittedAt: date(row.submitted_at),
    lines: jsonOf<HandinVersionLine[]>(row.lines, []),
    pages: jsonOf<HandinVersionPage[]>(row.pages, []),
    offPlatform: jsonOf<HandinVersionOffPlatform[]>(row.off_platform, []),
  }));
}

// ── Claims ───────────────────────────────────────────────────────────────────

export type SaleClaimKind = "claim" | "double" | "imported" | "question";
export type SaleClaimState = "asked" | "agreed" | "owner" | "decided" | "withdrawn";
export type SaleClaimAnswer = "agree" | "disagree";
/**
 * `paid` — a take on a sale the colleague's report of an already paid day counts (0434): the owner's at once; `appeal` —
 * an appeal of Gengar's verdict (0452; written from PR-H3: until then read only, and read as `disagree` on the wire).
 */
export type SaleClaimEscalation = "disagree" | "silence" | "no_side" | "double" | "imported" | "question" | "paid" | "appeal";

export interface SaleClaimRow {
  id: number;
  transactionId: number | null;
  pageId: number | null;
  kind: SaleClaimKind;
  claimantUserId: number | null;
  claimantHandinId: number | null;
  claimantVersion: number | null;
  statement: "mine" | "share" | null;
  shareWithUserId: number | null;
  claimantNote: string | null;
  claimedAt: Date;
  sideUserId: number | null;
  sideShiftId: number | null;
  state: SaleClaimState;
  answer: SaleClaimAnswer | null;
  answerNote: string | null;
  answeredAt: Date | null;
  answeredByUserId: number | null;
  answeredByAgentKeyId: number | null;
  answerDoor: string | null;
  answerRef: string | null;
  escalatedAt: Date | null;
  escalatedWhy: SaleClaimEscalation | null;
  decisionId: number | null;
  closedAt: Date | null;
  ledgerQuestionId: number | null;
  question: string | null;
  whoText: string | null;
  ledgerRef: Record<string, unknown> | null;
  needsLink: boolean;
  createdAt: Date;
  /** A question the agent asked (kind question, 0408): of the owner or of the chatters; null — not a question. */
  askedOf: "owner" | "chatters" | null;
  sourceLink: string | null;
  askedByAgentKeyId: number | null;
  /** A question answered in words, with no decision to record. */
  answerText: string | null;
  /** A question closed without an answer: why. */
  closeNote: string | null;
  /**
   * version — born from a handed-in version; draft — asked from the draft at «Спросить» (the board, 0412); move — a
   * dispute of a board move or an appeal (0452: no claimant report, `claimantHandinId` null).
   */
  origin: "version" | "draft" | "move";
  /** A line-2 dispute: Gengar answers until then; null — none (0452). */
  arbiterUntil: Date | null;
  /**
   * Settled for the one who said it by their word alone, without the side's answer; the side may still object
   * («Не согласен», no deadline). Since 2026-11-21 a colleague's sale written to oneself («Моя», «Пополам с …») is
   * settled so at once (a take; the side is told, not asked); before, by a day of silence (0412). Null — not so.
   */
  silenceAt: Date | null;
}

const CLAIM_COLUMNS = sql`c.id, c.transaction_id, c.page_id, c.kind, c.claimant_user_id, c.claimant_handin_id, c.claimant_version, c.statement,
  c.share_with_user_id, c.claimant_note, c.claimed_at, c.side_user_id, c.side_shift_id, c.state, c.answer, c.answer_note, c.answered_at,
  c.answered_by_user_id, c.answered_by_agent_key_id, c.answer_door, c.answer_ref, c.escalated_at, c.escalated_why, c.decision_id,
  c.closed_at, c.ledger_question_id, c.question, c.who_text, c.ledger_ref, c.needs_link, c.created_at, c.asked_of, c.source_link,
  c.asked_by_agent_key_id, c.answer_text, c.close_note, c.origin, c.silence_at, c.arbiter_until`;

function claimOf(row: Row): SaleClaimRow {
  return {
    id: num(row.id),
    transactionId: nullableNum(row.transaction_id),
    pageId: nullableNum(row.page_id),
    kind: row.kind as SaleClaimKind,
    claimantUserId: nullableNum(row.claimant_user_id),
    claimantHandinId: nullableNum(row.claimant_handin_id),
    claimantVersion: nullableNum(row.claimant_version),
    statement: (row.statement ?? null) as SaleClaimRow["statement"],
    shareWithUserId: nullableNum(row.share_with_user_id),
    claimantNote: text(row.claimant_note),
    claimedAt: date(row.claimed_at),
    sideUserId: nullableNum(row.side_user_id),
    sideShiftId: nullableNum(row.side_shift_id),
    state: row.state as SaleClaimState,
    answer: (row.answer ?? null) as SaleClaimAnswer | null,
    answerNote: text(row.answer_note),
    answeredAt: nullableDate(row.answered_at),
    answeredByUserId: nullableNum(row.answered_by_user_id),
    answeredByAgentKeyId: nullableNum(row.answered_by_agent_key_id),
    answerDoor: text(row.answer_door),
    answerRef: text(row.answer_ref),
    escalatedAt: nullableDate(row.escalated_at),
    escalatedWhy: (row.escalated_why ?? null) as SaleClaimEscalation | null,
    decisionId: nullableNum(row.decision_id),
    closedAt: nullableDate(row.closed_at),
    ledgerQuestionId: nullableNum(row.ledger_question_id),
    question: text(row.question),
    whoText: text(row.who_text),
    ledgerRef: jsonOf<Record<string, unknown> | null>(row.ledger_ref, null),
    needsLink: Boolean(row.needs_link),
    createdAt: date(row.created_at),
    askedOf: (row.asked_of ?? null) as SaleClaimRow["askedOf"],
    sourceLink: text(row.source_link),
    askedByAgentKeyId: nullableNum(row.asked_by_agent_key_id),
    answerText: text(row.answer_text),
    closeNote: text(row.close_note),
    origin: row.origin === "draft" ? "draft" : row.origin === "move" ? "move" : "version",
    silenceAt: nullableDate(row.silence_at),
    arbiterUntil: nullableDate(row.arbiter_until),
  };
}

/** Claims by any of: ids, sales, pages, realm, the side, states; the newest first. */
export async function listSaleClaims(
  db: Database,
  input: {
    ids?: readonly number[];
    transactionIds?: readonly number[];
    sideUserIds?: readonly number[];
    involvingUserIds?: readonly number[];
    /** Access scope: filter to these pages in SQL BEFORE applying `limit`. */
    pageIds?: readonly number[];
    /** With `pageIds`: also include rows with `page_id is null` (owner's unlinked review; never for agent keys). */
    includeNullPage?: boolean;
    /** Realm wall in SQL, applied BEFORE `limit`. */
    realm?: "live" | "test";
    states?: readonly SaleClaimState[];
    kinds?: readonly SaleClaimKind[];
    /** Closed by one of these decisions. */
    decisionIds?: readonly number[];
    /** Settled without the side's answer at or after this moment (`silence_at`). */
    silenceSince?: Date;
    /** Routed to Gengar's line (0452 `arbiter_until` set), whether or not its deadline has passed. */
    withArbiter?: boolean;
    /** Maximum rows; pass `null` for no SQL cap when caller filters further before applying its own limit. */
    limit?: number | null;
  },
): Promise<SaleClaimRow[]> {
  if (input.pageIds !== undefined && input.pageIds.length === 0 && input.includeNullPage !== true) {
    return [];
  }
  const where = [sql`true`];
  if (input.ids !== undefined) where.push(sql`c.id = any(${ids(input.ids)})`);
  if (input.silenceSince !== undefined) where.push(sql`c.silence_at >= ${input.silenceSince.toISOString()}::timestamptz`);
  if (input.withArbiter === true) where.push(sql`c.arbiter_until is not null`);
  if (input.decisionIds !== undefined) where.push(sql`c.decision_id = any(${ids(input.decisionIds)})`);
  if (input.transactionIds !== undefined) where.push(sql`c.transaction_id = any(${ids(input.transactionIds)})`);
  if (input.sideUserIds !== undefined) where.push(sql`c.side_user_id = any(${ids(input.sideUserIds)})`);
  if (input.involvingUserIds !== undefined) {
    where.push(sql`(c.side_user_id = any(${ids(input.involvingUserIds)}) or c.claimant_user_id = any(${ids(input.involvingUserIds)}) or c.share_with_user_id = any(${ids(input.involvingUserIds)}))`);
  }
  if (input.pageIds !== undefined) {
    if (input.pageIds.length === 0) {
      where.push(sql`c.page_id is null`);
    } else if (input.includeNullPage === true) {
      where.push(sql`(c.page_id = any(${ids(input.pageIds)}) or c.page_id is null)`);
    } else {
      where.push(sql`c.page_id = any(${ids(input.pageIds)})`);
    }
  }
  if (input.realm === "live") {
    where.push(sql`${livePageSql(sql`c.page_id`)} and ${liveUserSql(sql`c.claimant_user_id`)} and ${liveUserSql(sql`c.side_user_id`)} and ${liveUserSql(sql`c.share_with_user_id`)}`);
  } else if (input.realm === "test") {
    where.push(sql`(${testPageSql(sql`c.page_id`)} or ${testUserSql(sql`c.claimant_user_id`)} or ${testUserSql(sql`c.side_user_id`)} or ${testUserSql(sql`c.share_with_user_id`)})`);
  }
  if (input.states !== undefined) where.push(sql`c.state = any(${sql.param([...input.states])}::text[])`);
  if (input.kinds !== undefined) where.push(sql`c.kind = any(${sql.param([...input.kinds])}::text[])`);
  const cap = input.limit === null ? sql`` : sql`limit ${input.limit ?? 5000}`;
  const result = await db.execute<Row>(sql`
    select ${CLAIM_COLUMNS} from sale_claims c where ${sql.join(where, sql` and `)}
    order by c.id desc ${cap}`);
  return result.rows.map(claimOf);
}

/** A take's effect on the side, across their logins. Use the versions the take wrote and their predecessors,
 * never today's report or sale home (both already follow the take). A withdrawn claim can be reused: match the
 * settlement time too. With no side report, the claimant's original version still names the rule's holder. */
export async function listTakeNoticeFacts(db: Database, claimIds: readonly number[]) {
  if (claimIds.length === 0) return new Map<number, TakeNoticeFacts>();
  const result = await db.execute<Row>(sql`
    select c.id,
      (select sum((prev.line ->> 'amountMills')::bigint) > sum((next.line ->> 'amountMills')::bigint)
       from shift_handin_versions v
       join shift_handins h on h.id = v.handin_id
       join shift_handin_versions p on p.handin_id = v.handin_id and p.version = v.version - 1
       cross join lateral jsonb_array_elements(p.lines) prev(line)
       cross join lateral jsonb_array_elements(v.lines) next(line)
       where v.submitted_at = c.silence_at and v.made_for ->> 'claimId' = c.id::text
         and v.made_for ->> 'outcome' = 'taken'
         and (h.user_id = c.side_user_id or h.user_id in (
           select b.user_id from person_logins a join person_logins b using (person_id) where a.user_id = c.side_user_id))
         and prev.line ->> 'transactionId' = c.transaction_id::text
         and next.line ->> 'transactionId' = c.transaction_id::text) as reduced,
      (select line -> 'rule' from shift_handin_versions v cross join lateral jsonb_array_elements(v.lines) line
       where v.handin_id = c.claimant_handin_id and v.version = c.claimant_version
         and line ->> 'transactionId' = c.transaction_id::text limit 1) as rule
    from sale_claims c where c.id = any(${ids(claimIds)})
      and c.state = 'agreed' and c.silence_at is not null and c.answer is null`);
  return new Map<number, TakeNoticeFacts>(result.rows.map((row) => [num(row.id), {
    reduced: row.reduced === null ? null : Boolean(row.reduced),
    rule: jsonOf<HandinVersionLine["rule"] | null>(row.rule, null),
  }]));
}

export interface TakeNoticeFacts {
  reduced: boolean | null;
  rule: HandinVersionLine["rule"] | null;
}

/** A claim, `lock` for a write. */
export async function findSaleClaim(db: Database, id: number, options: { lock?: boolean } = {}): Promise<SaleClaimRow | null> {
  const result = await db.execute<Row>(sql`select ${CLAIM_COLUMNS} from sale_claims c where c.id = ${id} ${options.lock ? sql`for update` : sql``}`);
  return result.rows[0] === undefined ? null : claimOf(result.rows[0]);
}

export interface SaleClaimInsert {
  transactionId: number | null;
  pageId: number | null;
  kind: SaleClaimKind;
  claimantUserId: number | null;
  claimantHandinId: number | null;
  claimantVersion: number | null;
  statement: "mine" | "share" | null;
  shareWithUserId: number | null;
  claimantNote: string | null;
  claimedAt: Date;
  sideUserId: number | null;
  sideShiftId: number | null;
  state: SaleClaimState;
  escalatedAt?: Date | null;
  escalatedWhy?: SaleClaimEscalation | null;
  ledgerQuestionId?: number | null;
  question?: string | null;
  whoText?: string | null;
  ledgerRef?: Record<string, unknown> | null;
  decisionId?: number | null;
  closedAt?: Date | null;
  answer?: SaleClaimAnswer | null;
  answerNote?: string | null;
  answeredAt?: Date | null;
  /** A question the agent asks (kind question). */
  askedOf?: "owner" | "chatters" | null;
  sourceLink?: string | null;
  askedByAgentKeyId?: number | null;
  /**
   * «Спросить» on the draft (0412); `move` — «Спор» on a sale of the board (the sale game, 0452: no claimant report, the
   * claimant's handin is always null); absent — a version's.
   */
  origin?: "version" | "draft" | "move";
  /** A dispute of two board chatters waiting for Gengar's decision until this moment (0452): hidden from the decider meanwhile. */
  arbiterUntil?: Date | null;
}

/** A new claim; a claim of the same report, sale and side already there — null (nothing written). */
export async function insertSaleClaim(db: Database, input: SaleClaimInsert, at: Date): Promise<SaleClaimRow | null> {
  // A dispute of the board names no report of the claimant (0452 `sale_claims_report_check`): never one by mistake.
  if (input.origin === "move" && input.claimantHandinId !== null) input = { ...input, claimantHandinId: null, claimantVersion: null };
  const result = await db.execute<Row>(sql`
    with inserted as (
      insert into sale_claims (transaction_id, page_id, kind, claimant_user_id, claimant_handin_id, claimant_version, statement,
        share_with_user_id, claimant_note, claimed_at, side_user_id, side_shift_id, state, escalated_at, escalated_why, ledger_question_id,
        question, who_text, ledger_ref, needs_link, decision_id, closed_at, answer, answer_note, answered_at, created_at, updated_at,
        asked_of, source_link, asked_by_agent_key_id, origin, arbiter_until)
      values (${input.transactionId}, ${input.pageId}, ${input.kind}, ${input.claimantUserId}, ${input.claimantHandinId}, ${input.claimantVersion},
        ${input.statement}, ${input.shareWithUserId}, ${input.claimantNote}, ${input.claimedAt.toISOString()}::timestamptz, ${input.sideUserId},
        ${input.sideShiftId}, ${input.state}, ${input.escalatedAt?.toISOString() ?? null}::timestamptz, ${input.escalatedWhy ?? null},
        ${input.ledgerQuestionId ?? null}, ${input.question ?? null}, ${input.whoText ?? null},
        ${input.ledgerRef == null ? null : JSON.stringify(input.ledgerRef)}::jsonb, ${input.transactionId === null}, ${input.decisionId ?? null},
        ${input.closedAt?.toISOString() ?? null}::timestamptz, ${input.answer ?? null}, ${input.answerNote ?? null},
        ${input.answeredAt?.toISOString() ?? null}::timestamptz, ${at.toISOString()}::timestamptz, ${at.toISOString()}::timestamptz,
        ${input.askedOf ?? null}, ${input.sourceLink ?? null}, ${input.askedByAgentKeyId ?? null}, ${input.origin ?? "version"},
        ${input.arbiterUntil?.toISOString() ?? null}::timestamptz)
      on conflict do nothing
      returning id, transaction_id
    ), queued as (
      insert into sale_home_refresh_due (day, generation, queued_at)
      select d.day, 1, statement_timestamp()
      from (
        select (t.occurred_at at time zone 'Europe/Moscow')::date as day
        from inserted i join transactions t on t.id = i.transaction_id
        union
        select (h.occurred_at at time zone 'Europe/Moscow')::date as day
        from inserted i join sale_homes h on h.transaction_id = i.transaction_id
      ) d
      where d.day >= ${SALE_RULE_SINCE_DAY}::date
      order by d.day
      on conflict (day) do update set
        generation = sale_home_refresh_due.generation + 1,
        queued_at = clock_timestamp()
    )
    select id from inserted`);
  const id = result.rows[0]?.id;
  if (id === undefined) return null;
  return findSaleClaim(db, num(id));
}

/**
 * Changes a claim: the fields given, and when. `ifState` — only while the claim is in the state the caller read it in
 * (or in one of the states named): a writer outside the settlements' turn (the claims' pass) never writes over what was
 * committed after its read, and a claim is closed once. False — nothing was changed: no such claim, or it is in another
 * state now.
 */
export async function updateSaleClaim(
  db: Database,
  id: number,
  patch: Partial<Pick<SaleClaimRow,
    "state" | "answer" | "answerNote" | "answeredAt" | "answeredByUserId" | "answeredByAgentKeyId" | "answerDoor" | "answerRef"
    | "escalatedAt" | "escalatedWhy" | "decisionId" | "closedAt" | "claimantVersion" | "claimantNote" | "sideShiftId" | "transactionId" | "pageId"
    | "answerText" | "closeNote" | "question" | "silenceAt" | "statement" | "shareWithUserId" | "sideUserId" | "arbiterUntil">>,
  at: Date,
  options: { ifState?: SaleClaimState | readonly SaleClaimState[] } = {},
): Promise<boolean> {
  const sets = [sql`updated_at = ${at.toISOString()}::timestamptz`];
  const put = (column: string, value: unknown, cast = "") => sets.push(sql`${sql.raw(column)} = ${value}${sql.raw(cast)}`);
  const iso = (value: Date | null | undefined) => (value == null ? null : value.toISOString());
  if (patch.state !== undefined) put("state", patch.state);
  if (patch.answer !== undefined) put("answer", patch.answer);
  if (patch.answerNote !== undefined) put("answer_note", patch.answerNote);
  if (patch.answeredAt !== undefined) put("answered_at", iso(patch.answeredAt), "::timestamptz");
  if (patch.answeredByUserId !== undefined) put("answered_by_user_id", patch.answeredByUserId);
  if (patch.answeredByAgentKeyId !== undefined) put("answered_by_agent_key_id", patch.answeredByAgentKeyId);
  if (patch.answerDoor !== undefined) put("answer_door", patch.answerDoor);
  if (patch.answerRef !== undefined) put("answer_ref", patch.answerRef);
  if (patch.escalatedAt !== undefined) put("escalated_at", iso(patch.escalatedAt), "::timestamptz");
  if (patch.escalatedWhy !== undefined) put("escalated_why", patch.escalatedWhy);
  if (patch.decisionId !== undefined) put("decision_id", patch.decisionId);
  if (patch.closedAt !== undefined) put("closed_at", iso(patch.closedAt), "::timestamptz");
  if (patch.claimantVersion !== undefined) put("claimant_version", patch.claimantVersion);
  if (patch.claimantNote !== undefined) put("claimant_note", patch.claimantNote);
  if (patch.sideShiftId !== undefined) put("side_shift_id", patch.sideShiftId);
  if (patch.transactionId !== undefined) {
    put("transaction_id", patch.transactionId);
    put("needs_link", patch.transactionId === null);
  }
  if (patch.pageId !== undefined) put("page_id", patch.pageId);
  if (patch.answerText !== undefined) put("answer_text", patch.answerText);
  if (patch.closeNote !== undefined) put("close_note", patch.closeNote);
  if (patch.question !== undefined) put("question", patch.question);
  if (patch.silenceAt !== undefined) put("silence_at", iso(patch.silenceAt), "::timestamptz");
  if (patch.statement !== undefined) put("statement", patch.statement);
  if (patch.shareWithUserId !== undefined) put("share_with_user_id", patch.shareWithUserId);
  if (patch.sideUserId !== undefined) put("side_user_id", patch.sideUserId);
  if (patch.arbiterUntil !== undefined) put("arbiter_until", iso(patch.arbiterUntil), "::timestamptz");
  const only = options.ifState === undefined ? sql``
    : typeof options.ifState === "string" ? sql` and state = ${options.ifState}`
      : sql` and state = any(${sql.param([...options.ifState])}::text[])`;
  const affectsRule = patch.state !== undefined || patch.statement !== undefined || patch.shareWithUserId !== undefined || patch.transactionId !== undefined;
  if (!affectsRule) {
    const result = await db.execute<Row>(sql`update sale_claims set ${sql.join(sets, sql`, `)} where id = ${id}${only}`);
    return (result.rowCount ?? 0) > 0;
  }
  const result = await db.execute<Row>(sql`
    with updated as (
      update sale_claims set ${sql.join(sets, sql`, `)} where id = ${id}${only} returning id, transaction_id
    ), queued as (
      insert into sale_home_refresh_due (day, generation, queued_at)
      select d.day, 1, statement_timestamp()
      from (
        select (t.occurred_at at time zone 'Europe/Moscow')::date as day
        from updated u join transactions t on t.id = u.transaction_id
        union
        select (h.occurred_at at time zone 'Europe/Moscow')::date as day
        from updated u join sale_homes h on h.transaction_id = u.transaction_id
      ) d
      where d.day >= ${SALE_RULE_SINCE_DAY}::date
      order by d.day
      on conflict (day) do update set
        generation = sale_home_refresh_due.generation + 1,
        queued_at = clock_timestamp()
    )
    select id from updated`);
  return result.rows.length > 0;
}

/**
 * The claims a decision closed, closed by another now (a decision written again as it was, under a new id: the move
 * over it undone): its people read it as the same one. In the caller's transaction. The number moved.
 */
export async function relinkClosedSaleClaims(db: Database, input: { fromDecisionId: number; toDecisionId: number; at: Date }): Promise<number> {
  const result = await db.execute<Row>(sql`
    update sale_claims set decision_id = ${input.toDecisionId}, updated_at = ${input.at.toISOString()}::timestamptz
    where decision_id = ${input.fromDecisionId} and state not in ('asked', 'owner', 'agreed')`);
  return result.rowCount ?? 0;
}

/**
 * The decider's disputes whose time on Gengar's line is over (`arbiter_until` at or before `before`; every one when
 * `before` is null — the setting is 0): no longer routed, so a setting turned on again never hides them. The ids.
 */
export async function clearSaleClaimsArbiter(db: Database, input: { before: Date | null; at: Date }): Promise<number[]> {
  const result = await db.execute<Row>(sql`
    update sale_claims set arbiter_until = null, updated_at = ${input.at.toISOString()}::timestamptz
    where state = 'owner' and arbiter_until is not null
      ${input.before === null ? sql`` : sql`and arbiter_until <= ${input.before.toISOString()}::timestamptz`}
    returning id`);
  return result.rows.map((row) => num(row.id));
}

/**
 * A withdrawn claim its report makes again: the same row is the claim again (there is one row per report, sale and
 * side), written as a new one would be — the kind and the word, the note, the version and the moment of now, asked of
 * the side or the owner's at once — and with nothing of its first life: no answer, no decision, not settled, not
 * closed, and asked now (`created_at`). `keepAnswer` — the side's answer of its first life stays (their «Не согласен»
 * to a word then taken back and now said again: the decider reads it). False — it is not withdrawn: nothing changed.
 */
export async function reopenSaleClaim(
  db: Database,
  id: number,
  input: Pick<SaleClaimInsert, "pageId" | "kind" | "claimantVersion" | "statement" | "shareWithUserId" | "claimantNote" | "claimedAt" | "sideShiftId" | "state">
    & { escalatedAt: Date | null; escalatedWhy: SaleClaimEscalation | null; keepAnswer?: boolean },
  at: Date,
): Promise<boolean> {
  const now = at.toISOString();
  const answer = input.keepAnswer === true ? sql`` : sql`
      answer = null, answer_note = null, answered_at = null, answered_by_user_id = null, answered_by_agent_key_id = null,
      answer_door = null, answer_ref = null,`;
  const result = await db.execute<Row>(sql`
    with reopened as (
      update sale_claims set page_id = ${input.pageId}, kind = ${input.kind}, claimant_version = ${input.claimantVersion},
        statement = ${input.statement}, share_with_user_id = ${input.shareWithUserId}, claimant_note = ${input.claimantNote},
        claimed_at = ${input.claimedAt.toISOString()}::timestamptz, side_shift_id = ${input.sideShiftId}, state = ${input.state},
        escalated_at = ${input.escalatedAt?.toISOString() ?? null}::timestamptz, escalated_why = ${input.escalatedWhy},${answer}
        decision_id = null, closed_at = null, silence_at = null,
        created_at = ${now}::timestamptz, updated_at = ${now}::timestamptz
      where id = ${id} and state = 'withdrawn' and kind in ('claim', 'double')
      returning id, transaction_id
    ), queued as (
      insert into sale_home_refresh_due (day, generation, queued_at)
      select d.day, 1, statement_timestamp()
      from (
        select (t.occurred_at at time zone 'Europe/Moscow')::date as day
        from reopened r join transactions t on t.id = r.transaction_id
        union
        select (h.occurred_at at time zone 'Europe/Moscow')::date as day
        from reopened r join sale_homes h on h.transaction_id = r.transaction_id
      ) d
      where d.day >= ${SALE_RULE_SINCE_DAY}::date
      order by d.day
      on conflict (day) do update set
        generation = sale_home_refresh_due.generation + 1,
        queued_at = clock_timestamp()
    )
    select id from reopened`);
  return result.rows.length > 0;
}

// ── The owner's decisions ────────────────────────────────────────────────────

export type SaleDecisionKind = "split" | "nobody" | "pot" | "off_platform";
export type SaleDecisionOutcome = "first" | "second" | "half" | "nobody" | "imported" | "said";

export interface SaleDecisionRow {
  id: number;
  transactionId: number | null;
  pageId: number | null;
  kind: SaleDecisionKind;
  shares: Array<{ userId: number; percent: number }>;
  pot: string | null;
  outcome: SaleDecisionOutcome;
  ruleHome: string | null;
  note: string | null;
  decidedByUserId: number | null;
  decidedAt: Date;
  saidBy: string | null;
  source: "dispute" | "ledger" | "agent";
  ledgerDecisionId: number | null;
  /** The words that name a sale not tied yet (page, fan reference, moment, net): the ledger's, or the agent's. */
  ledgerRef: Record<string, unknown> | null;
  needsLink: boolean;
  state: "active" | "superseded" | "cancelled";
  /** Recorded «со слов» (0408): when it was said, the message, the key; cancelled; taken into a post-based report. */
  saidAt: Date | null;
  sourceLink: string | null;
  agentKeyId: number | null;
  cancelledAt: Date | null;
  cancelNote: string | null;
  appliedUserId: number | null;
  appliedReportDate: string | null;
  appliedAt: Date | null;
  supersededAt: Date | null;
  /** Recorded «со слов» (0439): the Telegram id of the message's sender; null — none recorded. */
  saidByTelegramId: number | null;
  /**
   * The dispute ladder's line (0452): 1 — the chatters themselves (a board move), 2 — Gengar's verdict, 3 — the owner or
   * the lead (`deciderOf`); null — a decision written before the column.
   */
  line: 1 | 2 | 3 | null;
  /** A board move's author (line 1); null — not a move. */
  movedByUserId: number | null;
  /** The decision a move replaced (its undo restores it); null — none. */
  replacesDecisionId: number | null;
  /** A verdict's one announcement to the team's chat was reserved then; null — not announced. */
  announcedAt: Date | null;
}

const DECISION_COLUMNS = sql`d.id, d.transaction_id, d.page_id, d.kind, d.shares, d.pot, d.outcome, d.rule_home, d.note, d.decided_by_user_id,
  d.decided_at, d.said_by, d.source, d.ledger_decision_id, d.ledger_ref, d.needs_link, d.state, d.said_at, d.source_link, d.agent_key_id,
  d.cancelled_at, d.cancel_note, d.applied_user_id, to_char(d.applied_report_date, 'YYYY-MM-DD') as applied_report_date, d.applied_at, d.superseded_at,
  d.said_by_telegram_id, d.line, d.moved_by_user_id, d.replaces_decision_id, d.announced_at`;

const lineOf = (value: unknown): SaleDecisionRow["line"] => {
  const line = nullableNum(value);
  return line === 1 || line === 2 || line === 3 ? line : null;
};

function decisionOf(row: Row): SaleDecisionRow {
  return {
    id: num(row.id),
    transactionId: nullableNum(row.transaction_id),
    pageId: nullableNum(row.page_id),
    kind: row.kind as SaleDecisionKind,
    shares: jsonOf<Array<{ userId: number; percent: number }>>(row.shares, []).map((share) => ({ userId: Number(share.userId), percent: Number(share.percent) })),
    pot: text(row.pot),
    outcome: row.outcome as SaleDecisionOutcome,
    ruleHome: text(row.rule_home),
    note: text(row.note),
    decidedByUserId: nullableNum(row.decided_by_user_id),
    decidedAt: date(row.decided_at),
    saidBy: text(row.said_by),
    source: row.source as SaleDecisionRow["source"],
    ledgerDecisionId: nullableNum(row.ledger_decision_id),
    ledgerRef: jsonOf<Record<string, unknown> | null>(row.ledger_ref, null),
    needsLink: Boolean(row.needs_link),
    state: row.state as SaleDecisionRow["state"],
    saidAt: nullableDate(row.said_at),
    sourceLink: text(row.source_link),
    agentKeyId: nullableNum(row.agent_key_id),
    cancelledAt: nullableDate(row.cancelled_at),
    cancelNote: text(row.cancel_note),
    appliedUserId: nullableNum(row.applied_user_id),
    appliedReportDate: text(row.applied_report_date),
    appliedAt: nullableDate(row.applied_at),
    supersededAt: nullableDate(row.superseded_at),
    saidByTelegramId: nullableNum(row.said_by_telegram_id),
    line: lineOf(row.line),
    movedByUserId: nullableNum(row.moved_by_user_id),
    replacesDecisionId: nullableNum(row.replaces_decision_id),
    announcedAt: nullableDate(row.announced_at),
  };
}

/** The active decisions of the sales named, by sale. */
export async function listActiveSaleDecisions(db: Database, transactionIds: readonly number[]): Promise<Map<number, SaleDecisionRow>> {
  if (transactionIds.length === 0) return new Map();
  const result = await db.execute<Row>(sql`
    select ${DECISION_COLUMNS} from sale_owner_decisions d
    where d.state = 'active' and d.transaction_id = any(${ids([...new Set(transactionIds)])})`);
  return new Map(result.rows.map((row) => {
    const decision = decisionOf(row);
    return [decision.transactionId!, decision];
  }));
}

/** Decisions by id, sale or source; the newest first. */
export async function listSaleDecisions(
  db: Database,
  input: {
    ids?: readonly number[]; transactionIds?: readonly number[]; needsLink?: boolean; activeOnly?: boolean; userIds?: readonly number[]; limit?: number;
    /** Only active and not taken into a report yet. */
    open?: boolean;
    /** Decided (or said) on this day or later. */
    since?: Date;
    /** Filter by page realm in SQL. */
    realm?: "live" | "test";
    /** Of these lines of the dispute ladder only (0452). */
    lines?: ReadonlyArray<1 | 2 | 3>;
    /** Not announced to the team's chat yet (0452 `announced_at`). */
    unannounced?: boolean;
    /** Access scope: of these pages only, applied in SQL before `limit`. */
    pageIds?: readonly number[];
  },
): Promise<SaleDecisionRow[]> {
  if (input.pageIds !== undefined && input.pageIds.length === 0) return [];
  const where = [sql`true`];
  if (input.lines !== undefined) where.push(sql`d.line = any(${sql.param([...input.lines])}::smallint[])`);
  if (input.unannounced === true) where.push(sql`d.announced_at is null`);
  if (input.pageIds !== undefined) where.push(sql`d.page_id = any(${ids(input.pageIds)})`);
  if (input.open === true) where.push(sql`d.state = 'active' and d.applied_at is null and (
    not exists (select 1 from sale_decision_deliveries x where x.decision_id = d.id)
    or exists (select 1 from sale_decision_deliveries x where x.decision_id = d.id and x.state = 'pending'))`);
  if (input.since !== undefined) where.push(sql`coalesce(d.said_at, d.decided_at) >= ${input.since.toISOString()}::timestamptz`);
  if (input.ids !== undefined) where.push(sql`d.id = any(${ids(input.ids)})`);
  if (input.transactionIds !== undefined) where.push(sql`d.transaction_id = any(${ids(input.transactionIds)})`);
  if (input.needsLink !== undefined) where.push(sql`d.needs_link = ${input.needsLink}`);
  if (input.activeOnly === true) where.push(sql`d.state = 'active'`);
  if (input.realm !== undefined) {
    const page = sql`coalesce(d.page_id, (select p.id from pages p where p.label = d.ledger_ref->>'pageLabel'))`;
    where.push(input.realm === "test" ? testPageSql(page) : livePageSql(page));
  }
  if (input.userIds !== undefined) {
    where.push(sql`exists (select 1 from jsonb_array_elements(d.shares) as s where (s ->> 'userId')::bigint = any(${ids(input.userIds)}))`);
  }
  const result = await db.execute<Row>(sql`
    select ${DECISION_COLUMNS} from sale_owner_decisions d where ${sql.join(where, sql` and `)}
    order by d.id desc limit ${input.limit ?? 5000}`);
  return result.rows.map(decisionOf);
}

/** Only decisions created or linked through the settlement path schedule new deliveries (idempotent). */
export async function scheduleSaleDeliveries(db: Database, decision: SaleDecisionRow): Promise<void> {
  if (decision.kind !== "split" || decision.pageId === null) return;
  const users = [...new Set(decision.shares.filter((share) => share.percent > 0).map((share) => share.userId))];
  if (users.length === 0) return;
  const valid = await db.execute<{ n: string | number }>(sql`
    select count(*)::int as n from users u where u.id = any(${ids(users)})
      and ${testUserSql(sql`u.id`)} = ${testPageSql(sql`${decision.pageId}::bigint`)}`);
  if (num(valid.rows[0]?.n ?? 0) !== users.length) throw new Error("A decision recipient is outside the sale's realm");
  // If an imported unlinked decision was ALREADY marked applied before linking (sale-claims-import.ts),
  // carry that receipt into the recipient's delivery state so linking never double-delivers an already-counted share.
  if (decision.appliedAt !== null) {
    if (decision.appliedUserId === null) {
      // Unknown recipient on a multi-way split: leave delivery rows uncreated so it stays on legacy applied_at
      // for manual verification instead of blindly scheduling pending deliveries.
      if (users.length > 1) return;
      await db.execute(sql`
        insert into sale_decision_deliveries (decision_id, recipient_user_id, state, report_date)
        select ${decision.id}, u.id, 'applied', ${decision.appliedReportDate}::date
        from users u where u.id = any(${ids(users)})
        on conflict (decision_id, recipient_user_id) do nothing`);
      return;
    }
    await db.execute(sql`
      insert into sale_decision_deliveries (decision_id, recipient_user_id, state, report_date)
      select ${decision.id}, u.id,
        case when (u.id = ${decision.appliedUserId} or exists (
          select 1 from person_logins a join person_logins b using (person_id)
          where a.user_id = u.id and b.user_id = ${decision.appliedUserId}
        )) then 'applied' else 'pending' end,
        case when (u.id = ${decision.appliedUserId} or exists (
          select 1 from person_logins a join person_logins b using (person_id)
          where a.user_id = u.id and b.user_id = ${decision.appliedUserId}
        )) then ${decision.appliedReportDate}::date else null end
      from users u where u.id = any(${ids(users)})
      on conflict (decision_id, recipient_user_id) do nothing`);
    return;
  }
  await db.execute(sql`
    insert into sale_decision_deliveries (decision_id, recipient_user_id)
    select ${decision.id}, u.id from users u where u.id = any(${ids(users)})
    on conflict (decision_id, recipient_user_id) do nothing`);
}

// A pending delivery's shift as it stands: a living one (older shift syncs could leave it pinned to a retired shift) whose
// report is not handed in (a hand-in unbinds what it did not take; one bound before that rule reads as unbound).
const activeDeliveryShift = sql`(select s.id from shifts s where s.id = x.shift_id and s.state in ('going', 'closed')
  and not exists (select 1 from shift_handins h where h.shift_id = s.id and h.state = 'submitted'))`;

export type SaleDeliveryState = "pending" | "applied" | "declined";

export interface SaleDeliveryRow {
  decision: SaleDecisionRow;
  recipient: number;
  state: SaleDeliveryState;
  /** pending — its living, not handed-in shift (null — unbound); applied — the report's shift (null — applied by hand); declined — where. */
  shiftId: number | null;
  reportDate: string | null;
  /** A pending delivery's shift's own report date now (`shifts.report_date`); null — unbound or not pending. */
  shiftReportDate: string | null;
  /** Handed to the owner (the recipient left, or it waited over a week); null — not (0452). */
  ownerSince: Date | null;
}

export async function listSaleDeliveries(db: Database, input: {
  userIds?: readonly number[]; realm?: "live" | "test"; pendingOnly?: boolean; decisionIds?: readonly number[]; linkedOnly?: boolean;
  transactionIds?: readonly number[];
  draft?: { shiftId: number; transactionIds: readonly number[] };
}): Promise<SaleDeliveryRow[]> {
  const result = await db.execute<Row>(sql`
    select ${DECISION_COLUMNS}, x.recipient_user_id, x.state as delivery_state, x.owner_since,
      case when x.state = 'pending' then ${activeDeliveryShift} else x.shift_id end as shift_id, to_char(x.report_date, 'YYYY-MM-DD') as delivery_date,
      case when x.state = 'pending' then (select to_char(s.report_date, 'YYYY-MM-DD') from shifts s where s.id = ${activeDeliveryShift}) end as shift_report_date
    from sale_decision_deliveries x join sale_owner_decisions d on d.id = x.decision_id
    where d.state = 'active'
      and ${testUserSql(sql`x.recipient_user_id`)} = ${testPageSql(sql`d.page_id`)}
      ${input.userIds === undefined ? sql`` : sql`and x.recipient_user_id = any(${ids(input.userIds)})`}
      ${input.realm === undefined ? sql`` : sql`and ${testPageSql(sql`d.page_id`)} = ${input.realm === "test"}`}
      ${input.decisionIds === undefined ? sql`` : sql`and d.id = any(${ids(input.decisionIds)})`}
      ${input.transactionIds === undefined ? sql`` : sql`and d.transaction_id = any(${ids(input.transactionIds)})`}
      ${input.linkedOnly ? sql`and d.transaction_id is not null` : sql``}
      ${input.draft === undefined ? sql`` : sql`and (x.state = 'pending' or x.shift_id = ${input.draft.shiftId} or d.transaction_id = any(${ids(input.draft.transactionIds)}))`}
      ${input.pendingOnly ? sql`and x.state = 'pending'` : sql``}
    order by d.id desc, x.recipient_user_id`);
  return result.rows.map((row) => ({
    decision: decisionOf(row), recipient: num(row.recipient_user_id), state: row.delivery_state as SaleDeliveryState,
    shiftId: nullableNum(row.shift_id), reportDate: text(row.delivery_date), shiftReportDate: text(row.shift_report_date),
    ownerSince: nullableDate(row.owner_since),
  }));
}

/**
 * A pending delivery bound to the recipient's open shift it will land in (`shiftId`), or unbound (null) — under the
 * settlements' turn, by the landing rule (runtime sale-landing.ts). The feed hears of it by the deliveries' trigger
 * (0452). False — not pending any more, or already there.
 */
export async function bindSaleDelivery(db: Database, input: { decisionId: number; recipientUserId: number; shiftId: number | null }): Promise<boolean> {
  const result = await db.execute(sql`
    update sale_decision_deliveries set shift_id = ${input.shiftId}, report_date = null
    where decision_id = ${input.decisionId} and recipient_user_id = ${input.recipientUserId} and state = 'pending'
      and shift_id is distinct from ${input.shiftId}::bigint`);
  const moved = (result.rowCount ?? 0) > 0;
  if (moved) await enqueueDeliveredSaleDays(db, [input.decisionId]);
  return moved;
}

/**
 * The Moscow days of the sales of the decisions named, queued for `sale_homes` (a delivered share's day is its
 * delivery's: it moved). In day order, in the writer's transaction.
 */
async function enqueueDeliveredSaleDays(db: Database, decisionIds: readonly number[]): Promise<void> {
  if (decisionIds.length === 0) return;
  const result = await db.execute<Row>(sql`
    select distinct transaction_id from sale_owner_decisions where id = any(${ids(decisionIds)}) and transaction_id is not null`);
  await enqueueSaleHomeRefreshForSales(db, result.rows.map((row) => num(row.transaction_id)));
}

/**
 * The pending deliveries still bound to one of the shifts named are unbound: their shift was handed in without them,
 * merged into another or dropped. The decisions touched (the feed hears of each by the deliveries' trigger).
 */
export async function unbindPendingDeliveriesOfShifts(db: Database, shiftIds: readonly number[]): Promise<number[]> {
  if (shiftIds.length === 0) return [];
  const result = await db.execute<Row>(sql`
    update sale_decision_deliveries set shift_id = null, report_date = null
    where state = 'pending' and shift_id = any(${ids(shiftIds)})
    returning decision_id`);
  const decisions = [...new Set(result.rows.map((row) => num(row.decision_id)))];
  await enqueueDeliveredSaleDays(db, decisions);
  return decisions;
}

/** A merged report's applied deliveries follow it to the shift that remains. The decisions touched. */
export async function moveAppliedDeliveries(db: Database, input: { from: number; to: number }): Promise<number[]> {
  const result = await db.execute<Row>(sql`
    update sale_decision_deliveries set shift_id = ${input.to}
    where state = 'applied' and shift_id = ${input.from}
    returning decision_id`);
  const decisions = [...new Set(result.rows.map((row) => num(row.decision_id)))];
  await enqueueDeliveredSaleDays(db, decisions);
  return decisions;
}

/** A cancelled shift's applied deliveries wait again (pending, unbound): its report counts nothing now. The decisions touched. */
export async function reopenAppliedDeliveriesOfShift(db: Database, shiftId: number): Promise<number[]> {
  const result = await db.execute<Row>(sql`
    update sale_decision_deliveries set state = 'pending', shift_id = null, report_date = null
    where state = 'applied' and shift_id = ${shiftId}
    returning decision_id`);
  const decisions = [...new Set(result.rows.map((row) => num(row.decision_id)))];
  await enqueueDeliveredSaleDays(db, decisions);
  return decisions;
}

/** A pending delivery handed to the owner from now (the recipient left, or it waited over a week); false — already, or not pending. */
export async function setDeliveryOwnerSince(db: Database, input: { decisionId: number; recipientUserId: number; at: Date }): Promise<boolean> {
  const result = await db.execute(sql`
    update sale_decision_deliveries set owner_since = ${input.at.toISOString()}::timestamptz
    where decision_id = ${input.decisionId} and recipient_user_id = ${input.recipientUserId} and state = 'pending' and owner_since is null`);
  return (result.rowCount ?? 0) > 0;
}

/** Of active decisions' pending deliveries: the recipient's person `left`, or decided before `decidedBefore` — stuck. */
export async function listStuckDeliveries(db: Database, input: { decidedBefore: Date }): Promise<Array<{
  decisionId: number; recipientUserId: number; transactionId: number | null; pageId: number | null; decidedAt: Date; left: boolean; ownerSince: Date | null;
}>> {
  const result = await db.execute<Row>(sql`
    select x.decision_id, x.recipient_user_id, d.transaction_id, d.page_id, d.decided_at, x.owner_since,
      exists (select 1 from person_logins l join people p on p.id = l.person_id where l.user_id = x.recipient_user_id and p.state = 'left') as left_team
    from sale_decision_deliveries x join sale_owner_decisions d on d.id = x.decision_id
    where d.state = 'active' and x.state = 'pending'
      and (d.decided_at < ${input.decidedBefore.toISOString()}::timestamptz
        or exists (select 1 from person_logins l join people p on p.id = l.person_id where l.user_id = x.recipient_user_id and p.state = 'left'))
    order by x.decision_id, x.recipient_user_id`);
  return result.rows.map((row) => ({
    decisionId: num(row.decision_id), recipientUserId: num(row.recipient_user_id), transactionId: nullableNum(row.transaction_id),
    pageId: nullableNum(row.page_id), decidedAt: date(row.decided_at), left: Boolean(row.left_team), ownerSince: nullableDate(row.owner_since),
  }));
}

/** The people (codes) of every open dispute or appeal (state `owner`) of the sales named, both sides, by sale. */
export async function listAppealedPersons(db: Database, transactionIds: readonly number[]): Promise<Map<number, string[]>> {
  if (transactionIds.length === 0) return new Map();
  const result = await db.execute<Row>(sql`
    select c.transaction_id, array_agg(distinct p.code order by p.code) as codes
    from sale_claims c
    cross join lateral (values (c.claimant_user_id), (c.side_user_id), (c.share_with_user_id)) as who(user_id)
    join person_logins l on l.user_id = who.user_id
    join people p on p.id = l.person_id
    where c.state = 'owner' and c.transaction_id = any(${ids(transactionIds)}) and who.user_id is not null
    group by c.transaction_id`);
  return new Map(result.rows.map((row) => [num(row.transaction_id), (row.codes as string[] | null) ?? []]));
}

export interface UpdatedDeliveryRow {
  decisionId: number;
  recipientUserId: number;
  transactionId: number;
}

/** Settle or reserve just this person's deliveries in the same transaction as their report or draft word. */
export async function updateReportDeliveries(db: Database, input: {
  transactionIds: readonly number[]; userId: number; shiftId: number; state: "pending" | "applied" | "declined"; reportDate: string;
}): Promise<UpdatedDeliveryRow[]> {
  if (!input.transactionIds.length) return [];
  const result = await db.execute<Row>(sql`
    update sale_decision_deliveries x set state = ${input.state}, shift_id = ${input.shiftId}, report_date = ${input.reportDate}::date
    from sale_owner_decisions d where d.id = x.decision_id and d.state = 'active' and x.state = 'pending'
      and d.transaction_id = any(${ids(input.transactionIds)})
      and (x.shift_id = ${input.shiftId} or ${activeDeliveryShift} is null)
      and exists (select 1 from shifts target where target.id = ${input.shiftId} and target.state in ('going', 'closed'))
      and (x.recipient_user_id = ${input.userId} or exists (
        select 1 from person_logins a join person_logins b using (person_id)
        where a.user_id = x.recipient_user_id and b.user_id = ${input.userId}))
    returning x.decision_id, x.recipient_user_id, d.transaction_id`);
  // The feed hears of each by the deliveries' trigger (0452); `sale_homes` dates a delivered share by its delivery (an
  // applied one is a line of the version being made, whose writer queues its days).
  const rows = result.rows.map((row) => ({
    decisionId: num(row.decision_id),
    recipientUserId: num(row.recipient_user_id),
    transactionId: num(row.transaction_id),
  }));
  if (input.state !== "applied") await enqueueSaleHomeRefreshForSales(db, rows.map((row) => row.transactionId));
  return rows;
}

/** Reverts a recipient's declined delivery on this open shift back to pending when they clear «не моё» in draft. */
export async function reopenReportDeliveries(db: Database, input: {
  transactionIds: readonly number[]; userId: number; shiftId: number;
}): Promise<UpdatedDeliveryRow[]> {
  if (!input.transactionIds.length) return [];
  const result = await db.execute<Row>(sql`
    update sale_decision_deliveries x set state = 'pending', report_date = null
    from sale_owner_decisions d where d.id = x.decision_id and d.state = 'active' and x.state = 'declined'
      and x.shift_id = ${input.shiftId}
      and d.transaction_id = any(${ids(input.transactionIds)})
      and exists (select 1 from shifts target where target.id = ${input.shiftId} and target.state in ('going', 'closed'))
      and (x.recipient_user_id = ${input.userId} or exists (
        select 1 from person_logins a join person_logins b using (person_id)
        where a.user_id = x.recipient_user_id and b.user_id = ${input.userId}))
    returning x.decision_id, x.recipient_user_id, d.transaction_id`);
  const rows = result.rows.map((row) => ({
    decisionId: num(row.decision_id),
    recipientUserId: num(row.recipient_user_id),
    transactionId: num(row.transaction_id),
  }));
  await enqueueSaleHomeRefreshForSales(db, rows.map((row) => row.transactionId));
  return rows;
}

export interface SaleDecisionInsert {
  transactionId: number | null;
  pageId: number | null;
  kind: SaleDecisionKind;
  shares: ReadonlyArray<{ userId: number; percent: number }>;
  pot: string | null;
  outcome: SaleDecisionOutcome;
  ruleHome: string | null;
  note: string | null;
  decidedByUserId: number | null;
  decidedAt: Date;
  saidBy: string | null;
  source: "dispute" | "ledger" | "agent";
  ledgerDecisionId: number | null;
  ledgerRef: Record<string, unknown> | null;
  /** Recorded «со слов» (0408). */
  saidAt?: Date | null;
  sourceLink?: string | null;
  agentKeyId?: number | null;
  /** Recorded «со слов» (0439): the Telegram id of the message's sender. */
  saidByTelegramId?: number | null;
  /** The dispute ladder's line (0452); absent — null. */
  line?: 1 | 2 | 3 | null;
  /** A board move's author (0452). */
  movedByUserId?: number | null;
  /** The decision a move replaced (0452). */
  replacesDecisionId?: number | null;
  /** When the team chat was told of it (a decision restored as it was keeps its own: never announced twice). */
  announcedAt?: Date | null;
}

/**
 * The owner's decision of a sale: the active one before it, if any, is superseded (never changed otherwise). An
 * imported one already imported (by the ledger's id) — null, nothing written. Run in the caller's transaction.
 */
export async function insertSaleDecision(db: Database, input: SaleDecisionInsert, at: Date): Promise<SaleDecisionRow | null> {
  if (input.ledgerDecisionId !== null) {
    const known = await db.execute<Row>(sql`select id from sale_owner_decisions where ledger_decision_id = ${input.ledgerDecisionId}`);
    if (known.rows.length > 0) return null;
  }
  if (input.transactionId !== null) {
    await db.execute(sql`
      update sale_owner_decisions set state = 'superseded', superseded_at = ${at.toISOString()}::timestamptz
      where transaction_id = ${input.transactionId} and state = 'active'`);
  }
  const result = await db.execute<Row>(sql`
    insert into sale_owner_decisions (transaction_id, page_id, kind, shares, pot, outcome, rule_home, note, decided_by_user_id, decided_at,
      said_by, source, ledger_decision_id, ledger_ref, needs_link, created_at, said_at, source_link, agent_key_id, said_by_telegram_id,
      line, moved_by_user_id, replaces_decision_id, announced_at)
    values (${input.transactionId}, ${input.pageId}, ${input.kind}, ${JSON.stringify(input.shares)}::jsonb, ${input.pot}, ${input.outcome},
      ${input.ruleHome}, ${input.note}, ${input.decidedByUserId}, ${input.decidedAt.toISOString()}::timestamptz, ${input.saidBy}, ${input.source},
      ${input.ledgerDecisionId}, ${input.ledgerRef == null ? null : JSON.stringify(input.ledgerRef)}::jsonb,
      ${input.transactionId === null && input.kind !== "off_platform"}, ${at.toISOString()}::timestamptz,
      ${input.saidAt?.toISOString() ?? null}::timestamptz, ${input.sourceLink ?? null}, ${input.agentKeyId ?? null},
      ${input.saidByTelegramId ?? null}::bigint, ${input.line ?? null}::smallint, ${input.movedByUserId ?? null}::bigint,
      ${input.replacesDecisionId ?? null}::bigint, ${input.announcedAt?.toISOString() ?? null}::timestamptz)
    returning id`);
  const found = await listSaleDecisions(db, { ids: [num(result.rows[0]!.id)] });
  if (input.transactionId !== null) await enqueueSaleHomeRefreshForSales(db, [input.transactionId]);
  return found[0] ?? null;
}

/**
 * Reserves Gengar's one announcement of a verdict (0452 `announced_at`): only an active line-2 decision not announced
 * yet and not appealed. False — nothing changed (announced already, appealed, superseded or cancelled, not a verdict, or
 * no such decision).
 * Changes no state, shares or kind: the feed's trigger stays quiet.
 */
export async function announceSaleDecision(db: Database, input: { id: number; at: Date }): Promise<boolean> {
  // Never one appealed: the decider's word comes instead (read in the same statement as the reservation).
  const result = await db.execute<Row>(sql`
    update sale_owner_decisions d set announced_at = ${input.at.toISOString()}::timestamptz
    where d.id = ${input.id} and d.state = 'active' and d.line = 2 and d.announced_at is null
      and not exists (select 1 from sale_claims c where c.transaction_id = d.transaction_id and c.state = 'owner' and c.escalated_why = 'appeal')
    returning d.id`);
  return (result.rowCount ?? 0) > 0;
}

/** Supersedes one decision by id (a newer one names it); false — not active. */
export async function supersedeSaleDecision(db: Database, input: { id: number; at: Date }): Promise<boolean> {
  const result = await db.execute<Row>(sql`
    update sale_owner_decisions set state = 'superseded', superseded_at = ${input.at.toISOString()}::timestamptz
    where id = ${input.id} and state = 'active'
    returning transaction_id`);
  const updated = (result.rowCount ?? 0) > 0;
  if (updated) {
    const txId = nullableNum(result.rows[0]?.transaction_id);
    if (txId !== null) await enqueueSaleHomeRefreshForSales(db, [txId]);
  }
  return updated;
}

/** Cancels a decision with why; false — already cancelled or superseded. */
export async function cancelSaleDecision(db: Database, input: { id: number; note: string; at: Date }): Promise<boolean> {
  const result = await db.execute<Row>(sql`
    update sale_owner_decisions set state = 'cancelled', cancelled_at = ${input.at.toISOString()}::timestamptz, cancel_note = ${input.note}
    where id = ${input.id} and state = 'active'
    returning transaction_id`);
  const updated = (result.rowCount ?? 0) > 0;
  if (updated) {
    const txId = nullableNum(result.rows[0]?.transaction_id);
    if (txId !== null) await enqueueSaleHomeRefreshForSales(db, [txId]);
  }
  return updated;
}

/**
 * Marks an active decision taken into a post-based report (whose, which date); false — not active or taken already.
 * `userId` null — a person Hub has no login of (carried over from the ledger): taken, by nobody Hub can name.
 */
export async function markSaleDecisionApplied(db: Database, input: { id: number; userId: number | null; reportDate: string; at: Date }): Promise<boolean> {
  const result = await db.execute(sql`
    update sale_owner_decisions set applied_user_id = ${input.userId}, applied_report_date = ${input.reportDate}::date,
      applied_at = ${input.at.toISOString()}::timestamptz
    where id = ${input.id} and state = 'active' and applied_at is null`);
  return (result.rowCount ?? 0) > 0;
}

/** Under the settlements lock, acknowledge only this recipient. Older decisions keep their single receipt. */
export async function applySaleDelivery(db: Database, input: { id: number; userId: number; reportDate: string; at: Date }): Promise<boolean> {
  const has = await db.execute(sql`select 1 from sale_decision_deliveries where decision_id = ${input.id} limit 1`);
  if (!has.rows.length) return markSaleDecisionApplied(db, input);
  const applied = await db.execute(sql`
    update sale_decision_deliveries set state = 'applied', report_date = ${input.reportDate}::date, shift_id = null
    where decision_id = ${input.id} and recipient_user_id = ${input.userId} and state = 'pending'`);
  if (!applied.rowCount) return false;
  // The parent row stays un-applied while other recipients are still pending; the feed hears of this recipient's
  // acknowledgement by the deliveries' trigger (0452).
  const pending = await db.execute(sql`select 1 from sale_decision_deliveries where decision_id = ${input.id} and state = 'pending' limit 1`);
  if (!pending.rows.length) await markSaleDecisionApplied(db, input);
  return true;
}

/** Ties a still-active, unlinked decision. The caller checks the target in the settlements' turn. */
export async function linkSaleDecision(db: Database, input: { id: number; transactionId: number; pageId: number; at: Date }): Promise<boolean> {
  const result = await db.execute(sql`
    update sale_owner_decisions set transaction_id = ${input.transactionId}, page_id = ${input.pageId}, needs_link = false
    where id = ${input.id} and needs_link and state = 'active'`);
  const linked = (result.rowCount ?? 0) > 0;
  if (linked) await enqueueSaleHomeRefreshForSales(db, [input.transactionId]);
  return linked;
}

// ── «Мимо площадки»: the owner's word ────────────────────────────────────────

export interface PendingOffPlatformRow {
  id: number;
  handinId: number;
  shiftId: number;
  userId: number;
  reportDate: string;
  amountMills: number;
  fromWhom: string;
  whatFor: string;
  createdAt: Date;
  /** The report's pages in its newest version, in order. */
  pages: string[];
}

/** «Мимо площадки» lines waiting for the owner in handed-in reports, oldest first. */
export async function listPendingOffPlatform(db: Database, input: { handinIds?: readonly number[] } = {}): Promise<PendingOffPlatformRow[]> {
  const only = input.handinIds === undefined ? sql`` : sql`and h.id = any(${ids(input.handinIds)})`;
  const result = await db.execute<Row>(sql`
    select o.id, o.handin_id, h.shift_id, o.user_id, to_char(h.report_date, 'YYYY-MM-DD') as report_date, o.amount_mills, o.from_whom,
      o.what_for, o.created_at,
      (select coalesce(jsonb_agg(p ->> 'pageLabel'), '[]'::jsonb) from jsonb_array_elements(v.pages) as p) as pages
    from off_platform_sales o
    join shift_handins h on h.id = o.handin_id and h.state = 'submitted'
    join shift_handin_versions v on v.handin_id = h.id and v.version = h.current_version
    where o.state = 'pending' ${only}
    order by o.created_at, o.id`);
  return result.rows.map((row) => ({
    id: num(row.id),
    handinId: num(row.handin_id),
    shiftId: num(row.shift_id),
    userId: num(row.user_id),
    reportDate: String(row.report_date),
    amountMills: num(row.amount_mills),
    fromWhom: String(row.from_whom),
    whatFor: String(row.what_for),
    createdAt: date(row.created_at),
    pages: jsonOf<unknown[]>(row.pages, []).map(String),
  }));
}

/** The owner's word on a pending line: confirmed (on a page) or rejected. False — not pending (decided, withdrawn, none). */
export async function decideOffPlatform(
  db: Database,
  input: { id: number; state: "confirmed" | "rejected"; pageId: number | null; note: string | null; byUserId: number; at: Date },
): Promise<boolean> {
  const result = await db.execute(sql`
    update off_platform_sales set state = ${input.state}, page_id = ${input.pageId}, decided_note = ${input.note},
      decided_at = ${input.at.toISOString()}::timestamptz, decided_by_user_id = ${input.byUserId}
    where id = ${input.id} and state = 'pending'`);
  return (result.rowCount ?? 0) > 0;
}

/** An off-platform line with its report. */
export async function findOffPlatformWithReport(
  db: Database,
  id: number,
): Promise<{ id: number; handinId: number; shiftId: number; userId: number; state: string; amountMills: number } | null> {
  const result = await db.execute<Row>(sql`
    select o.id, o.handin_id, h.shift_id, o.user_id, o.state, o.amount_mills
    from off_platform_sales o join shift_handins h on h.id = o.handin_id where o.id = ${id}`);
  const row = result.rows[0];
  return row === undefined ? null : {
    id: num(row.id), handinId: num(row.handin_id), shiftId: num(row.shift_id), userId: num(row.user_id), state: String(row.state), amountMills: num(row.amount_mills),
  };
}

// ── Days whose shifts are all handed in ──────────────────────────────────────

/**
 * The Moscow report days in [from, to] where every closed shift of a person with the switch «сдаёт смену в системе» on
 * since before it began is handed in, and at least one such shift exists.
 */
export async function listDaysHandedIn(db: Database, input: { from: string; to: string }): Promise<string[]> {
  const result = await db.execute<Row>(sql`
    select to_char(s.report_date, 'YYYY-MM-DD') as day
    from shifts s
    join person_logins l on l.user_id = s.user_id
    -- The live agency's days (0414): a test shift never takes a real day out of the complete ones.
    join people p on p.id = l.person_id and p.kind = 'human' and not p.is_test
    join person_rights r on r.person_id = p.id and r."right" = 'submits_shift' and s.started_at >= r.granted_at
    left join shift_handins h on h.shift_id = s.id
    where s.state = 'closed' and s.report_date between ${input.from}::date and ${input.to}::date
    group by s.report_date
    having bool_and(h.state is not distinct from 'submitted')
    order by s.report_date`);
  return result.rows.map((row) => String(row.day));
}

/** All unowned (`nobody` / `decide`) sales in `realm` from `since`, regardless of week close, newest first. */
export async function listOpenUnownedSales(
  db: Database,
  input: { since: Date; realm?: "live" | "test"; transactionIds?: readonly number[] | undefined },
): Promise<Array<{ transactionId: number; pageId: number; occurredAt: Date; netMills: number; home: string; reason: string; day: string }>> {
  const pageSql = input.realm === "test" ? testPageSql(sql`h.page_id`) : livePageSql(sql`h.page_id`);
  const result = await db.execute<Row>(sql`
    select h.transaction_id, h.page_id, h.occurred_at, h.net_mills, h.home, h.reason,
      to_char(h.occurred_at at time zone 'Europe/Moscow', 'YYYY-MM-DD') as day
    from sale_homes h
    where h.home in ('nobody', 'decide') and ${pageSql}
      ${input.transactionIds === undefined ? sql`` : sql`and h.transaction_id = any(${ids(input.transactionIds)})`}
      and h.occurred_at >= ${input.since.toISOString()}::timestamptz
    order by h.occurred_at desc, h.transaction_id desc`);
  return result.rows.map((row) => ({
    transactionId: num(row.transaction_id),
    pageId: num(row.page_id),
    occurredAt: date(row.occurred_at),
    netMills: num(row.net_mills),
    home: String(row.home),
    reason: String(row.reason),
    day: String(row.day),
  }));
}

/** The sales of the Moscow days whose home is nobody's or the owner's to decide, as `sale_homes` keeps them. */
export async function listUnownedSales(db: Database, input: { days: readonly string[] }): Promise<Array<{ transactionId: number; pageId: number; occurredAt: Date; netMills: number; home: string; reason: string; day: string }>> {
  if (input.days.length === 0) return [];
  const result = await db.execute<Row>(sql`
    select h.transaction_id, h.page_id, h.occurred_at, h.net_mills, h.home, h.reason,
      to_char(h.occurred_at at time zone 'Europe/Moscow', 'YYYY-MM-DD') as day
    from sale_homes h
    where h.home in ('nobody', 'decide') and ${livePageSql(sql`h.page_id`)}
      and to_char(h.occurred_at at time zone 'Europe/Moscow', 'YYYY-MM-DD') = any(${sql.param([...input.days])}::text[])
    order by h.occurred_at, h.transaction_id`);
  return result.rows.map((row) => ({
    transactionId: num(row.transaction_id),
    pageId: num(row.page_id),
    occurredAt: date(row.occurred_at),
    netMills: num(row.net_mills),
    home: String(row.home),
    reason: String(row.reason),
    day: String(row.day),
  }));
}

// ── Matching a ledger record to a sale (the one-off import) ──────────────────

export interface SaleCandidate {
  transactionId: number;
  pageId: number;
  pageLabel: string;
  platform: string;
  occurredAt: Date;
  netMills: number;
  kind: string;
  fanRef: string | null;
  fanName: string | null;
  fanUsername: string | null;
}

/**
 * The sales of a page in [from, to] (at most `limit`, the nearest to `around` first), of the fan when named — the fan as
 * the ledger writes it: a login, the platform's id, or the OnlyFans `u<id>`.
 */
export async function listSaleCandidates(
  db: Database,
  input: { pageLabel: string; fan: string | null; from: Date; to: Date; around: Date; netMills?: number | null; limit: number },
): Promise<SaleCandidate[]> {
  const fan = input.fan === null || input.fan.trim() === "" ? null : input.fan.trim();
  const byFan = fan === null ? sql`` : sql`and (lower(f.username) = lower(${fan}) or f.platform_user_id = ${fan} or 'u' || f.platform_user_id = ${fan})`;
  const byNet = input.netMills == null ? sql`` : sql`and t.creator_net_amount_mills = ${input.netMills}`;
  const result = await db.execute<Row>(sql`
    select t.id, t.platform_account_id as page_id, p.label, p.platform, t.occurred_at, t.creator_net_amount_mills as net, t.canonical_type::text as kind,
      f.platform_user_id as fan_ref, coalesce(f.display_name, f.username) as fan_name, f.username as fan_username
    from transactions t
    join pages p on p.id = t.platform_account_id
    left join fans f on f.id = t.fan_id
    where p.label = ${input.pageLabel} and t.is_active and t.gross_amount_mills > 0
      and t.canonical_type in ('subscription', 'tip', 'message_purchase', 'post_purchase', 'stream_tip')
      and t.occurred_at >= ${input.from.toISOString()}::timestamptz and t.occurred_at <= ${input.to.toISOString()}::timestamptz
      ${byFan} ${byNet}
    order by abs(extract(epoch from (t.occurred_at - ${input.around.toISOString()}::timestamptz))), t.id
    limit ${input.limit}`);
  return result.rows.map((row) => ({
    transactionId: num(row.id),
    pageId: num(row.page_id),
    pageLabel: String(row.label),
    platform: String(row.platform),
    occurredAt: date(row.occurred_at),
    netMills: num(row.net),
    kind: String(row.kind),
    fanRef: text(row.fan_ref),
    fanName: text(row.fan_name),
    fanUsername: text(row.fan_username),
  }));
}

/**
 * The people's logins by code: who a ledger slug is in Hub. Every login of the person, the live ones (neither disabled
 * nor deleted) first, each part by id: the first is the login the code names — the person's live login, else (a person
 * whose logins are all switched off, who left) the lowest of them, so a word about someone who left is still recorded.
 */
export async function listLoginsByPersonCode(db: Database, codes: readonly string[], realm: "live" | "test" = "live"): Promise<Map<string, number[]>> {
  if (codes.length === 0) return new Map();
  const result = await db.execute<Row>(sql`
    select p.code, array_agg(l.user_id order by (u.deleted_at is null and u.disabled_at is null) desc, l.user_id) as user_ids
    from people p join person_logins l on l.person_id = p.id join users u on u.id = l.user_id
    where p.is_test = ${realm === "test"} and p.code = any(${sql.param([...new Set(codes)])}::text[])
    group by p.code`);
  return new Map(result.rows.map((row) => [String(row.code), jsonOf<unknown[]>(row.user_ids, []).map(Number)]));
}

/** One person of the realm with ALL of their logins (active and disabled/deleted) and ALL working pages, for `payoutSaleBlockers`. */
export interface SaleBlockerPersonRow {
  personId: number;
  code: string;
  displayName: string;
  reportTag: string | null;
  userIds: number[];
  usernames: string[];
  workingPageIds: number[];
}

/**
 * Every person in `realm` with all of their Hub logins and working pages: one read for `payoutSaleBlockers` so a
 * person is resolved across every login and working page while other known people in `who_text` stay distinguishable.
 */
export async function listSaleBlockerPeople(db: Database, realm: "live" | "test" = "live"): Promise<SaleBlockerPersonRow[]> {
  const personRealm = realm === "test" ? sql`p.is_test` : sql`not p.is_test`;
  const pageRealm = realm === "test" ? testPageSql(sql`w.page_id`) : livePageSql(sql`w.page_id`);
  const result = await db.execute<Row>(sql`
    select p.id as person_id, p.code, p.display_name, p.report_tag,
      coalesce((select array_agg(l.user_id order by l.user_id) from person_logins l where l.person_id = p.id), '{}') as user_ids,
      coalesce((select array_agg(u.username order by u.id) from person_logins l join users u on u.id = l.user_id where l.person_id = p.id), '{}') as usernames,
      coalesce((select array_agg(w.page_id order by w.position, w.page_id) from person_working_pages w where w.person_id = p.id and ${pageRealm}), '{}') as working_page_ids
    from people p
    where ${personRealm}
    order by p.id`);
  return result.rows.map((row) => ({
    personId: num(row.person_id),
    code: String(row.code),
    displayName: String(row.display_name),
    reportTag: text(row.report_tag),
    userIds: jsonOf<unknown[]>(row.user_ids, []).map(Number),
    usernames: jsonOf<unknown[]>(row.usernames, []).map(String),
    workingPageIds: jsonOf<unknown[]>(row.working_page_ids, []).map(Number),
  }));
}

/** Fallback lookup for a Hub login not linked to any `people` row yet, strictly inside `realm`. */
export async function findUnlinkedBlockerLogin(
  db: Database,
  input: { userId?: number; username?: string },
  realm: "live" | "test" = "live",
): Promise<{ userId: number; username: string; pageIds: number[] } | null> {
  // Unlinked logins belong to the live realm alone.
  if (realm === "test") return null;
  const where = input.userId !== undefined
    ? sql`u.id = ${input.userId}`
    : sql`lower(u.username) = lower(${input.username ?? ""})`;
  const result = await db.execute<Row>(sql`
    select u.id as user_id, u.username,
      coalesce((select array_agg(distinct a.platform_account_id order by a.platform_account_id)
        from user_page_assignments a where a.user_id = u.id and ${livePageSql(sql`a.platform_account_id`)}), '{}') as page_ids
    from users u
    where ${where} and not exists (select 1 from person_logins l where l.user_id = u.id)
    limit 1`);
  const row = result.rows[0];
  if (row === undefined) return null;
  return {
    userId: num(row.user_id),
    username: String(row.username),
    pageIds: jsonOf<unknown[]>(row.page_ids, []).map(Number),
  };
}
