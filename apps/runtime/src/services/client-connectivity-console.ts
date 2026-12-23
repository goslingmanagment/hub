import {
  CONNECTIVITY_CONFIG_VERSION_FIELD,
  CONNECTIVITY_LIST_LIMIT,
  type AdminConnectivityReportResponse,
  type AdminConnectivityReportsQuery,
  type AdminConnectivityReportsResponse,
  type AdminDiagTicketIssueBody,
  type AdminDiagTicketIssueResponse,
  type AdminDiagTicketsResponse,
  type ConnectivityCorrelationState,
  type ConnectivityReportHead,
  type ConnectivityReportV1,
} from "@agency_hub_core/contracts";
import {
  findNearestVpnProbes,
  getConnectivityReport,
  listConnectivityCounterparts,
  listConnectivityEpisodes,
  listConnectivityFacets,
  listConnectivityPhases,
  listDiagTickets,
  revokeDiagTicket,
  type ConnectivityCounterpart,
  type ConnectivityReportRow,
  type Database,
} from "@agency_hub_core/db";
import {
  businessDateToUtcStart,
  MOSCOW_TIME_ZONE,
  moscowDayOfMs,
  nextBusinessDate,
  type AppConfig,
} from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { recordAudit, withAuditTransaction, type HumanAuthPrincipal } from "./auth.ts";
import { agencyVpnNodeOf, issueDiagTicket, loadConnectivitySwitches, vpnProbeNodes } from "./client-connectivity.ts";
import { BadRequestError, NotFoundError } from "./errors.ts";

// The owner's console of connection diagnostics («Система → Разработка → Связь и обрывы»): what the team's computers
// reported in the last 30 days, and ChatGoose Doctor's tickets. Database only; the reports themselves are kept by
// client-connectivity.ts. Read by the live owner alone (modules/client/connectivity.ts).

const DEFAULT_DAYS = 7;
/** How far apart an outage in the browser and Doctor's check of the same computer may be and still be one moment. */
export const CONNECTIVITY_PAIR_SEC = 30;
const TICKETS_LIMIT = 200;

type PairSide = Pick<ConnectivityReportRow, "platform" | "suite" | "status" | "verdictCode" | "clockStatus">;
type PairState = Exclude<ConnectivityCorrelationState, "no_doctor_data">;

const PREVIEW_VERDICT = /^(?:preview_|cloudflare_|downloads_cut$)/;
/** What a comparison with and without the VPN found wrong, by whose service it is. */
const AB_VERDICTS = {
  hub: ["vpn_tradeoff", "vpn_breaks_hub", "vpn_fixes_hub", "both_bad"],
  previews: ["vpn_tradeoff", "vpn_breaks_previews", "vpn_fixes_previews", "both_bad"],
} as const;

/** Which service an extension's report is about; null for a suite that came later than this code. */
function extensionTopic(report: Pick<PairSide, "suite" | "verdictCode">): keyof typeof AB_VERDICTS | null {
  switch (report.suite) {
    case "ext_outage": return "hub";
    case "ext_previews": return "previews";
    case "ext_check": return PREVIEW_VERDICT.test(report.verdictCode) ? "previews" : "hub";
    default: return null;
  }
}

/** How Doctor found that very service: null when its report was about something else, or could not tell. */
function doctorFound(topic: keyof typeof AB_VERDICTS, doctor: Pick<PairSide, "suite" | "status" | "verdictCode">): "healthy" | "fault" | null {
  if (doctor.status === "unknown") return null;
  const healthy = doctor.status === "ok";
  switch (doctor.suite) {
    case "network":
      return topic === "hub" ? (healthy ? "healthy" : "fault") : null;
    case "previews":
      return topic === "previews" ? (healthy ? "healthy" : "fault") : null;
    case "session": {
      // The watch's reports are about Hub, but its button «Сбой сейчас» takes a look at the previews too.
      const about = PREVIEW_VERDICT.test(doctor.verdictCode) ? "previews" : "hub";
      return topic === about ? (healthy ? "healthy" : "fault") : null;
    }
    case "ab_vpn":
      if (healthy) return "healthy";
      return (AB_VERDICTS[topic] as readonly string[]).includes(doctor.verdictCode) ? "fault" : null;
    default:
      return null;
  }
}

/**
 * What one pair of reports of the same moment says, or null when it says nothing: both programs were content. A sure
 * word needs a failure in the browser, Doctor's look at the same service, one kind of computer and two right clocks.
 */
function pairState(extension: PairSide, doctor: PairSide): PairState | null {
  if (extension.status === "ok") return doctor.status === "ok" ? null : "possible";
  if (extension.status === "unknown") return "possible";
  if (extension.clockStatus !== "ok" || doctor.clockStatus !== "ok" || extension.platform !== doctor.platform) return "possible";
  const topic = extensionTopic(extension);
  const found = topic === null ? null : doctorFound(topic, doctor);
  if (found === null) return "possible";
  return found === "healthy" ? "browser_only" : "both";
}

/** The strongest word first: «only in the browser» needs every sure check of the moment to be healthy. */
const PAIR_ORDER = ["both", "browser_only", "possible"] as const;

/** How a report reads beside the other program's reports of the same moment. Pure. */
export function connectivityCorrelation(
  report: PairSide & Pick<ConnectivityReportRow, "source">,
  counterparts: ReadonlyArray<PairSide & Pick<ConnectivityCounterpart, "counterpartId">>,
): ConnectivityReportHead["correlation"] {
  if (counterparts.length === 0) {
    // Without a failure in the browser there is nothing Doctor could have explained.
    return report.source === "chatgoose" && report.status !== "ok" ? { state: "no_doctor_data", receiptIds: [] } : null;
  }
  const states = counterparts.map((other) => (report.source === "doctor" ? pairState(other, report) : pairState(report, other)));
  const state = PAIR_ORDER.find((one) => states.includes(one));
  if (state === undefined) return null;
  return { state, receiptIds: counterparts.filter((_, index) => states[index] === state).map((other) => other.counterpartId) };
}

function headOf(
  row: ConnectivityReportRow & { verdictTitle: string },
  counterparts: readonly ConnectivityCounterpart[],
  config: Pick<AppConfig, "connectivityVpnProbe">,
): ConnectivityReportHead {
  return {
    receiptId: row.receiptId,
    subject: {
      key: row.subjectKey,
      kind: row.guestLabel === null ? "user" : "guest",
      name: row.guestLabel ?? row.personName ?? row.username ?? "",
      username: row.username,
      role: row.role,
    },
    source: row.source,
    platform: row.platform as ConnectivityReportHead["platform"],
    clientVersion: row.clientVersion,
    suite: row.suite,
    episodeId: row.episodeId,
    phase: row.phase as ConnectivityReportHead["phase"],
    status: row.status as ConnectivityReportHead["status"],
    verdictCode: row.verdictCode,
    verdictTitle: row.verdictTitle,
    startedAt: row.startedAt.toISOString(),
    endedAt: row.endedAt?.toISOString() ?? null,
    durationSec: row.durationSec,
    clockStatus: row.clockStatus as ConnectivityReportHead["clockStatus"],
    vpnAgencyEgress: agencyVpnNodeOf(config, row.clientIp),
    correlation: connectivityCorrelation(row, counterparts.filter((other) => other.receiptId === row.receiptId)),
    receivedAt: row.receivedAt.toISOString(),
  };
}

const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, "ru");

export async function readConnectivityReports(
  app: AppContext,
  query: AdminConnectivityReportsQuery,
  now: Date = new Date(),
): Promise<AdminConnectivityReportsResponse> {
  const to = query.to ?? moscowDayOfMs(now.getTime());
  const from = query.from
    ?? moscowDayOfMs(businessDateToUtcStart(to).getTime() - (DEFAULT_DAYS - 1) * 24 * 60 * 60 * 1000);
  if (from > to) throw new BadRequestError("`from` is after `to`");
  const period = { from: businessDateToUtcStart(from), to: businessDateToUtcStart(nextBusinessDate(to)) };
  const { rows, total } = await listConnectivityEpisodes(app.db, {
    ...period,
    subjectKey: query.subject,
    role: query.role,
    source: query.source,
    platform: query.platform,
    suite: query.suite,
    verdictCode: query.verdict,
    problemsOnly: query.problemsOnly,
  }, CONNECTIVITY_LIST_LIMIT);
  const counterparts = await listConnectivityCounterparts(app.db, {
    receiptIds: rows.map((row) => row.receiptId),
    withinSec: CONNECTIVITY_PAIR_SEC,
  });
  const facets = await listConnectivityFacets(app.db, period);
  const subjects = new Map(facets.map((one) => [one.subjectKey, one.subjectName]));
  return {
    range: { from, to, timeZone: MOSCOW_TIME_ZONE },
    items: rows.map((row) => headOf(row, counterparts, app.config)),
    total,
    facets: {
      subjects: [...subjects].map(([key, name]) => ({ key, kind: key.startsWith("g:") ? "guest" as const : "user" as const, name }))
        .sort(byName),
      suites: [...new Set(facets.map((one) => one.suite))].sort(),
      verdicts: [...new Set(facets.map((one) => one.verdictCode))].sort(),
    },
    asOf: now.toISOString(),
  };
}

/** The VPN settings a report probed, by the names `diagVpnProbe` gave them. Reads any shape: a later report too. Pure. */
export function probedConfigVersions(report: unknown): string[] {
  const checks = (report as Partial<ConnectivityReportV1> | null)?.checks;
  const versions = (Array.isArray(checks) ? checks : []).flatMap((check) => (Array.isArray(check?.fields) ? check.fields : [])
    .filter((field) => field?.key === CONNECTIVITY_CONFIG_VERSION_FIELD && typeof field.value === "string")
    .map((field) => field.value as string));
  return [...new Set(versions)].filter((version) => /^[0-9a-f]{8}$/.test(version));
}

function headlineTitle(report: unknown, code: string): string {
  const verdicts = (report as Partial<ConnectivityReportV1> | null)?.verdicts;
  return (Array.isArray(verdicts) ? verdicts : []).find((verdict) => verdict?.code === code)?.title ?? code;
}

export async function readConnectivityReport(app: AppContext, receiptId: string): Promise<AdminConnectivityReportResponse> {
  const row = await getConnectivityReport(app.db, receiptId);
  if (row === null) throw new NotFoundError("No such connection report");
  const versions = probedConfigVersions(row.report);
  const [counterparts, phases, successes] = await Promise.all([
    listConnectivityCounterparts(app.db, { receiptIds: [row.receiptId], withinSec: CONNECTIVITY_PAIR_SEC }),
    listConnectivityPhases(app.db, row),
    findNearestVpnProbes(app.db, {
      configVersions: versions,
      versionField: CONNECTIVITY_CONFIG_VERSION_FIELD,
      at: row.startedAt,
      exceptReceiptId: row.receiptId,
    }),
  ]);
  return {
    ...headOf({ ...row, verdictTitle: headlineTitle(row.report, row.verdictCode) }, counterparts, app.config),
    report: row.report as Record<string, unknown>,
    reportSha256: row.reportSha256.toString("hex"),
    clientIp: row.clientIp,
    ingressHost: row.ingressHost,
    expiresAt: row.expiresAt.toISOString(),
    phases: phases.map((one) => ({
      receiptId: one.receiptId,
      phase: one.phase as ConnectivityReportHead["phase"],
      receivedAt: one.receivedAt.toISOString(),
    })),
    nearestVpnProbes: versions.map((configVersion) => {
      const success = successes.find((one) => one.configVersion === configVersion);
      return {
        configVersion,
        success: success === undefined ? null : {
          receiptId: success.receiptId,
          subjectName: success.subjectName,
          platform: success.platform as ConnectivityReportHead["platform"],
          startedAt: success.startedAt.toISOString(),
        },
      };
    }),
  };
}

export async function readDiagTickets(app: AppContext, input: { all: boolean }): Promise<AdminDiagTicketsResponse> {
  const switches = await loadConnectivitySwitches(app);
  const tickets = await listDiagTickets(app.db, { all: input.all, limit: TICKETS_LIMIT });
  return {
    tickets: tickets.map((ticket) => ({
      id: ticket.id,
      codePrefix: ticket.codePrefix,
      subject: ticket.userId === null
        ? { kind: "guest", name: ticket.guestLabel ?? "", username: null }
        : { kind: "user", name: ticket.personName ?? ticket.username ?? "", username: ticket.username },
      preset: ticket.preset,
      vpnNodes: ticket.vpnNodes,
      origin: ticket.origin,
      usedCount: ticket.usedCount,
      maxReports: ticket.maxReports,
      createdAt: ticket.createdAt.toISOString(),
      expiresAt: ticket.expiresAt.toISOString(),
      revokedAt: ticket.revokedAt?.toISOString() ?? null,
    })),
    doctorEnabled: switches.connectionDoctorEnabled,
    vpnProbeEnabled: switches.connectionDoctorEnabled && switches.connectionDoctorVpnProbeEnabled,
    vpnNodes: vpnProbeNodes(app.config),
  };
}

/** Issues a ticket from the console. Its code goes to the answer alone: neither a log line nor the audit row holds it. */
export async function issueConsoleDiagTicket(
  app: AppContext,
  principal: HumanAuthPrincipal,
  body: AdminDiagTicketIssueBody,
): Promise<AdminDiagTicketIssueResponse> {
  return withAuditTransaction(app, async (tx) => {
    const issued = await issueDiagTicket({ db: tx as Database, config: app.config }, {
      login: body.login,
      guest: body.guest,
      preset: body.preset,
      vpnNodes: body.vpnNodes,
      days: body.days,
      maxReports: body.maxReports,
      origin: "console",
      createdByUserId: principal.user.id,
    });
    await recordAudit({ db: tx }, {
      actorUserId: principal.user.id,
      source: "api",
      eventType: "diag_ticket.issued",
      metadata: { ticketId: issued.id, preset: body.preset, login: body.login ?? null, guest: body.guest ?? null, vpnNodes: body.vpnNodes ?? [] },
    });
    return { id: issued.id, code: issued.code, link: issued.link, expiresAt: issued.expiresAt.toISOString() };
  });
}

export async function revokeConsoleDiagTicket(app: AppContext, principal: HumanAuthPrincipal, id: number): Promise<void> {
  await withAuditTransaction(app, async (tx) => {
    if (!await revokeDiagTicket(tx as Database, id)) throw new NotFoundError("No such ticket to revoke");
    await recordAudit({ db: tx }, {
      actorUserId: principal.user.id,
      source: "api",
      eventType: "diag_ticket.revoked",
      metadata: { ticketId: id },
    });
  });
}
