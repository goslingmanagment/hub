import { createHash } from "node:crypto";

import { routeSchemas } from "@agency_hub_core/contracts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";

import { requireLiveOwner } from "../../services/auth.ts";
import {
  issueConsoleDiagTicket,
  readConnectivityReport,
  readConnectivityReports,
  readDiagTickets,
  revokeConsoleDiagTicket,
} from "../../services/client-connectivity-console.ts";
import {
  diagSession,
  issueChatgooseTicket,
  openDiagDoor,
  requireChatgooseDoor,
  submitChatgooseReport,
  submitDiagReport,
  type DiagDoor,
} from "../../services/client-connectivity.ts";
import { issueVpnProbe } from "../../services/connectivity-vpn-probe.ts";
import { BadRequestError } from "../../services/errors.ts";
import type { ApiModuleContext, ApiServer } from "../context.ts";

declare module "fastify" {
  interface FastifyRequest {
    /** `/api/v1/diag/*`: the ticket that opened the door (services/client-connectivity.ts). */
    diagDoor: DiagDoor | null;
    /** A connection report: SHA-256 of the body's bytes as they came, before JSON. */
    diagBodySha256: Buffer | null;
  }
}

const SMALL_BODY_LIMIT_BYTES = 1024;
const DIAG_REPORT_BODY_LIMIT_BYTES = 256 * 1024;
const CHATGOOSE_REPORT_BODY_LIMIT_BYTES = 32 * 1024;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** Per address: the program retries at 5, 15, 30 s and slower. */
const DIAG_RATE_LIMIT = { max: 30, timeWindow: MINUTE_MS };
/** Per address; a ticket's own dozen a day is counted in the database (connectivity-vpn-probe.ts). */
const DIAG_VPN_PROBE_RATE_LIMIT = { max: 6, timeWindow: MINUTE_MS };

/** The bucket of a signed-in person's operation: their login, known since the route's policy; else the address. */
function personBucket(operation: string) {
  return (request: FastifyRequest): string => {
    const auth = request.auth;
    return auth != null && auth.kind === undefined ? `${operation}:user:${auth.user.id}` : `${operation}:ip:${request.ip}`;
  };
}
const CHATGOOSE_REPORT_RATE_LIMIT = { max: 30, timeWindow: HOUR_MS, keyGenerator: personBucket("connectivity-report") };
/** A burst; the ten tickets a day are counted in the database, where a restart does not forget them. */
const CHATGOOSE_TICKET_RATE_LIMIT = { max: 10, timeWindow: MINUTE_MS, keyGenerator: personBucket("connectivity-ticket") };
const OWNER_READ_RATE_LIMIT = { max: 120, timeWindow: MINUTE_MS, keyGenerator: personBucket("connectivity-read") };
const OWNER_WRITE_RATE_LIMIT = { max: 30, timeWindow: MINUTE_MS, keyGenerator: personBucket("connectivity-write") };

/** No answer of a scope is ever cached: a ticket, a key, a person's computer. */
function neverCached(instance: FastifyInstance) {
  instance.addHook("onRequest", async (_request, reply) => {
    reply.header("cache-control", "no-store");
  });
}

/** A scope whose JSON is hashed as it came, so a receipt proves what the program showed its person. */
function hashedJsonBody(instance: FastifyInstance) {
  const parseJson = instance.getDefaultJsonParser("error", "error");
  instance.removeContentTypeParser("text/plain");
  instance.addContentTypeParser("application/json", { parseAs: "buffer" }, (request, body, done) => {
    const bytes = body as Buffer;
    let json: string;
    try {
      json = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      done(new BadRequestError("Invalid request body"), undefined);
      return;
    }
    request.diagBodySha256 = createHash("sha256").update(bytes).digest();
    void parseJson(request, json, done);
  });
}

/** Connection diagnostics (0482, routes-connectivity.ts): ChatGoose Doctor's door, the extension's, the owner's console. */
export async function registerClientConnectivityRoutes(server: ApiServer, ctx: ApiModuleContext) {
  server.decorateRequest("diagDoor", null);
  server.decorateRequest("diagBodySha256", null);
  await registerDoctorDoor(server, ctx);
  await registerChatgooseDoor(server, ctx);
  await registerOwnerConsole(server, ctx);
}

/** ChatGoose Doctor: the ticket is checked before a byte of the body is read. */
async function registerDoctorDoor(server: ApiServer, { appContext }: ApiModuleContext) {
  await server.register(async (plugin) => {
    neverCached(plugin);
    hashedJsonBody(plugin);
    const instance = plugin.withTypeProvider<ZodTypeProvider>();
    instance.addHook("preParsing", async (request) => {
      request.diagDoor = await openDiagDoor(appContext, { headers: request.headers, url: request.raw.url ?? "" });
    });

    instance.post("/api/v1/diag/session", {
      schema: routeSchemas.diagSession,
      bodyLimit: SMALL_BODY_LIMIT_BYTES,
      config: { rateLimit: DIAG_RATE_LIMIT },
    }, async (request) => diagSession(appContext, request.diagDoor!, request.ip));

    instance.post("/api/v1/diag/reports", {
      schema: routeSchemas.diagReportSubmit,
      bodyLimit: DIAG_REPORT_BODY_LIMIT_BYTES,
      config: { rateLimit: DIAG_RATE_LIMIT },
    }, async (request, reply) => {
      const { created, answer } = await submitDiagReport(appContext, {
        codeHash: request.diagDoor!.codeHash,
        report: request.body,
        reportSha256: request.diagBodySha256!,
        clientAddress: request.ip,
        host: request.diagDoor!.host,
      });
      reply.code(created ? 201 : 200);
      return answer;
    });

    // The answer holds keys: it is never logged, here or below.
    instance.post("/api/v1/diag/vpn-probe", {
      schema: routeSchemas.diagVpnProbe,
      bodyLimit: SMALL_BODY_LIMIT_BYTES,
      config: { rateLimit: DIAG_VPN_PROBE_RATE_LIMIT },
    }, async (request) => issueVpnProbe(appContext, request.diagDoor!, request.body));
  });
}

/** The chat extension's own token alone: the profile is asked for by name in each handler. */
async function registerChatgooseDoor(server: ApiServer, { appContext, auth }: ApiModuleContext) {
  await server.register(async (plugin) => {
    neverCached(plugin);
    hashedJsonBody(plugin);
    const instance = plugin.withTypeProvider<ZodTypeProvider>();

    instance.post("/api/v1/client/connectivity-reports", {
      schema: routeSchemas.clientConnectivityReport,
      bodyLimit: CHATGOOSE_REPORT_BODY_LIMIT_BYTES,
      config: { rateLimit: CHATGOOSE_REPORT_RATE_LIMIT },
    }, async (request, reply) => {
      const { principal, host } = await requireChatgooseDoor(appContext, await auth.requirePrincipal(request), request.headers);
      const { created, answer } = await submitChatgooseReport(appContext, {
        userId: principal.user.id,
        report: request.body,
        reportSha256: request.diagBodySha256!,
        host,
      });
      reply.code(created ? 201 : 200);
      return answer;
    });

    instance.post("/api/v1/client/connectivity-ticket", {
      schema: routeSchemas.clientConnectivityTicket,
      bodyLimit: SMALL_BODY_LIMIT_BYTES,
      config: { rateLimit: CHATGOOSE_TICKET_RATE_LIMIT },
    }, async (request, reply) => {
      const { principal } = await requireChatgooseDoor(appContext, await auth.requirePrincipal(request), request.headers);
      reply.code(201);
      return issueChatgooseTicket(appContext, principal);
    });
  });
}

/** «Связь и обрывы»: the live owner's own session. */
async function registerOwnerConsole(server: ApiServer, { appContext, auth }: ApiModuleContext) {
  const liveOwner = async (request: FastifyRequest) => {
    const principal = await auth.requirePrincipal(request);
    requireLiveOwner(principal);
    return principal;
  };

  await server.register(async (plugin) => {
    neverCached(plugin);
    const instance = plugin.withTypeProvider<ZodTypeProvider>();

    instance.get("/api/v1/admin/connectivity-reports", {
      schema: routeSchemas.adminConnectivityReports,
      config: { rateLimit: OWNER_READ_RATE_LIMIT },
    }, async (request) => {
      await liveOwner(request);
      return readConnectivityReports(appContext, request.query);
    });

    instance.get("/api/v1/admin/connectivity-reports/:receiptId", {
      schema: routeSchemas.adminConnectivityReport,
      config: { rateLimit: OWNER_READ_RATE_LIMIT },
    }, async (request) => {
      await liveOwner(request);
      return readConnectivityReport(appContext, request.params.receiptId);
    });

    instance.get("/api/v1/admin/diag-tickets", {
      schema: routeSchemas.adminDiagTickets,
      config: { rateLimit: OWNER_READ_RATE_LIMIT },
    }, async (request) => {
      await liveOwner(request);
      return readDiagTickets(appContext, { all: request.query.all === true });
    });

    instance.post("/api/v1/admin/diag-tickets", {
      schema: routeSchemas.adminDiagTicketIssue,
      bodyLimit: SMALL_BODY_LIMIT_BYTES,
      config: { rateLimit: OWNER_WRITE_RATE_LIMIT },
    }, async (request, reply) => {
      const principal = await liveOwner(request);
      reply.code(201);
      return issueConsoleDiagTicket(appContext, principal, request.body);
    });

    instance.post("/api/v1/admin/diag-tickets/:id/revoke", {
      schema: routeSchemas.adminDiagTicketRevoke,
      config: { rateLimit: OWNER_WRITE_RATE_LIMIT },
    }, async (request) => {
      await revokeConsoleDiagTicket(appContext, await liveOwner(request), request.params.id);
      return { revoked: true as const };
    });
  });
}
