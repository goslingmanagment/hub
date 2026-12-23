import { sql, type SQL } from "drizzle-orm";

import type { Database } from "../client.ts";
import { livePersonSql, liveUserSql } from "./realm.ts";

// Connection diagnostics (0482, apps/runtime/src/services/client-connectivity.ts): the tickets of ChatGoose Doctor, the
// reports kept for 30 days, the VPN probe's hourly slots, and the nightly retention of all three. Raw SQL: the tables
// are defined by their migration alone. A read of a report answers only while it is kept (`expires_at > now()`), whether
// or not the nightly job has been by, and never one of a test login (realm.ts).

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

/** The live team's tickets, newest first; the ended ones too with `all`. Never a code: it is not kept. */
export async function listDiagTickets(db: Database, input: { all: boolean; limit: number }): Promise<DiagTicketRow[]> {
  const result = await db.execute<Row>(sql`
    select ${TICKET_COLUMNS} from client_diag_tickets t ${TICKET_JOINS}
     where ${liveUserSql(sql`t.user_id`)} and ${livePersonSql(sql`t.person_id`)}
       and ${input.all ? sql`true` : sql`t.revoked_at is null and t.expires_at > now()`}
     order by t.created_at desc, t.id desc limit ${input.limit}
  `);
  return result.rows.map(ticketOf);
}

/** Ends a ticket at once; false when there is none or it was already revoked. */
export async function revokeDiagTicket(db: Database, id: number): Promise<boolean> {
  const result = await db.execute(sql`update client_diag_tickets set revoked_at = now() where id = ${id} and revoked_at is null`);
  return (result.rowCount ?? 0) > 0;
}

/**
 * The tickets the extension took for one login in the last 24 hours. Holds the login's turn to the end of the
 * transaction, so two requests at once are counted one after the other.
 */
export async function countOwnDiagTicketsLastDay(db: Database, userId: number): Promise<number> {
  await db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`diag-ticket-user:${userId}`}, 0))`);
  const result = await db.execute<Row>(sql`
    select count(*)::int as n from client_diag_tickets
     where user_id = ${userId} and origin = 'chatgoose' and created_at > now() - interval '24 hours'
  `);
  return Number(result.rows[0]!.n);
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
  /** `u:<users.id>` or `g:<client_diag_tickets.id>`. */
  subjectKey: string;
  receiptId: string;
  source: ConnectivitySource;
  userId: number | null;
  username: string | null;
  role: string | null;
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
  r.subject_key, r.receipt_id, r.source, r.user_id, u.username, u.role, p.code as person_code, p.display_name as person_name,
  r.guest_label, r.platform, r.client_version, r.suite, r.episode_id, r.phase, r.status, r.verdict_code, r.started_at, r.ended_at,
  r.duration_sec, r.clock_status, r.ingress_host, host(r.client_ip) as client_ip, r.received_at, r.expires_at`;
const REPORT_JOINS = sql`left join users u on u.id = r.user_id left join people p on p.id = r.person_id`;

function reportOf(row: Row): ConnectivityReportRow {
  return {
    subjectKey: String(row.subject_key),
    receiptId: String(row.receipt_id),
    source: row.source as ConnectivitySource,
    userId: nullableNumber(row.user_id),
    username: nullableText(row.username),
    role: nullableText(row.role),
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

/** What every read of the owner's answers from: a report still kept, and not a test login's or a test person's. */
const REPORT_IS_READ = sql`r.expires_at > now() and ${liveUserSql(sql`r.user_id`)} and ${livePersonSql(sql`r.person_id`)}`;

/** The kept reports, newest first, without their bodies. */
export async function listConnectivityReports(
  db: Database,
  input: { limit: number; sinceDays?: number; userId?: number },
): Promise<ConnectivityReportRow[]> {
  const where: SQL[] = [REPORT_IS_READ];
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
): Promise<(ConnectivityReportRow & { report: unknown; reportSha256: Buffer }) | null> {
  const result = await db.execute<Row>(sql`
    select ${REPORT_COLUMNS}, r.report, r.report_sha256 from client_connectivity_reports r ${REPORT_JOINS}
     where r.receipt_id = ${receiptId}::uuid and ${REPORT_IS_READ}
  `);
  const row = result.rows[0];
  return row === undefined ? null : { ...reportOf(row), report: row.report, reportSha256: row.report_sha256 as Buffer };
}

/**
 * One row per episode: its last word (`closed`, else `manual`, else `open`), filed by when that row was received. The
 * period and the other filters look at that row alone.
 */
const EPISODES = sql`
  select distinct on (r.subject_key, r.source, r.episode_id) r.id
    from client_connectivity_reports r
   where ${REPORT_IS_READ}
   order by r.subject_key, r.source, r.episode_id, array_position(array['closed', 'manual', 'open'], r.phase),
            r.received_at desc, r.id desc`;

export interface ConnectivityEpisodeFilter {
  /** Received from (in) to (out). */
  from: Date;
  to: Date;
  subjectKey?: string | undefined;
  /** A login's role, or `guest`. */
  role?: string | undefined;
  source?: ConnectivitySource | undefined;
  platform?: string | undefined;
  suite?: string | undefined;
  verdictCode?: string | undefined;
  problemsOnly?: boolean | undefined;
}

export type ConnectivityEpisodeRow = ConnectivityReportRow & {
  /** The words of the headline verdict (`status`, `verdict_code`). */
  verdictTitle: string;
};

/** The episodes a filter matches, the latest received first, and how many there are in all. */
export async function listConnectivityEpisodes(
  db: Database,
  filter: ConnectivityEpisodeFilter,
  limit: number,
): Promise<{ rows: ConnectivityEpisodeRow[]; total: number }> {
  const where: SQL[] = [
    sql`r.received_at >= ${filter.from.toISOString()}::timestamptz`,
    sql`r.received_at < ${filter.to.toISOString()}::timestamptz`,
  ];
  if (filter.subjectKey !== undefined) where.push(sql`r.subject_key = ${filter.subjectKey}`);
  if (filter.role === "guest") where.push(sql`r.user_id is null`);
  else if (filter.role !== undefined) where.push(sql`u.role::text = ${filter.role}`);
  if (filter.source !== undefined) where.push(sql`r.source = ${filter.source}`);
  if (filter.platform !== undefined) where.push(sql`r.platform = ${filter.platform}`);
  if (filter.suite !== undefined) where.push(sql`r.suite = ${filter.suite}`);
  if (filter.verdictCode !== undefined) where.push(sql`r.verdict_code = ${filter.verdictCode}`);
  if (filter.problemsOnly === true) where.push(sql`r.status in ('warn', 'fail')`);
  // The body is opened only for the rows of the answer: it is up to 512 KiB.
  const result = await db.execute<Row>(sql`
    with episodes as (${EPISODES}),
    page as (
      select ${REPORT_COLUMNS}, r.id, count(*) over ()::int as total
        from episodes join client_connectivity_reports r on r.id = episodes.id ${REPORT_JOINS}
       where ${sql.join(where, sql` and `)}
       order by r.received_at desc, r.id desc limit ${limit}
    )
    select page.*, ${verdictTitleSql(sql`body.report`, sql`page.status`, sql`page.verdict_code`)} as verdict_title
      from page join client_connectivity_reports body on body.id = page.id
     order by page.received_at desc, page.id desc
  `);
  return {
    rows: result.rows.map((row) => ({ ...reportOf(row), verdictTitle: String(row.verdict_title ?? row.verdict_code) })),
    total: Number(result.rows[0]?.total ?? 0),
  };
}

function verdictTitleSql(report: SQL, status: SQL, code: SQL): SQL {
  return sql`jsonb_path_query_first(${report}, '$.verdicts[*] ? (@.code == $code && @.status == $status).title',
    jsonb_build_object('code', ${code}, 'status', ${status}), true) #>> '{}'`;
}

/** Whose episodes, of which suites and with which headline verdicts a period holds: one row per combination. */
export async function listConnectivityFacets(
  db: Database,
  input: { from: Date; to: Date },
): Promise<Array<{ subjectKey: string; subjectName: string; suite: string; verdictCode: string }>> {
  const result = await db.execute<Row>(sql`
    with episodes as (${EPISODES})
    select distinct r.subject_key, coalesce(r.guest_label, p.display_name, u.username) as subject_name, r.suite, r.verdict_code
      from episodes join client_connectivity_reports r on r.id = episodes.id ${REPORT_JOINS}
     where r.received_at >= ${input.from.toISOString()}::timestamptz and r.received_at < ${input.to.toISOString()}::timestamptz
  `);
  return result.rows.map((row) => ({
    subjectKey: String(row.subject_key),
    subjectName: String(row.subject_name),
    suite: String(row.suite),
    verdictCode: String(row.verdict_code),
  }));
}

export interface ConnectivityCounterpart {
  /** The report asked about. */
  receiptId: string;
  /** The other program's report of the same person at the same time. */
  counterpartId: string;
  platform: string;
  suite: string;
  status: string;
  verdictCode: string;
  clockStatus: string;
}

/**
 * The other program's reports of the same person whose time touches each report's within `withinSec`, one per episode.
 * The times are the two programs' own. Whether they checked the same thing on the same computer, the reader decides
 * from `suite` and `platform`.
 */
export async function listConnectivityCounterparts(
  db: Database,
  input: { receiptIds: readonly string[]; withinSec: number },
): Promise<ConnectivityCounterpart[]> {
  if (input.receiptIds.length === 0) return [];
  const result = await db.execute<Row>(sql`
    select distinct on (asked.id, r.episode_id) asked.receipt_id, r.receipt_id as counterpart_id, r.platform, r.suite, r.status,
           r.verdict_code, r.clock_status
      from client_connectivity_reports asked
      join client_connectivity_reports r on r.subject_key = asked.subject_key and r.source <> asked.source
       and r.started_at <= coalesce(asked.ended_at, asked.started_at) + make_interval(secs => ${input.withinSec}::int)
       and coalesce(r.ended_at, r.started_at) >= asked.started_at - make_interval(secs => ${input.withinSec}::int)
     where asked.receipt_id = any(${sql.param([...input.receiptIds])}::uuid[]) and ${REPORT_IS_READ}
     order by asked.id, r.episode_id, array_position(array['closed', 'manual', 'open'], r.phase), r.id desc
  `);
  return result.rows.map((row) => ({
    receiptId: String(row.receipt_id),
    counterpartId: String(row.counterpart_id),
    platform: String(row.platform),
    suite: String(row.suite),
    status: String(row.status),
    verdictCode: String(row.verdict_code),
    clockStatus: String(row.clock_status),
  }));
}

/** Every kept phase of one episode, in the order they came. */
export async function listConnectivityPhases(
  db: Database,
  episode: { subjectKey: string; source: ConnectivitySource; episodeId: string },
): Promise<Array<{ receiptId: string; phase: string; receivedAt: Date }>> {
  const result = await db.execute<Row>(sql`
    select r.receipt_id, r.phase, r.received_at from client_connectivity_reports r
     where r.subject_key = ${episode.subjectKey} and r.source = ${episode.source} and r.episode_id = ${episode.episodeId}::uuid
       and ${REPORT_IS_READ}
     order by r.received_at, r.id
  `);
  return result.rows.map((row) => ({ receiptId: String(row.receipt_id), phase: String(row.phase), receivedAt: date(row.received_at) }));
}

/** The suites that probe a VPN node: the only bodies the search below opens. */
const VPN_PROBE_SUITES = sql`('vpnprobe', 'ab_vpn')`;

/**
 * For each VPN setting: the report nearest in time to `at` whose probe of it succeeded, anybody's. A probe is a check
 * whose field `versionField` holds the setting's name, and it succeeded with the status `ok`.
 */
export async function findNearestVpnProbes(
  db: Database,
  input: { configVersions: readonly string[]; versionField: string; at: Date; exceptReceiptId: string },
): Promise<Array<{ configVersion: string; receiptId: string; subjectName: string; platform: string; startedAt: Date }>> {
  if (input.configVersions.length === 0) return [];
  const result = await db.execute<Row>(sql`
    select distinct on (asked.version) asked.version, r.receipt_id, r.platform, r.started_at,
           coalesce(r.guest_label, p.display_name, u.username) as subject_name
      from unnest(${sql.param([...input.configVersions])}::text[]) asked(version)
      join client_connectivity_reports r on r.suite in ${VPN_PROBE_SUITES} and r.receipt_id <> ${input.exceptReceiptId}::uuid
      ${REPORT_JOINS}
     where ${REPORT_IS_READ}
       and jsonb_path_exists(r.report,
         '$.checks[*] ? (@.status == "ok" && exists (@.fields[*] ? (@.key == $field && @.value == $version)))',
         jsonb_build_object('field', ${input.versionField}::text, 'version', asked.version), true)
     order by asked.version, abs(extract(epoch from r.started_at - ${input.at.toISOString()}::timestamptz)), r.id desc
  `);
  return result.rows.map((row) => ({
    configVersion: String(row.version),
    receiptId: String(row.receipt_id),
    subjectName: String(row.subject_name),
    platform: String(row.platform),
    startedAt: date(row.started_at),
  }));
}

/** The slots of a VPN node's probe responder each hour has: every one is a key of its own, given out once. */
export const VPN_PROBE_SLOTS = 100;

/** The hourly keys a ticket has taken since `sinceEpoch`, on every node and mode. */
export async function countVpnProbeClaims(db: Database, input: { ticketId: number; sinceEpoch: number }): Promise<number> {
  const result = await db.execute<Row>(sql`
    select count(*)::int as n from client_diag_vpn_slot_claims where ticket_id = ${input.ticketId} and epoch >= ${input.sinceEpoch}
  `);
  return Number(result.rows[0]!.n);
}

/**
 * Takes the first free slot of a node's mode in an hour, looking from `offset` around; null when all are taken. A slot
 * is given out once for good: the row outlives the api's restarts. Another request that takes the same slot first
 * leaves this one the next.
 */
export async function claimVpnProbeSlot(
  db: Database,
  input: { node: string; mode: string; epoch: number; offset: number; ticketId: number; expiresAt: Date },
): Promise<number | null> {
  for (let attempt = 0; attempt < VPN_PROBE_SLOTS; attempt += 1) {
    const result = await db.execute<Row>(sql`
      with free as (
        select seat.slot from generate_series(0, ${VPN_PROBE_SLOTS - 1}::int) step,
               lateral (select (${input.offset}::int + step) % ${VPN_PROBE_SLOTS}::int as slot) seat
         where not exists (select 1 from client_diag_vpn_slot_claims taken where taken.node = ${input.node}
           and taken.mode = ${input.mode} and taken.epoch = ${input.epoch} and taken.slot = seat.slot)
         order by step limit 1
      ), claimed as (
        insert into client_diag_vpn_slot_claims (node, mode, epoch, slot, ticket_id, expires_at)
        select ${input.node}::text, ${input.mode}::text, ${input.epoch}::bigint, free.slot, ${input.ticketId}::bigint,
               ${input.expiresAt.toISOString()}::timestamptz
          from free
        on conflict do nothing returning slot
      )
      select (select slot from free) as free, (select slot from claimed) as claimed
    `);
    const row = result.rows[0]!;
    if (row.claimed !== null) return Number(row.claimed);
    if (row.free === null) return null;
  }
  return null;
}

export interface ExpiredConnectivity {
  reports: number;
  tickets: number;
  vpnSlotClaims: number;
}

/**
 * The nightly retention sweep (worker-services.ts, `fansly.raw-payload-cleanup`): a report past its 30 days, a ticket
 * 7 days after it ended or was revoked, a VPN probe slot once its ticket's day of probes no longer counts it. Hub's own
 * diagnostics of its people's computers, never a captured platform fact.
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
