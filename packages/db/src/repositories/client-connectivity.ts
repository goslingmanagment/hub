import { sql, type SQL } from "drizzle-orm";

import type { Database } from "../client.ts";
import { liveUserSql } from "./realm.ts";

// Connection diagnostics (0482, apps/runtime/src/services/client-connectivity.ts): the tickets of ChatGoose Doctor, the
// reports kept for 30 days, and the nightly retention of both. Raw SQL: the tables are defined by their migration alone.
// A read of a report answers only while it is kept (`expires_at > now()`), whether or not the nightly job has been by.

type Row = Record<string, unknown>;

function date(value: unknown): Date {
  return value instanceof Date ? value : new Date(String(value));
}
function nullableDate(value: unknown): Date | null {
  return value === null || value === undefined ? null : date(value);
}
function nullableNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}
function nullableText(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

export type DiagTicketOrigin = "cli" | "console" | "chatgoose";

export interface DiagTicketRow {
  id: number;
  codePrefix: string;
  userId: number | null;
  username: string | null;
  /** The ticket's person: their login's, or the one a guest was named with. */
  personId: number | null;
  personCode: string | null;
  personName: string | null;
  guestLabel: string | null;
  preset: string;
  vpnNodes: string[];
  origin: DiagTicketOrigin;
  maxReports: number;
  usedCount: number;
  expiresAt: Date;
  revokedAt: Date | null;
  createdAt: Date;
}

const TICKET_COLUMNS = sql`
  t.id, t.code_prefix, t.user_id, u.username, p.id as person_id, p.code as person_code, p.display_name as person_name,
  t.guest_label, t.preset, t.vpn_nodes, t.origin, t.max_reports, t.used_count, t.expires_at, t.revoked_at, t.created_at`;
const TICKET_JOINS = sql`
  left join users u on u.id = t.user_id
  left join person_logins pl on pl.user_id = t.user_id
  left join people p on p.id = coalesce(pl.person_id, t.person_id)`;

function ticketOf(row: Row): DiagTicketRow {
  return {
    id: Number(row.id),
    codePrefix: String(row.code_prefix),
    userId: nullableNumber(row.user_id),
    username: nullableText(row.username),
    personId: nullableNumber(row.person_id),
    personCode: nullableText(row.person_code),
    personName: nullableText(row.person_name),
    guestLabel: nullableText(row.guest_label),
    preset: String(row.preset),
    vpnNodes: row.vpn_nodes as string[],
    origin: row.origin as DiagTicketOrigin,
    maxReports: Number(row.max_reports),
    usedCount: Number(row.used_count),
    expiresAt: date(row.expires_at),
    revokedAt: nullableDate(row.revoked_at),
    createdAt: date(row.created_at),
  };
}

export interface NewDiagTicket {
  codeHash: Buffer;
  codePrefix: string;
  /** One of the two: a login, or a guest by name. */
  userId: number | null;
  guestLabel: string | null;
  personId: number | null;
  preset: string;
  vpnNodes: readonly string[];
  origin: DiagTicketOrigin;
  createdByUserId: number | null;
  maxReports: number;
  /** From now. */
  validDays: number;
}

export async function insertDiagTicket(db: Database, input: NewDiagTicket): Promise<{ id: number; expiresAt: Date }> {
  const result = await db.execute<Row>(sql`
    insert into client_diag_tickets
      (code_hash, code_prefix, user_id, person_id, guest_label, preset, vpn_nodes, origin, created_by_user_id, max_reports, expires_at)
    values (${input.codeHash}, ${input.codePrefix}, ${input.userId}, ${input.personId}, ${input.guestLabel}, ${input.preset},
            ${sql.param([...input.vpnNodes])}::text[], ${input.origin}, ${input.createdByUserId}, ${input.maxReports},
            now() + make_interval(days => ${input.validDays}::int))
    returning id, expires_at
  `);
  const row = result.rows[0]!;
  return { id: Number(row.id), expiresAt: date(row.expires_at) };
}

/**
 * The ticket behind a hash while it opens anything: not revoked, not past its end, its login neither disabled nor
 * deleted nor a test one, and none of its people gone from the team. Null for every other reason alike. `lock`: held
 * FOR UPDATE to the end of the transaction, so a ticket's reports are counted one at a time.
 */
export async function findUsableDiagTicket(
  db: Database,
  codeHash: Buffer,
  options: { lock?: boolean } = {},
): Promise<DiagTicketRow | null> {
  const result = await db.execute<Row>(sql`
    select ${TICKET_COLUMNS} from client_diag_tickets t ${TICKET_JOINS}
     where t.code_hash = ${codeHash} and t.revoked_at is null and t.expires_at > now()
       and (t.user_id is null or (u.deleted_at is null and u.disabled_at is null and ${liveUserSql(sql`t.user_id`)}))
       and not exists (select 1 from people gone where gone.id in (pl.person_id, t.person_id) and (gone.state = 'left' or gone.is_test))
     ${options.lock === true ? sql`for update of t` : sql``}
  `);
  const row = result.rows[0];
  return row === undefined ? null : ticketOf(row);
}

/** One more report on the ticket's count. The caller holds the ticket locked and has checked the count. */
export async function spendDiagTicketReport(db: Database, ticketId: number): Promise<void> {
  await db.execute(sql`update client_diag_tickets set used_count = used_count + 1 where id = ${ticketId}`);
}

/** The tickets, newest first; the ended ones too with `all`. Never a code: it is not kept. */
export async function listDiagTickets(db: Database, input: { all: boolean; limit: number }): Promise<DiagTicketRow[]> {
  const result = await db.execute<Row>(sql`
    select ${TICKET_COLUMNS} from client_diag_tickets t ${TICKET_JOINS}
     where ${input.all ? sql`true` : sql`t.revoked_at is null and t.expires_at > now()`}
     order by t.created_at desc, t.id desc limit ${input.limit}
  `);
  return result.rows.map(ticketOf);
}

/** Ends a ticket at once; false when there is none or it was already revoked. */
export async function revokeDiagTicket(db: Database, id: number): Promise<boolean> {
  const result = await db.execute(sql`update client_diag_tickets set revoked_at = now() where id = ${id} and revoked_at is null`);
  return (result.rowCount ?? 0) > 0;
}

/** The chat extension as the login's browsers last presented it (`device_tokens.last_client_version`), or null. */
export async function findLastChatgooseVersion(
  db: Database,
  userId: number,
): Promise<{ version: string; lastSeenAt: Date | null } | null> {
  const result = await db.execute<Row>(sql`
    select last_client_version, last_used_at from device_tokens
     where user_id = ${userId} and client_profile = 'chat-extension' and last_client_version is not null
     order by last_used_at desc nulls last, id desc limit 1
  `);
  const row = result.rows[0];
  return row === undefined ? null : { version: String(row.last_client_version), lastSeenAt: nullableDate(row.last_used_at) };
}

export type ConnectivitySource = "doctor" | "chatgoose";

/** One phase of one episode of one subject: what makes a report the same report. */
export interface ConnectivityPhaseKey {
  /** `u:<users.id>` or `g:<client_diag_tickets.id>`. */
  subjectKey: string;
  source: ConnectivitySource;
  episodeId: string;
  phase: "open" | "closed" | "manual";
}

export async function findConnectivityPhase(
  db: Database,
  key: ConnectivityPhaseKey,
): Promise<{ receiptId: string; reportSha256: Buffer; receivedAt: Date } | null> {
  const result = await db.execute<Row>(sql`
    select receipt_id, report_sha256, received_at from client_connectivity_reports
     where subject_key = ${key.subjectKey} and source = ${key.source} and episode_id = ${key.episodeId}::uuid and phase = ${key.phase}
       and expires_at > now()
  `);
  const row = result.rows[0];
  return row === undefined
    ? null
    : { receiptId: String(row.receipt_id), reportSha256: row.report_sha256 as Buffer, receivedAt: date(row.received_at) };
}

/** The phases kept of one ticket in the last 24 hours. */
export async function countDiagTicketReportsLastDay(db: Database, input: { subjectKey: string; ticketId: number }): Promise<number> {
  const result = await db.execute<Row>(sql`
    select count(*)::int as n from client_connectivity_reports
     where subject_key = ${input.subjectKey} and ticket_id = ${input.ticketId} and received_at > now() - interval '24 hours'
       and expires_at > now()
  `);
  return Number(result.rows[0]!.n);
}

/** How large the report is as Postgres writes it back: jsonb spells numbers out and adds spaces, so it outgrows the wire. */
export async function measureConnectivityReport(db: Database, reportJson: string): Promise<number> {
  const result = await db.execute<Row>(sql`select octet_length((${reportJson}::jsonb)::text) as bytes`);
  return Number(result.rows[0]!.bytes);
}

export interface NewConnectivityReport extends ConnectivityPhaseKey {
  userId: number | null;
  personId: number | null;
  guestLabel: string | null;
  ticketId: number | null;
  platform: string;
  clientVersion: string;
  schemaVersion: number;
  suite: string;
  status: string;
  verdictCode: string;
  startedAt: Date;
  endedAt: Date | null;
  durationSec: number | null;
  clockStatus: string;
  ingressHost: string | null;
  clientIp: string | null;
  reportSha256: Buffer;
  reportJson: string;
}

const REPORT_WRITE_COLUMNS = [
  "subject_key", "user_id", "person_id", "guest_label", "ticket_id", "source", "platform", "client_version",
  "schema_version", "suite", "episode_id", "phase", "status", "verdict_code", "started_at", "ended_at", "duration_sec",
  "clock_status", "ingress_host", "client_ip", "report_sha256", "report",
] as const;

/**
 * Keeps a report, or answers null when its phase is already kept (another of the person's tickets won the race). A row
 * past its 30 days that the nightly job has not taken yet is no longer kept: the new report takes its place.
 */
export async function insertConnectivityReport(
  db: Database,
  input: NewConnectivityReport,
): Promise<{ receiptId: string; receivedAt: Date } | null> {
  const columns = sql.raw(REPORT_WRITE_COLUMNS.join(", "));
  const renewed = sql.raw([...REPORT_WRITE_COLUMNS, "receipt_id", "received_at", "expires_at"]
    .map((column) => `${column} = excluded.${column}`).join(", "));
  const result = await db.execute<Row>(sql`
    insert into client_connectivity_reports as kept (${columns})
    values (${input.subjectKey}, ${input.userId}, ${input.personId}, ${input.guestLabel}, ${input.ticketId}, ${input.source},
            ${input.platform}, ${input.clientVersion}, ${input.schemaVersion}, ${input.suite}, ${input.episodeId}::uuid,
            ${input.phase}, ${input.status}, ${input.verdictCode}, ${input.startedAt.toISOString()}::timestamptz,
            ${input.endedAt?.toISOString() ?? null}::timestamptz, ${input.durationSec}, ${input.clockStatus},
            ${input.ingressHost}, ${input.clientIp}::inet, ${input.reportSha256}, ${input.reportJson}::jsonb)
    on conflict on constraint client_connectivity_reports_phase_key do update set ${renewed}
      where kept.expires_at <= now()
    returning receipt_id, received_at
  `);
  const row = result.rows[0];
  return row === undefined ? null : { receiptId: String(row.receipt_id), receivedAt: date(row.received_at) };
}

export interface ConnectivityReportRow {
  receiptId: string;
  source: ConnectivitySource;
  userId: number | null;
  username: string | null;
  personCode: string | null;
  personName: string | null;
  guestLabel: string | null;
  platform: string;
  clientVersion: string;
  suite: string;
  episodeId: string;
  phase: string;
  status: string;
  verdictCode: string;
  startedAt: Date;
  endedAt: Date | null;
  durationSec: number | null;
  clockStatus: string;
  ingressHost: string | null;
  clientIp: string | null;
  receivedAt: Date;
  expiresAt: Date;
}

const REPORT_COLUMNS = sql`
  r.receipt_id, r.source, r.user_id, u.username, p.code as person_code, p.display_name as person_name, r.guest_label,
  r.platform, r.client_version, r.suite, r.episode_id, r.phase, r.status, r.verdict_code, r.started_at, r.ended_at,
  r.duration_sec, r.clock_status, r.ingress_host, host(r.client_ip) as client_ip, r.received_at, r.expires_at`;
const REPORT_JOINS = sql`left join users u on u.id = r.user_id left join people p on p.id = r.person_id`;

function reportOf(row: Row): ConnectivityReportRow {
  return {
    receiptId: String(row.receipt_id),
    source: row.source as ConnectivitySource,
    userId: nullableNumber(row.user_id),
    username: nullableText(row.username),
    personCode: nullableText(row.person_code),
    personName: nullableText(row.person_name),
    guestLabel: nullableText(row.guest_label),
    platform: String(row.platform),
    clientVersion: String(row.client_version),
    suite: String(row.suite),
    episodeId: String(row.episode_id),
    phase: String(row.phase),
    status: String(row.status),
    verdictCode: String(row.verdict_code),
    startedAt: date(row.started_at),
    endedAt: nullableDate(row.ended_at),
    durationSec: nullableNumber(row.duration_sec),
    clockStatus: String(row.clock_status),
    ingressHost: nullableText(row.ingress_host),
    clientIp: nullableText(row.client_ip),
    receivedAt: date(row.received_at),
    expiresAt: date(row.expires_at),
  };
}

/** The kept reports, newest first, without their bodies. */
export async function listConnectivityReports(
  db: Database,
  input: { limit: number; sinceDays?: number; userId?: number },
): Promise<ConnectivityReportRow[]> {
  const where: SQL[] = [sql`r.expires_at > now()`];
  if (input.sinceDays !== undefined) where.push(sql`r.received_at > now() - make_interval(days => ${input.sinceDays}::int)`);
  if (input.userId !== undefined) where.push(sql`r.subject_key = ${`u:${input.userId}`}`);
  const result = await db.execute<Row>(sql`
    select ${REPORT_COLUMNS} from client_connectivity_reports r ${REPORT_JOINS}
     where ${sql.join(where, sql` and `)}
     order by r.received_at desc, r.id desc limit ${input.limit}
  `);
  return result.rows.map(reportOf);
}

/** One kept report with its body, by its receipt; null once it is past its 30 days. */
export async function getConnectivityReport(
  db: Database,
  receiptId: string,
): Promise<(ConnectivityReportRow & { report: unknown }) | null> {
  const result = await db.execute<Row>(sql`
    select ${REPORT_COLUMNS}, r.report from client_connectivity_reports r ${REPORT_JOINS}
     where r.receipt_id = ${receiptId}::uuid and r.expires_at > now()
  `);
  const row = result.rows[0];
  return row === undefined ? null : { ...reportOf(row), report: row.report };
}

export interface ExpiredConnectivity {
  reports: number;
  tickets: number;
  vpnSlotClaims: number;
}

/**
 * The nightly retention sweep (worker-services.ts, `fansly.raw-payload-cleanup`): a report past its 30 days, a ticket
 * 7 days after it ended or was revoked, a VPN probe slot past its hour. Hub's own diagnostics of its people's
 * computers, never a captured platform fact.
 */
export async function deleteExpiredConnectivity(db: Database, now: Date): Promise<ExpiredConnectivity> {
  const at = sql`${now.toISOString()}::timestamptz`;
  const claims = await db.execute(sql`delete from client_diag_vpn_slot_claims where expires_at <= ${at}`);
  const reports = await db.execute(sql`delete from client_connectivity_reports where expires_at <= ${at}`);
  const tickets = await db.execute(sql`
    delete from client_diag_tickets where least(expires_at, coalesce(revoked_at, expires_at)) <= ${at} - interval '7 days'
  `);
  return {
    reports: reports.rowCount ?? 0,
    tickets: tickets.rowCount ?? 0,
    vpnSlotClaims: claims.rowCount ?? 0,
  };
}
