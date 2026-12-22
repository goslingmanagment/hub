import { createHash } from "node:crypto";

import { routeSchemas } from "@agency_hub_core/contracts";
import type { ZodTypeProvider } from "fastify-type-provider-zod";

import { diagSession, openDiagDoor, submitDiagReport, type DiagDoor } from "../../services/client-connectivity.ts";
import { BadRequestError } from "../../services/errors.ts";
import type { ApiModuleContext, ApiServer } from "../context.ts";

declare module "fastify" {
  interface FastifyRequest {
    /** `/api/v1/diag/*`: the ticket that opened the door (services/client-connectivity.ts). */
    diagDoor: DiagDoor | null;
    /** `/api/v1/diag/*`: SHA-256 of the body's bytes as they came, before JSON. */
    diagBodySha256: Buffer | null;
  }
}

const DIAG_SESSION_BODY_LIMIT_BYTES = 1024;
const DIAG_REPORT_BODY_LIMIT_BYTES = 256 * 1024;
/** Per address: the program retries at 5, 15, 30 s and slower. */
const DIAG_RATE_LIMIT = { max: 30, timeWindow: 60_000 };

/**
 * ChatGoose Doctor's door (0482, routes-connectivity.ts). Its own scope: a body is hashed as it came, so the receipt
 * proves what the program showed; the ticket is checked before a byte of the body is read; no answer is ever cached.
 */
export async function registerClientConnectivityRoutes(server: ApiServer, ctx: ApiModuleContext) {
  const { appContext } = ctx;

  await server.register(async (plugin) => {
    const instance = plugin.withTypeProvider<ZodTypeProvider>();
    instance.decorateRequest("diagDoor", null);
    instance.decorateRequest("diagBodySha256", null);

    instance.addHook("onRequest", async (_request, reply) => {
      reply.header("cache-control", "no-store");
    });
    instance.addHook("preParsing", async (request) => {
      request.diagDoor = await openDiagDoor(appContext, { headers: request.headers, url: request.raw.url ?? "" });
    });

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

    instance.post("/api/v1/diag/session", {
      schema: routeSchemas.diagSession,
      bodyLimit: DIAG_SESSION_BODY_LIMIT_BYTES,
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
  });
}
