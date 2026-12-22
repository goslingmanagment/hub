import { InvalidArgumentError, type Command } from "commander";

import {
  DIAG_PRESET_SUITES,
  DIAG_TICKET_DAYS_MAX,
  DIAG_TICKET_REPORTS_MAX,
  type ConnectivityReportV1,
  type DiagPreset,
} from "@agency_hub_core/contracts";
import {
  findUserByUsername,
  getConnectivityReport,
  listConnectivityReports,
  listDiagTickets,
  revokeDiagTicket,
  type ConnectivityReportRow,
  type DiagTicketRow,
} from "@agency_hub_core/db";
import type { AppConfig } from "@agency_hub_core/shared";

import { createAppContext } from "../bootstrap.ts";
import {
  agencyVpnNodeOf,
  DIAG_TICKET_DAYS_DEFAULT,
  DIAG_TICKET_REPORTS_DEFAULT,
  issueDiagTicket,
  loadConnectivitySwitches,
} from "./client-connectivity.ts";

/**
 * Connection diagnostics from the command line (0482), beside the console's «Связь и обрывы»:
 *  - `diag:issue`, `diag:list`, `diag:revoke` — ChatGoose Doctor's tickets;
 *  - `connectivity:list`, `connectivity:show` — the reports kept (30 days).
 * Sending the printed link to a person is the owner's word.
 */

const PRESETS = Object.keys(DIAG_PRESET_SUITES) as DiagPreset[];
const RECEIPT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parsePreset(value: string): DiagPreset {
  if (!PRESETS.includes(value as DiagPreset)) throw new InvalidArgumentError(`one of ${PRESETS.join(", ")}`);
  return value as DiagPreset;
}

function parseIntWithin(max: number) {
  return (value: string): number => {
    const parsed = /^\d+$/.test(value) ? Number(value) : 0;
    if (parsed < 1 || parsed > max) throw new InvalidArgumentError(`a whole number from 1 to ${max}`);
    return parsed;
  };
}

const minute = (at: Date) => `${at.toISOString().slice(0, 16)}Z`;

export function formatDiagTickets(tickets: readonly DiagTicketRow[], now: Date): string {
  if (tickets.length === 0) return "no tickets";
  return tickets.map((ticket) => {
    const who = ticket.userId === null ? `guest «${ticket.guestLabel}»` : `${ticket.username} (${ticket.personCode ?? "no person"})`;
    const state = ticket.revokedAt !== null
      ? `revoked ${minute(ticket.revokedAt)}`
      : ticket.expiresAt <= now ? `expired ${minute(ticket.expiresAt)}` : `until ${minute(ticket.expiresAt)}`;
    return [
      `#${ticket.id}`, `${ticket.codePrefix}-…`, who, ticket.preset,
      ...(ticket.vpnNodes.length > 0 ? [`vpn ${ticket.vpnNodes.join(",")}`] : []),
      `${ticket.usedCount}/${ticket.maxReports} reports`, state, ticket.origin,
    ].join("  ");
  }).join("\n");
}

function whoOf(report: ConnectivityReportRow): string {
  return report.guestLabel !== null ? `guest «${report.guestLabel}»` : `${report.username ?? "?"} (${report.personCode ?? "no person"})`;
}

function fromOf(report: ConnectivityReportRow, config: Pick<AppConfig, "connectivityVpnProbe">): string {
  const node = agencyVpnNodeOf(config, report.clientIp);
  return `${report.clientIp ?? "no address"}${node === null ? "" : ` [our VPN: ${node}]`}`;
}

export function formatConnectivityReports(
  reports: readonly ConnectivityReportRow[],
  config: Pick<AppConfig, "connectivityVpnProbe">,
): string {
  if (reports.length === 0) return "no reports";
  return reports.map((report) => [
    minute(report.receivedAt), report.receiptId, whoOf(report), `${report.source}/${report.suite}`, report.phase,
    `${report.status} ${report.verdictCode}`, ...(report.durationSec === null ? [] : [`${report.durationSec} s`]),
    report.platform, fromOf(report, config),
  ].join("  ")).join("\n");
}

export function formatConnectivityReport(
  report: ConnectivityReportRow & { report: unknown },
  config: Pick<AppConfig, "connectivityVpnProbe">,
): string {
  const body = report.report as ConnectivityReportV1;
  const lines = [
    `${report.receiptId}  ${whoOf(report)}`,
    `${report.source} ${report.clientVersion}, ${report.platform} (${body.app.os}, ${body.app.arch}), from ${fromOf(report, config)}, via ${report.ingressHost ?? "?"}`,
    `${report.suite}, ${report.phase}, episode ${report.episodeId}`,
    `started ${minute(report.startedAt)}${report.endedAt === null ? ", not over" : `, ended ${minute(report.endedAt)} (${report.durationSec} s)`}, `
      + `clock ${report.clockStatus}, received ${minute(report.receivedAt)}, kept until ${minute(report.expiresAt)}`,
    "",
    ...body.verdicts.map((verdict) => `[${verdict.status}] ${verdict.code}: ${verdict.title}${verdict.detail ? ` — ${verdict.detail}` : ""}`),
    "",
    ...body.checks.flatMap((check) => [
      `[${check.status}] ${check.type}${check.target ? ` → ${check.target}` : ""}: ${check.summary ?? check.title}`
        + (check.error ? ` (${check.error.code}${check.error.message ? `: ${check.error.message}` : ""})` : ""),
      ...check.fields.map((field) => `    ${field.label}: ${JSON.stringify(field.value)}${field.unit ? ` ${field.unit}` : ""}`),
    ]),
    ...(body.truncated ? ["", "The program cut events or fields to fit the size."] : []),
  ];
  return lines.join("\n");
}

export function registerConnectivityCommands(program: Command): void {
  program
    .command("diag:issue")
    .description("Issue a ChatGoose Doctor ticket; prints its link once (only a hash is kept)")
    .option("--login <login>", "a login of the live team")
    .option("--guest <name>", "or a guest by name: a candidate with no login")
    .option("--person <code>", "the guest's person in the registry")
    .option("--preset <preset>", PRESETS.join(" | "), parsePreset, "outage" satisfies DiagPreset)
    .option("--vpn <nodes...>", "VPN nodes whose live probe the ticket offers (never a guest's)")
    .option("--days <n>", "days it is valid", parseIntWithin(DIAG_TICKET_DAYS_MAX), DIAG_TICKET_DAYS_DEFAULT)
    .option("--max-reports <n>", "reports it may keep", parseIntWithin(DIAG_TICKET_REPORTS_MAX), DIAG_TICKET_REPORTS_DEFAULT)
    .action(async (options: {
      login?: string; guest?: string; person?: string; preset: DiagPreset; vpn?: string[]; days: number; maxReports: number;
    }) => {
      const app = await createAppContext();
      try {
        const issued = await issueDiagTicket(app, {
          login: options.login,
          guest: options.guest,
          personCode: options.person,
          preset: options.preset,
          vpnNodes: options.vpn,
          days: options.days,
          maxReports: options.maxReports,
          origin: "cli",
          createdByUserId: null,
        });
        console.log(`#${issued.id}  ${issued.code}  until ${minute(issued.expiresAt)}\n${issued.link}`);
        if (!(await loadConnectivitySwitches(app)).connectionDoctorEnabled) {
          console.log("connectionDoctorEnabled is off: Hub answers this ticket 503 until the owner switches it on");
        }
      } finally {
        await app.close();
      }
    });

  program
    .command("diag:list")
    .description("ChatGoose Doctor tickets that still open, newest first")
    .option("--all", "the expired and revoked ones too, until the nightly job takes them (7 days)")
    .option("--limit <n>", "how many", parseIntWithin(500), 50)
    .action(async (options: { all?: boolean; limit: number }) => {
      const app = await createAppContext();
      try {
        console.log(formatDiagTickets(await listDiagTickets(app.db, { all: options.all === true, limit: options.limit }), new Date()));
      } finally {
        await app.close();
      }
    });

  program
    .command("diag:revoke")
    .description("End a ChatGoose Doctor ticket at once; its reports stay")
    .argument("<id>", "the ticket's number (diag:list)", parseIntWithin(Number.MAX_SAFE_INTEGER))
    .action(async (id: number) => {
      const app = await createAppContext();
      try {
        if (!await revokeDiagTicket(app.db, id)) throw new Error(`no ticket #${id} to revoke`);
        console.log(`#${id} revoked`);
      } finally {
        await app.close();
      }
    });

  program
    .command("connectivity:list")
    .description("Connection reports, newest first")
    .option("--login <login>", "of one login")
    .option("--days <n>", "received in the last n days", parseIntWithin(30), 7)
    .option("--limit <n>", "how many", parseIntWithin(500), 50)
    .action(async (options: { login?: string; days: number; limit: number }) => {
      const app = await createAppContext();
      try {
        const user = options.login === undefined ? undefined : await findUserByUsername(app.db, options.login.trim());
        if (options.login !== undefined && user === undefined) throw new Error(`no login ${options.login}`);
        const reports = await listConnectivityReports(app.db, {
          limit: options.limit,
          sinceDays: options.days,
          ...(user === undefined ? {} : { userId: user.id }),
        });
        console.log(formatConnectivityReports(reports, app.config));
      } finally {
        await app.close();
      }
    });

  program
    .command("connectivity:show")
    .description("One connection report: its verdicts and checks")
    .argument("<receipt>", "the receipt (connectivity:list)")
    .option("--json", "the report as it was kept, as JSON")
    .action(async (receipt: string, options: { json?: boolean }) => {
      if (!RECEIPT.test(receipt)) throw new Error("<receipt> is a uuid (connectivity:list)");
      const app = await createAppContext();
      try {
        const report = await getConnectivityReport(app.db, receipt);
        if (report === null) throw new Error(`no connection report ${receipt}`);
        console.log(options.json ? JSON.stringify(report.report, null, 2) : formatConnectivityReport(report, app.config));
      } finally {
        await app.close();
      }
    });
}
