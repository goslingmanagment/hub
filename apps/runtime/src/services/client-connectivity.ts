import { createHash, randomBytes } from "node:crypto";
import { BlockList, isIP } from "node:net";

import {
  connectivityTextProblem,
  DIAG_PRESET_SUITES,
  diagVpnNodeSchema,
  type ClientConnectivityReportResponse,
  type ClientConnectivityTicketResponse,
  type ConnectivityReportV1,
  type DiagPreset,
  type DiagReportSubmitResponse,
  type DiagSessionResponse,
} from "@agency_hub_core/contracts";
import {
  countDiagTicketReportsLastDay,
  countOwnDiagTicketsLastDay,
  findConnectivityPhase,
  findLastChatgooseVersion,
  findPersonRowByCode,
  findPersonRowById,
  findPersonIdOfLogin,
  findUsableDiagTicket,
  findUserByUsername,
  getConfigOverrides,
  insertConnectivityReport,
  insertDiagTicket,
  isTestUser,
  measureConnectivityReport,
  spendDiagTicketReport,
  type ConnectivityPhaseKey,
  type Database,
  type DiagTicketOrigin,
  type DiagTicketRow,
} from "@agency_hub_core/db";
import type { AppConfig } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { requireApiKeyUser, type AuthPrincipal, type HumanAuthPrincipal } from "./auth.ts";
import { loadClientSwitches, logSwitchProblems } from "./client-switches.ts";
import { applyEffectiveOverrides, readFailClosedSwitches } from "./effective-config.ts";
import {
  AppError,
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ServiceUnavailableError,
  UnauthorizedError,
} from "./errors.ts";
import { isTestPrincipal } from "./sandbox/realm.ts";

// Connection diagnostics (0482): two doors to one table of reports. ChatGoose Doctor's: a person gets a one-off ticket;
// their program opens the door with it, asks what to check and leaves its report. The chat extension's: its own token,
// a report of its own and a ticket for the program. A report is kept 30 days for the owner to read
// (client-connectivity-console.ts), and is never a source of shifts, pay or sanctions.

/** The owner's three switches of connection diagnostics, each off and failing closed. */
export const CONNECTIVITY_SWITCH_KEYS = [
  "connectionDoctorEnabled",
  "connectionDoctorVpnProbeEnabled",
  "chatExtensionConnectivityEnabled",
] as const;
export type ConnectivitySwitches = Record<(typeof CONNECTIVITY_SWITCH_KEYS)[number], boolean>;

/** The switches as they are right now; read per request, never kept past it. */
export async function loadConnectivitySwitches(app: AppContext): Promise<ConnectivitySwitches> {
  const overrides = await getConfigOverrides(app.db);
  const { switches, problems } = readFailClosedSwitches(
    CONNECTIVITY_SWITCH_KEYS,
    applyEffectiveOverrides(app.config, overrides),
    overrides,
  );
  logSwitchProblems(app, problems);
  return switches;
}

// --- Tickets ---

/** 32 letters a person does not mix up when typing (no I, L, O, U): 12 of them carry 60 random bits. */
const TICKET_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const TICKET_HEADER = /^DiagTicket +(CGD-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4})$/;

export function newDiagTicketCode(): string {
  const letters = [...randomBytes(12)].map((byte) => TICKET_ALPHABET[byte % TICKET_ALPHABET.length]).join("");
  return `CGD-${letters.slice(0, 4)}-${letters.slice(4, 8)}-${letters.slice(8)}`;
}

export function diagTicketHash(code: string): Buffer {
  return createHash("sha256").update(code, "utf8").digest();
}

export const DIAG_TICKET_DAYS_DEFAULT = 7;
export const DIAG_TICKET_REPORTS_DEFAULT = 200;
/** The page that hands the program over; what follows `#` never leaves the browser. */
const DIAG_PAGE = "https://diag.gosling-agency.com/d/";

export interface IssueDiagTicketInput {
  /** One of the two: a login of the live team, or a guest by name (a candidate with no login). */
  login?: string | undefined;
  guest?: string | undefined;
  /** A guest's person in the registry, by code. A login's person is found by the login. */
  personCode?: string | undefined;
  preset: DiagPreset;
  vpnNodes?: readonly string[] | undefined;
  days?: number | undefined;
  maxReports?: number | undefined;
  origin: DiagTicketOrigin;
  createdByUserId: number | null;
}

/** Issues a ticket. Its code is in the answer this once: only the hash is kept. */
export async function issueDiagTicket(
  app: Pick<AppContext, "db" | "config">,
  input: IssueDiagTicketInput,
): Promise<{ id: number; code: string; link: string; expiresAt: Date }> {
  const guest = input.guest?.trim();
  if ((input.login === undefined) === (guest === undefined)) {
    throw new BadRequestError("Name either a login or a guest");
  }
  if (guest !== undefined && (guest.length < 2 || guest.length > 80 || connectivityTextProblem(guest) !== null)) {
    throw new BadRequestError("A guest's name is 2 to 80 plain characters");
  }
  const vpnNodes = [...new Set(input.vpnNodes ?? [])];
  if (vpnNodes.length > 0 && guest !== undefined) {
    throw new BadRequestError("A guest is not offered the agency's VPN");
  }
  const known = vpnProbeNodes(app.config);
  const unknown = vpnNodes.filter((node) => !known.includes(node) || !diagVpnNodeSchema.safeParse(node).success);
  if (unknown.length > 0) {
    throw new BadRequestError(known.length === 0
      ? "This server has no VPN probe (CONNECTIVITY_VPN_PROBE)"
      : `No VPN node ${unknown.join(", ")}; the server's: ${known.join(", ")}`);
  }

  let userId: number | null = null;
  let personId: number | null = null;
  if (input.login !== undefined) {
    if (input.personCode !== undefined) throw new BadRequestError("A login's person is known by the login");
    const user = await findUserByUsername(app.db, input.login.trim());
    if (!user || user.disabledAt !== null || await isTestUser(app.db, user.id)) {
      throw new NotFoundError(`No live login ${input.login}`);
    }
    userId = user.id;
    personId = await findPersonIdOfLogin(app.db, user.id);
  } else if (input.personCode !== undefined) {
    personId = (await findPersonRowByCode(app.db, input.personCode))?.id ?? null;
    if (personId === null) throw new NotFoundError(`No person ${input.personCode}`);
  }
  const person = personId === null ? null : await findPersonRowById(app.db, personId);
  if (person !== null && (person.state === "left" || person.isTest)) {
    throw new BadRequestError(`${person.code} is not on the team`);
  }

  const code = newDiagTicketCode();
  const { id, expiresAt } = await insertDiagTicket(app.db, {
    codeHash: diagTicketHash(code),
    codePrefix: code.slice(0, 8),
    userId,
    guestLabel: guest ?? null,
    personId,
    preset: input.preset,
    vpnNodes,
    origin: input.origin,
    createdByUserId: input.createdByUserId,
    maxReports: input.maxReports ?? DIAG_TICKET_REPORTS_DEFAULT,
    validDays: input.days ?? DIAG_TICKET_DAYS_DEFAULT,
  });
  return { id, code, link: `${DIAG_PAGE}#${code}&suite=${input.preset}`, expiresAt };
}

// --- The door ---

/** The names nginx serves the door on. In production alone: a dev hub answers on localhost. */
const DIAG_HOSTS: ReadonlySet<string> = new Set([
  "gosling-agency.ru",
  "diag.gosling-agency.com",
  "diag.gosling.agency",
]);

export interface DiagDoorRequest {
  headers: Record<string, string | string[] | undefined>;
  /** The request line's own target, the query included. */
  url: string;
}

export interface DiagDoor {
  codeHash: Buffer;
  ticket: DiagTicketRow;
  switches: ConnectivitySwitches;
  /** The name the request came on. */
  host: string;
}

/**
 * Everything that is decided before the body is read. The name is the `Host` header as it came: behind the proxy
 * Fastify's own `hostname` would believe an `X-Forwarded-Host`. A cookie or an origin means a page, and this door is a
 * program's. Every ticket that does not open answers the same 401.
 */
export async function openDiagDoor(app: AppContext, request: DiagDoorRequest): Promise<DiagDoor> {
  const switches = await loadConnectivitySwitches(app);
  if (!switches.connectionDoctorEnabled) {
    throw new ServiceUnavailableError("Connection diagnostics are switched off");
  }
  const host = typeof request.headers.host === "string" ? request.headers.host.toLowerCase() : "";
  if (app.config.isProduction && !DIAG_HOSTS.has(host)) {
    throw new NotFoundError("Route not found");
  }
  if (request.headers.cookie !== undefined || request.headers.origin !== undefined) {
    throw new ForbiddenError("Connection diagnostics are not for a browser's page");
  }
  if (request.url.includes("?")) {
    throw new NotFoundError("Route not found");
  }
  const code = TICKET_HEADER.exec(request.headers.authorization as string | undefined ?? "")?.[1];
  const codeHash = code === undefined ? null : diagTicketHash(code);
  const ticket = codeHash === null ? null : await findUsableDiagTicket(app.db, codeHash);
  if (codeHash === null || ticket === null) {
    throw new UnauthorizedError();
  }
  return { codeHash, ticket, switches, host };
}

// --- The agency's own VPN ---

/** The nodes the server has a probe responder of, by name. */
export function vpnProbeNodes(config: Pick<AppConfig, "connectivityVpnProbe">): string[] {
  return (config.connectivityVpnProbe?.nodes ?? []).map((one) => one.node);
}

/** An address as Postgres and a person read it: an IPv4 behind a dual-stack socket comes as `::ffff:…`. */
function plainAddress(address: string | null | undefined): string | null {
  const plain = address?.replace(/^::ffff:(?=\d+\.)/i, "") ?? "";
  return isIP(plain) === 0 ? null : plain;
}

/**
 * The agency's VPN node an address belongs to, or null. A report sent through our own VPN comes from the node's address:
 * that is a fact about the report (it is marked so wherever it is shown), never a reason to refuse it.
 */
export function agencyVpnNodeOf(config: Pick<AppConfig, "connectivityVpnProbe">, address: string | null | undefined): string | null {
  const plain = plainAddress(address);
  if (plain === null) return null;
  const family = (ip: string) => (isIP(ip) === 6 ? "ipv6" as const : "ipv4" as const);
  return config.connectivityVpnProbe?.nodes.find((one) => {
    const egress = new BlockList();
    for (const ip of one.egressIps) egress.addAddress(ip, family(ip));
    return egress.check(plain, family(plain));
  })?.node ?? null;
}

// --- diagSession ---

export async function diagSession(
  app: AppContext,
  door: Pick<DiagDoor, "ticket" | "switches">,
  clientAddress: string,
  now: Date = new Date(),
): Promise<DiagSessionResponse> {
  const { ticket, switches } = door;
  const offered = switches.connectionDoctorVpnProbeEnabled ? vpnProbeNodes(app.config) : [];
  const vpnNodes = ticket.vpnNodes.filter((node) => offered.includes(node));
  const probes = (app.config.connectivityVpnProbe?.nodes ?? []).filter((one) => vpnNodes.includes(one.node));
  const suites: readonly string[] = Object.hasOwn(DIAG_PRESET_SUITES, ticket.preset)
    ? DIAG_PRESET_SUITES[ticket.preset as DiagPreset]
    : [];
  const seen = ticket.userId === null ? null : await findLastChatgooseVersion(app.db, ticket.userId);
  return {
    serverTime: now.toISOString(),
    subject: ticket.userId === null
      ? { kind: "guest", name: ticket.guestLabel ?? "" }
      : { kind: "user", name: ticket.personName ?? ticket.username ?? "" },
    preset: ticket.preset,
    suites: suites.filter((suite) => suite !== "vpnprobe" || vpnNodes.length > 0),
    edgeIPv4: app.config.connectivityEdgeIpv4 ?? null,
    chatgooseSeen: seen === null ? null : { version: seen.version, lastSeenAt: seen.lastSeenAt?.toISOString() ?? null },
    vpnNodes,
    vpnProbes: probes.map((one) => ({ node: one.node, modes: one.modes.map((mode) => mode.mode) })),
    vpnAgencyEgress: agencyVpnNodeOf(app.config, clientAddress),
    reportsLeft: ticket.maxReports - ticket.usedCount,
    expiresAt: ticket.expiresAt.toISOString(),
  };
}

// --- diagReportSubmit ---

/** New phases one ticket may keep in 24 hours: an outage a quarter of an hour, with its end. */
export const DIAG_REPORTS_PER_DAY = 50;
/** The CHECK of `client_connectivity_reports.report`. */
export const CONNECTIVITY_REPORT_STORED_MAX_BYTES = 512 * 1024;
const DURATION_MAX_SEC = 86_400;

const VERDICT_WEIGHT = { fail: 3, warn: 2, unknown: 1, ok: 0 } as const;

/** What the list says of a report: its worst status, and the first verdict that says it. */
export function connectivityHeadline(report: Pick<ConnectivityReportV1, "verdicts">): { status: string; verdictCode: string } {
  const worst = report.verdicts.reduce((a, b) => (VERDICT_WEIGHT[b.status] > VERDICT_WEIGHT[a.status] ? b : a));
  return { status: worst.status, verdictCode: worst.code };
}

/** One phase of an episode as it is kept: whose it is, what it says, and where it came from. */
interface KeepReportInput {
  key: ConnectivityPhaseKey;
  report: ConnectivityReportV1;
  /** Of the request's bytes, before they were parsed. */
  reportSha256: Buffer;
  owner: { userId: number | null; personId: number | null; guestLabel: string | null; ticketId: number | null };
  host: string;
  /** Null for the extension: its report keeps no address. */
  clientIp: string | null;
  /** What a NEW phase must pass; a repeat of a kept one never asks. */
  admit?: () => Promise<void>;
}

/**
 * Keeps one phase of one episode, once. The same bytes again are the program's retry: the same receipt, `created` false.
 * Other bytes under the same phase are a 409. Runs inside the caller's transaction.
 */
async function keepConnectivityReport(
  tx: Database,
  input: KeepReportInput,
): Promise<{ created: boolean; receiptId: string; receivedAt: Date }> {
  const { key, report, reportSha256, owner } = input;
  const alreadyKept = async () => {
    const kept = await findConnectivityPhase(tx, key);
    if (kept === null) return null;
    if (!kept.reportSha256.equals(reportSha256)) {
      throw new ConflictError("Another report of this episode and phase is already kept");
    }
    return { created: false, receiptId: kept.receiptId, receivedAt: kept.receivedAt };
  };

  const repeated = await alreadyKept();
  if (repeated !== null) return repeated;
  await input.admit?.();
  const reportJson = JSON.stringify(report);
  if (await measureConnectivityReport(tx, reportJson) > CONNECTIVITY_REPORT_STORED_MAX_BYTES) {
    throw new AppError("The report is too large to keep", 413, "payload_too_large");
  }

  const startedAt = new Date(report.run.startedAt);
  const endedAt = report.run.endedAt === null ? null : new Date(report.run.endedAt);
  const kept = await insertConnectivityReport(tx, {
    ...key,
    ...owner,
    platform: report.app.platform,
    clientVersion: report.app.version,
    schemaVersion: report.schemaVersion,
    suite: report.suite,
    ...connectivityHeadline(report),
    startedAt,
    endedAt,
    durationSec: endedAt === null
      ? null
      : Math.min(DURATION_MAX_SEC, Math.round((endedAt.getTime() - startedAt.getTime()) / 1000)),
    clockStatus: report.clock.status,
    ingressHost: input.host === "" ? null : input.host.slice(0, 253),
    clientIp: input.clientIp,
    reportSha256,
    reportJson,
  });
  if (kept !== null) return { created: true, ...kept };
  // Another request of the same person kept this phase between the look and the write.
  const raced = await alreadyKept();
  if (raced !== null) return raced;
  throw new ConflictError("Another report of this episode and phase is already kept");
}

export interface SubmitDiagReportInput {
  codeHash: Buffer;
  report: ConnectivityReportV1;
  /** Of the request's bytes, before they were parsed. */
  reportSha256: Buffer;
  clientAddress: string;
  host: string;
}

/**
 * Keeps one phase of the ticket's person and spends one of its reports. All of it in one transaction under the ticket's
 * lock, so a retry racing its own first attempt neither doubles the report nor spends the ticket twice.
 */
export async function submitDiagReport(
  app: AppContext,
  input: SubmitDiagReportInput,
): Promise<{ created: boolean; answer: DiagReportSubmitResponse }> {
  return app.db.transaction(async (transaction) => {
    const tx = transaction as unknown as Database;
    const ticket = await findUsableDiagTicket(tx, input.codeHash, { lock: true });
    if (ticket === null) throw new UnauthorizedError();

    const subjectKey = ticket.userId === null ? `g:${ticket.id}` : `u:${ticket.userId}`;
    const kept = await keepConnectivityReport(tx, {
      key: { subjectKey, source: "doctor", episodeId: input.report.run.episodeId, phase: input.report.run.phase },
      report: input.report,
      reportSha256: input.reportSha256,
      owner: { userId: ticket.userId, personId: ticket.personId, guestLabel: ticket.guestLabel, ticketId: ticket.id },
      host: input.host,
      clientIp: plainAddress(input.clientAddress),
      admit: async () => {
        if (ticket.usedCount >= ticket.maxReports) {
          throw new AppError("This ticket has no reports left", 429, "diag_ticket_spent");
        }
        if (await countDiagTicketReportsLastDay(tx, { subjectKey, ticketId: ticket.id }) >= DIAG_REPORTS_PER_DAY) {
          throw new AppError("This ticket's reports of the last 24 hours are spent", 429, "diag_ticket_daily_limit");
        }
      },
    });
    if (kept.created) await spendDiagTicketReport(tx, ticket.id);
    return {
      created: kept.created,
      answer: {
        receiptId: kept.receiptId,
        duplicate: !kept.created,
        receivedAt: kept.receivedAt.toISOString(),
        reportSha256: input.reportSha256.toString("hex"),
        vpnAgencyEgress: agencyVpnNodeOf(app.config, input.clientAddress),
        reportsLeft: ticket.maxReports - ticket.usedCount - (kept.created ? 1 : 0),
      },
    };
  });
}

// --- The chat extension's door ---

/** The one name the extension talks to; its agreement with its person says so. */
const CHATGOOSE_HOST = "gosling-agency.ru";
/** Doctor tickets one person's extension may take in 24 hours. */
export const CHATGOOSE_TICKETS_PER_DAY = 10;

/**
 * Who may use the extension's two operations: its own narrow token alone. A person's full device token is refused, and
 * so is another client's: the report carries its author's name, given by the consent the extension itself asks for.
 */
export async function requireChatgooseDoor(
  app: AppContext,
  principal: AuthPrincipal,
  headers: DiagDoorRequest["headers"],
): Promise<{ principal: HumanAuthPrincipal; host: string }> {
  requireApiKeyUser(principal);
  if (principal.clientProfile !== "chat-extension") {
    throw new ForbiddenError("Connection reports are the chat extension's own");
  }
  const host = typeof headers.host === "string" ? headers.host.toLowerCase() : "";
  if (app.config.isProduction && host !== CHATGOOSE_HOST) {
    throw new NotFoundError("Route not found");
  }
  if (!(await loadClientSwitches(app)).connectivityEnabled) {
    throw new ServiceUnavailableError("The extension's connection reports are switched off");
  }
  return { principal, host };
}

/** Keeps one phase of an episode the extension saw, under its person's name. */
export async function submitChatgooseReport(
  app: AppContext,
  input: { userId: number; report: ConnectivityReportV1; reportSha256: Buffer; host: string },
): Promise<{ created: boolean; answer: ClientConnectivityReportResponse }> {
  return app.db.transaction(async (transaction) => {
    const tx = transaction as unknown as Database;
    const kept = await keepConnectivityReport(tx, {
      key: {
        subjectKey: `u:${input.userId}`,
        source: "chatgoose",
        episodeId: input.report.run.episodeId,
        phase: input.report.run.phase,
      },
      report: input.report,
      reportSha256: input.reportSha256,
      owner: { userId: input.userId, personId: await findPersonIdOfLogin(tx, input.userId), guestLabel: null, ticketId: null },
      host: input.host,
      clientIp: null,
    });
    return {
      created: kept.created,
      answer: {
        receiptId: kept.receiptId,
        duplicate: !kept.created,
        receivedAt: kept.receivedAt.toISOString(),
        reportSha256: input.reportSha256.toString("hex"),
      },
    };
  });
}

/** A ticket for the extension's own person: one day, a chatter's check, no VPN node. */
export async function issueChatgooseTicket(
  app: AppContext,
  principal: HumanAuthPrincipal,
): Promise<ClientConnectivityTicketResponse> {
  if (isTestPrincipal(principal)) {
    throw new ForbiddenError("Этого в тестовой команде нет");
  }
  return app.db.transaction(async (transaction) => {
    const tx = transaction as unknown as Database;
    if (await countOwnDiagTicketsLastDay(tx, principal.user.id) >= CHATGOOSE_TICKETS_PER_DAY) {
      throw new AppError("The tickets of the last 24 hours are spent", 429, "diag_ticket_daily_limit");
    }
    const issued = await issueDiagTicket({ db: tx, config: app.config }, {
      login: principal.user.username,
      preset: "chatter",
      days: 1,
      origin: "chatgoose",
      createdByUserId: principal.user.id,
    });
    return { link: issued.link, expiresAt: issued.expiresAt.toISOString() };
  });
}
