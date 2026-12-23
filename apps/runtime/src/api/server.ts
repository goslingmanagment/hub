import { registerOfapiVendorRoutes } from "../modules/ofapi-vendor/index.ts";
import { registerModelApplicationRoutes } from "../modules/model-applications/index.ts";
import { boardFrameDevOrigins, boardFrameHeaders, isBoardFramePath, isBoardFrameRequest, pageHeaders } from "./page-headers.ts";
import { existsSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import {
  routeSchemas,
  routeSecurityFromAuth,
  type RouteAuthPolicy,
} from "../../../../packages/contracts/src/routes.ts";
import { createLogger, serializeRequestForLog } from "@agency_hub_core/shared";
import Fastify, { type FastifyRequest } from "fastify";
import { PgBoss } from "pg-boss";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import {
  createJsonSchemaTransform,
  jsonSchemaTransformObject,
  serializerCompiler,
  validatorCompiler,
  hasZodFastifySchemaValidationErrors,
  isResponseSerializationError,
} from "fastify-type-provider-zod";

import type { AppContext } from "../bootstrap.ts";
import {
  authenticateSessionToken,
  canAccessPage,
  isAgentPrincipal,
  requireLiveOwner,
  SESSION_COOKIE_NAME,
  type AuthFailure,
  type AuthPrincipal,
} from "../services/auth.ts";
import {
  AppError,
  BadRequestError,
  ClientFeatureDisabledError,
  ConflictError,
  ForbiddenError,
  GenerationNotEligibleError,
  NotFoundError,
  QuotaDeniedError,
  ServiceUnavailableError,
  TooManyRequestsError,
  UnauthorizedError,
} from "../services/errors.ts";
import { hideObjectsOfOtherRealm, ofOtherRealm, requestObjects, restoreHidden } from "../services/sandbox/objects.ts";
import { sandboxOwnerRefusal } from "../services/sandbox/owner-operations.ts";
import { teamLeadRefusal } from "../services/team-lead-reads.ts";
import { contentManagerRefusal } from "../services/content-manager-operations.ts";
import {
  buildRoutePolicyIndex,
  computeAuthPolicyVerdict,
  type RoutePolicyEntry,
  type RoutePolicyTableRow,
} from "./auth-policy.ts";
import { FanslySyncWorkQueuedError } from "../services/sync-engine-account.ts";
import { isInternalRequest } from "./internal-request.ts";
import { sendWorkboardDocument, sendWorkboardFrame } from "./workboard-document.ts";
import { ownWriteDrops } from "./own-writes.ts";
import { isReadOnlyRequest, newRequestTiming, serverTimingHeader, withRequestTiming } from "../services/server-timing.ts";
import { createWorkboardLive, workboardBuildOf, type WorkboardLive } from "../services/workboard-live.ts";
import { formatRequestValidationMessage, requestBodyErrorStatus } from "./error-boundary.ts";
import { createRequestAuth, unauthorizedFor } from "./request-auth.ts";
import { crossOriginRefusal } from "./origin-check.ts";
import { narrowWebSessionRefusal } from "../services/narrow-web-session.ts";
import { asFanReader, FAN_READ_OPERATIONS } from "../services/fan-reads.ts";
import { WORKBOARD_MOVED_HEADER, signinNamesOf, workboardOnConsoleRedirect, workboardOnFormerTeamRedirect, workboardSecondBoardRedirect } from "../services/signin-handoff.ts";
import { contentopsAddress, contentopsDownPage, contentScreenOf, createContentopsProbe, pageOf, postOf, testOwnerPage } from "../services/content-screens-moved.ts";
import type { ApiModuleContext } from "../modules/context.ts";
import { registerAgentReadRoutes } from "../modules/agent-read/index.ts";
import { registerAudienceRoutes } from "../modules/audience/index.ts";
import { registerCatalogRoutes } from "../modules/catalog/index.ts";
import { registerClientRoutes } from "../modules/client/index.ts";
import { registerAiAdminRoutes, registerAiRoutes } from "../modules/ai/index.ts";
import { registerConversationsRoutes } from "../modules/conversations/index.ts";
import { registerFinanceRoutes } from "../modules/finance/index.ts";
import { registerIdentityRoutes, requestOriginOf } from "../modules/identity/index.ts";
import { registerIngestRoutes } from "../modules/ingest/index.ts";
import { registerInsightsRoutes } from "../modules/insights/index.ts";
import { registerOpsRoutes } from "../modules/ops/index.ts";
import { registerSyncEngineRoutes } from "../modules/sync-engine/index.ts";
import { registerPageBrowserRoutes } from "../modules/page-browser/index.ts";
import { registerPublicationRoutes } from "../modules/publications/index.ts";
import { registerAgentTeamRoutes } from "../modules/agent-team/index.ts";
import { registerMediaLookRoutes } from "../modules/media-looks/index.ts";
import { registerTeamLedgerRoutes } from "../modules/team-ledger/index.ts";
import { registerPeopleRoutes } from "../modules/people/index.ts";
import { registerShiftHandinRoutes } from "../modules/shift-handins/index.ts";
import { registerSaleClaimRoutes } from "../modules/sale-claims/index.ts";
import { registerPotsRoutes } from "../modules/pots/index.ts";
import { registerTeamRoutes } from "../modules/teams/index.ts";
import { registerSaleChainRoutes } from "../modules/sale-chain/index.ts";
import { registerOwnerAgentRoutes } from "../modules/owner-agent/index.ts";
import { registerTeamQuestionRoutes } from "../modules/team-questions/index.ts";
import { registerForbiddenWordRoutes } from "../modules/forbidden-words/index.ts";
import { registerPageChangeRoutes } from "../modules/page-changes/index.ts";
import { registerLearnRoutes } from "../modules/learn/index.ts";
import { registerErasureRoutes } from "../modules/erasures/index.ts";
import { registerFanQueueRoutes } from "../modules/fan-queues/index.ts";
import { registerMatterRoutes } from "../modules/matters/index.ts";
import { registerAgentReportRoutes } from "../modules/agent-reports/index.ts";
import { registerSystemStateRoutes } from "../modules/system-state/index.ts";
import { registerPeopleMessageRoutes } from "../modules/people-messages/index.ts";
import { registerCustomOrderRoutes } from "../modules/custom-orders/index.ts";
import { registerOutreachRoutes } from "../modules/outreach/index.ts";
import { registerPublicationFileRoutes } from "../modules/publication-files/index.ts";
import { registerVoiceRoutes } from "../modules/voice/index.ts";
import { findActivePageRealmByLabel, findModelSlugOf } from "@agency_hub_core/db";
import {
  ensureSyncQueues,
  reconcileQueueRetention,
} from "../services/sync-queue.ts";
import { CHATTER_SITE_ORIGIN, clientTokenAllowlistApplies } from "@agency_hub_core/contracts";
import { clientTokenRouteRefusal } from "../services/client-token-profile.ts";
import { PREVIEW_HEADER, previewLoginId, previewPrincipal } from "../services/workboard-preview.ts";
import { recordClientVersionObservation } from "../services/client-versions.ts";
import { ensureOfapiQueues } from "../services/ofapi-events.ts";
import { ensurePaymentReversalAlertsQueue, registerPaymentReversalAlertsWaker } from "../services/payment-reversal-alerts.ts";

declare module "fastify" {
  interface FastifyContextConfig {
    hubAuthPolicy?: RoutePolicyEntry;
  }
  interface FastifyRequest {
    auth?: AuthPrincipal | null;
    authFailure?: AuthFailure | null;
    /** The route's `:pageLabel` the page check proved of the principal's realm: the wall's preHandler does not ask again. */
    pageRealmChecked?: string;
  }
  interface FastifyInstance {
    /** «What changed» for Workboard: drained before the server stops (api-runtime.ts). */
    workboardLive: WorkboardLive;
    /** Route → auth declaration rows, collected at registration. */
    routePolicyTable: RoutePolicyTableRow[];
  }
}

type DashboardDistResolverOptions = {
  cwd?: string;
  moduleUrl?: string;
  pathExists?: (path: string) => boolean;
};

function ancestorDirs(start: string) {
  const dirs: string[] = [];
  let current = resolve(start);

  while (true) {
    dirs.push(current);
    const parent = dirname(current);
    if (parent === current) {
      return dirs;
    }
    current = parent;
  }
}

/** A built web app's dist (`apps/<app>/dist` with its index.html), looked for up from the cwd and this module. */
function resolveWebAppDistPath(app: "dashboard" | "workboard", options: DashboardDistResolverOptions = {}) {
  const pathExists = options.pathExists ?? existsSync;
  const moduleDir = dirname(fileURLToPath(options.moduleUrl ?? import.meta.url));
  const roots = new Set([
    ...ancestorDirs(options.cwd ?? process.cwd()),
    ...ancestorDirs(moduleDir),
  ]);

  for (const root of roots) {
    const candidate = resolve(root, `apps/${app}/dist`);
    if (pathExists(resolve(candidate, "index.html"))) {
      return candidate;
    }
  }

  return null;
}

export function resolveDashboardDistPath(options: DashboardDistResolverOptions = {}) {
  return resolveWebAppDistPath("dashboard", options);
}

/** Workboard (apps/workboard), served under /workboard/ beside the console. */
export function resolveWorkboardDistPath(options: DashboardDistResolverOptions = {}) {
  return resolveWebAppDistPath("workboard", options);
}

/** Workboard's address on this host: its build's Vite `base` (apps/workboard/src/base.ts). */
const WORKBOARD_PREFIX = "/workboard/";

export function normalizeOpenApiDocument<T extends Record<string, unknown>>(spec: T): T {
  // Deterministic path order: swagger emits paths in ROUTE REGISTRATION order,
  // which the module extraction shuffles as handlers relocate. Sorting
  // decouples the published document (and the api-types diff gate) from where a
  // route happens to register.
  if (spec.paths && typeof spec.paths === "object") {
    (spec as Record<string, unknown>).paths = Object.fromEntries(
      Object.entries(spec.paths as Record<string, unknown>).sort(([left], [right]) =>
        left < right ? -1 : left > right ? 1 : 0,
      ),
    );
  }

  const paths = spec.paths as
    | Record<
        string,
        | { get?: { responses?: Record<string, { content?: Record<string, unknown> } | undefined> } }
        | undefined
      >
    | undefined;
  const csvResponse = paths?.["/api/v1/admin/ofapi/credits/ledger.csv"]
    ?.get?.responses?.["200"];
  const jsonContent = csvResponse?.content?.["application/json"];
  if (csvResponse && jsonContent) {
    csvResponse.content = {
      "text/csv": jsonContent,
    };
  }

  // Voice-note audio (Task 6): the handler writes raw audio/mpeg bytes, but the
  // Zod Fastify transformer only accepts a Zod schema for the 200 body, so the
  // route declares z.string() and we rewrite the media type here. OpenAPI paths
  // use `{param}` brace syntax.
  const audioResponse = paths?.["/api/v1/pages/{pageLabel}/voice-notes/{id}/audio"]
    ?.get?.responses?.["200"];
  const audioJsonContent = audioResponse?.content?.["application/json"] as
    | { schema?: Record<string, unknown> }
    | undefined;
  if (audioResponse && audioJsonContent) {
    // The Zod transformer only accepts a Zod schema for the body, so the route
    // declares z.string() → a bare `type: string`. Rewrite it to the OpenAPI
    // binary payload so external generators decode the MP3 as bytes, not text.
    audioResponse.content = {
      "audio/mpeg": {
        ...audioJsonContent,
        schema: { ...(audioJsonContent.schema ?? {}), type: "string", format: "binary" },
      },
    };
  }

  // A page browser's screenshot (Project Browser PR 15): raw image/jpeg, as
  // the voice-note audio above.
  // The same of a new page's browser, by its profile (PR 16).
  for (const screenshotPath of [
    "/api/v1/page-browser/pages/{pageLabel}/login/screenshot",
    "/api/v1/page-browser/profiles/{profileId}/login/screenshot",
  ]) {
    const screenshotResponse = paths?.[screenshotPath]?.get?.responses?.["200"];
    const screenshotJsonContent = screenshotResponse?.content?.["application/json"] as
      | { schema?: Record<string, unknown> }
      | undefined;
    if (screenshotResponse && screenshotJsonContent) {
      screenshotResponse.content = {
        "image/jpeg": {
          ...screenshotJsonContent,
          schema: { ...(screenshotJsonContent.schema ?? {}), type: "string", format: "binary" },
        },
      };
    }
  }

  return spec;
}

export async function buildApiServer(appContext: AppContext) {
  const server = Fastify({
    loggerInstance: (appContext.logger ?? createLogger(appContext.config.logLevel))
      .child({}, { serializers: { req: serializeRequestForLog } }),
    trustProxy: appContext.config.trustProxy,
    // The process's own requests to itself write no line each (internal-request.ts); a warning of theirs still shows.
    childLoggerFactory: (logger, bindings, options, raw) =>
      logger.child(bindings, isInternalRequest(raw.headers) ? { ...options, level: "warn" } : options),
  }).withTypeProvider<ZodTypeProvider>();

  server.setValidatorCompiler(validatorCompiler);
  server.setSerializerCompiler(serializerCompiler);
  server.decorateRequest("auth");
  server.decorateRequest("authFailure");
  server.decorateRequest("pageRealmChecked");

  // How long the api worked on an answer, and whether it came from its memory (services/server-timing.ts). The first
  // hook: everything after it, the handler too, runs inside the request's timing.
  const timings = new WeakMap<FastifyRequest, ReturnType<typeof newRequestTiming>>();
  server.addHook("onRequest", (request, _reply, done) => {
    if (!request.url.startsWith("/api/")) return done();
    const timing = newRequestTiming();
    timings.set(request, timing);
    withRequestTiming(timing, done);
  });

  // «What changed» for Workboard. A write of this process is not left to the next look at the database: before its
  // answer leaves, the memory drops what it may have changed, and whoever waits for a change is looked at at once.
  const workboardDist = resolveWorkboardDistPath();
  const live = createWorkboardLive(appContext, workboardBuildOf(workboardDist));
  server.decorate("workboardLive", live);
  server.addHook("preClose", async () => live.drain());
  if (appContext.memo !== undefined) appContext.memo.onSummary = (summary) => server.log.info(summary, "the api's memory of reads");
  server.addHook("onSend", async (request, reply, payload) => {
    const drops = ownWriteDrops({
      method: request.method, statusCode: reply.statusCode, url: request.url, routeUrl: request.routeOptions.url, readOnly: isReadOnlyRequest(),
    });
    if (drops !== "none") {
      if (drops === "all") appContext.memo?.bumpAll();
      else appContext.memo?.bump(drops);
      live.nudge();
    }
    const timing = timings.get(request);
    if (timing !== undefined) reply.header("server-timing", serverTimingHeader(timing));
    return payload;
  });

  // Fleet-verify: the desktop stamps x-client-version on every call;
  // one "Desktop client version observed" log line per (version, address)
  // gives the exit check its data source.
  // Never framed by another site; HTTPS only in production (api/page-headers.ts). First, so a
  // route may make them stricter.
  const headersOfPages = pageHeaders(appContext.config.isProduction);
  // Workboard's frame screens (packages R, R5): framed by the extension's two sites only, on the team's and the API's names.
  const headersOfBoardFrame = boardFrameHeaders(appContext.config.isProduction, boardFrameDevOrigins(process.env.HUB_BOARD_FRAME_DEV_ORIGINS));
  // The released extension frames them from the chatters' site, Workboard's name until 2026-11-17 (signin-handoff.ts).
  const teamOrigin = CHATTER_SITE_ORIGIN;
  server.addHook("onRequest", async (request, reply) => {
    const frame = isBoardFrameRequest({ url: request.url, hostname: request.hostname, isProduction: appContext.config.isProduction, teamOrigin });
    reply.headers(frame ? headersOfBoardFrame : headersOfPages);
  });

  server.addHook("onRequest", async (request) => {
    recordClientVersionObservation({
      version: request.headers["x-client-version"],
      remoteAddress: request.ip,
      logger: request.log,
    });
  });

  await server.register(cookie);
  await server.register(rateLimit, {
    global: false,
    // The plugin THROWS whatever this returns (@fastify/rate-limit index.js:
    // `throw params.errorResponseBuilder(req, respCtx)`), so the value has to
    // survive the error boundary. It used to be a plain `{error, message,
    // statusCode}` literal, which only reached the client because the boundary
    // had a duck-typed passthrough; #184 removed that passthrough on purpose
    // and this became a 500 — brute-force replies said "internal error"
    // instead of "rate limited", so clients retried on the wrong semantics.
    // An AppError is the boundary's own contract: same wire shape as before,
    // no duck-typing reintroduced.
    // Neutral wording: the limiter now guards link
    // inspection and redemption as well as the two sign-in routes.
    errorResponseBuilder: () => new TooManyRequestsError("Too many attempts"),
  });
  await server.register(swagger, {
    openapi: {
      openapi: "3.1.0",
      info: {
        title: "Agency Hub Core API",
        version: "2.0.0",
        description: "Phase 2 authenticated API",
      },
      servers: [],
      components: {
        securitySchemes: {
          cookieAuth: {
            type: "apiKey",
            in: "cookie",
            name: SESSION_COOKIE_NAME,
          },
          bearerAuth: {
            type: "http",
            scheme: "bearer",
          },
          monitoringTokenAuth: {
            type: "apiKey",
            in: "header",
            name: "x-monitoring-token",
          },
          // The Agent Read Plane key. A SEPARATE scheme from bearerAuth even
          // though both travel in `Authorization: Bearer`: merging them would
          // publish a contract claiming a chatter api key can call the agent
          // plane, which is exactly what the middleware refuses.
          agentKeyAuth: {
            type: "http",
            scheme: "bearer",
            description: "Agent Read Plane key (prefix agency_hub_agent_)",
          },
          // The owner's agent door's act:owner key: the same prefix and header, its own scheme — it reaches its own
          // route and nothing else, and no other key reaches that route.
          ownerAgentKeyAuth: {
            type: "http",
            scheme: "bearer",
            description: "The owner's agent door key (act:owner, prefix agency_hub_agent_); x-hub-owner-reason on every call",
          },
        },
      },
    },
    transform: (() => {
      const baseTransform = createJsonSchemaTransform({
        skipList: ["/documentation", "/documentation/static/*"],
      });
      // The declarative `auth` block is not itself wire
      // contract: strip it, and DERIVE the operation's `security` from it so the
      // published document cannot disagree with what the middleware enforces.
      return (input: Parameters<typeof baseTransform>[0]) => {
        if (input.schema && "auth" in input.schema) {
          const { auth, ...schema } =
            input.schema as unknown as { auth: RouteAuthPolicy } & Record<string, unknown>;
          const security = routeSecurityFromAuth(auth);
          return baseTransform({
            ...input,
            schema: (security ? { ...schema, security } : schema) as unknown as typeof input.schema,
          });
        }
        return baseTransform(input);
      };
    })(),
    transformObject: jsonSchemaTransformObject,
  });
  // Request-level principal helpers, shared with the extracted modules
  // same bodies, factored into one factory.
  const requestAuth = createRequestAuth(appContext);
  const {
    resolvePrincipal,
    requirePrincipal,
    hasValidSyncHealthMonitoringToken,
  } = requestAuth;

  async function requireOpenApiDocsOwner(request: {
    auth?: AuthPrincipal | null;
    headers: Record<string, string | string[] | undefined>;
    cookies: Record<string, string | undefined>;
  }) {
    const principal = await requirePrincipal(request);
    requireLiveOwner(principal);
  }

  // Swagger UI's uiHooks do not cover the routes it registers through @fastify/static.
  await server.register(async function openApiDocsPlugin(docs) {
    docs.addHook("onRequest", requireOpenApiDocsOwner);
    await docs.register(swaggerUi, { routePrefix: "/documentation" });
  });

  // --- Declarative route authorization ---
  // One middleware, one verdict per request, computed from the route schema's
  // `auth` declaration before any handler runs. A denying verdict refuses the
  // request here, so the handler never sees it. An API route without a binding
  // or a declaration is refused too (fail closed). Handlers do not repeat the
  // kind/role guard their declaration already enforces; they still check page
  // access for page ids that come from the query or body, which this hook
  // cannot see.
  const routePolicyIndex = buildRoutePolicyIndex();
  // The pages a change signed in by a cookie is taken from: Hub's own web names (origin-check.ts).
  const signinNames = signinNamesOf(appContext.config);

  // Workboard has one address, the team's name: a Workboard page asked for on the console's name, or on the team's
  // former name once nginx there says Workboard moved, leaves for the same path there through the one-time hand-off
  // (signin-handoff.ts), before any file or app shell is served. An address of the retired second board is this board's.
  server.addHook("onRequest", async (request, reply) => {
    const asked = { here: requestOriginOf(request), method: request.method, url: request.url };
    const to = workboardSecondBoardRedirect(asked)
      ?? workboardOnConsoleRedirect(asked, signinNames)
      ?? workboardOnFormerTeamRedirect({ ...asked, moved: request.headers[WORKBOARD_MOVED_HEADER] === "1" }, signinNames);
    if (to === null) return;
    reply.header("cache-control", "no-store");
    return reply.redirect(to, 302);
  });

  // «Публикации» and «Статистика → Контент» are ContentOps' own screens (products package C2): every address of them,
  // old or Hub's own hop, leaves for ContentOps here — signed in through Hub, on the model Hub knows — or says in words
  // why not (the test team's owner; ContentOps not answering). services/content-screens-moved.ts.
  const contentopsProbe = appContext.contentopsProbe ?? createContentopsProbe();
  server.addHook("onRequest", async (request, reply) => {
    if (request.method !== "GET" && request.method !== "HEAD") return;
    const moved = contentScreenOf(request.url);
    if (moved === null) return;
    reply.header("cache-control", "no-store");
    const token = request.cookies[SESSION_COOKIE_NAME];
    const principal = token ? await authenticateSessionToken(appContext, token).catch(() => null) : null;
    const owner = principal?.user.role === "owner";
    const test = principal?.sandbox?.test === true;
    if (owner && test) return reply.type("text/html; charset=utf-8").send(testOwnerPage());
    if (!(await contentopsProbe.reachable())) {
      return reply.code(503).type("text/html; charset=utf-8").send(contentopsDownPage(request.url));
    }
    // The model: a page's by its label (the address names it), a post's for a signed-in person; none, and ContentOps
    // opens the person's last model.
    const model = await findModelSlugOf(appContext.db, {
      publicationId: principal ? postOf(moved.search) : null,
      pageLabel: pageOf(moved.search),
    }).catch(() => null);
    return reply.redirect(contentopsAddress(moved, model), 302);
  });

  // Route → declaration table, collected at registration time. Feeds the
  // generated authorization-policy document (and the SDK generator needs the
  // same method/path introspection).
  const routePolicyTable: RoutePolicyTableRow[] = [];
  server.decorate("routePolicyTable", routePolicyTable);
  const isApiRoute = (url: string | undefined) => url === "/api" || url?.startsWith("/api/") === true;
  server.addHook("onRoute", (route) => {
    const entry = routePolicyIndex.get(route.schema);
    if (!entry) {
      if (isApiRoute(route.url)) {
        throw new Error(`API route ${route.url} must use a registered contract schema`);
      }
      return;
    }
    if (!entry.auth) {
      throw new Error(`API route ${route.url} has no authorization declaration`);
    }
    if (entry.auth.scope === "page" && !route.url.split("/").includes(":pageLabel")) {
      throw new Error(`Page-scoped API route ${route.url} must declare :pageLabel`);
    }
    // Resolve schema identity once, while registering. Keep plugin settings
    // (rate limits, etc.) and bind the same policy to Fastify's HEAD twin.
    route.config = { ...route.config, hubAuthPolicy: entry };
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    for (const method of methods) {
      if (method === "HEAD") {
        continue; // fastify's auto-added HEAD twin of every GET
      }
      routePolicyTable.push({ method, url: route.url, routeKey: entry.key, auth: entry.auth });
    }
  });

  server.addHook("onRequest", async (request, reply) => {
    const entry = request.routeOptions.config.hubAuthPolicy;
    if (!entry) {
      if (isApiRoute(request.routeOptions.url)) {
        request.log.error({ path: request.routeOptions.url }, "auth-policy: API route has no authorization binding");
        throw new ForbiddenError("Route has no authorization binding");
      }
      return; // documentation/static routes and unmatched requests retain their own handling
    }
    if (!entry.auth) {
      // The contracts CI gate makes this unreachable; fail closed if it drifts.
      request.log.error({ routeKey: entry.key }, "auth-policy: route has no auth declaration");
      throw new ForbiddenError("Route has no authorization declaration");
    }
    // A change signed in by a cookie comes from a page of Hub's own names, or not
    // at all: SameSite does not separate the agency's subdomains. Before the
    // principal is resolved, so a refused request touches nothing.
    const crossOrigin = crossOriginRefusal({
      method: request.method,
      routeKey: entry.key,
      authKind: entry.auth.kind,
      headers: request.headers,
      hasSessionCookie: typeof request.cookies[SESSION_COOKIE_NAME] === "string",
      allowedOrigins: signinNames.hubOrigins,
      allowLoopback: signinNames.allowLoopback,
    });
    if (crossOrigin) {
      throw crossOrigin;
    }
    // Resolve the real cookie first. Both the policy below (including page grants) and the handler then use the same
    // request-local reader. The echo lets the browser fail closed if a proxy strips the header.
    const preview = request.headers[PREVIEW_HEADER];
    if (preview !== undefined) {
      const userId = previewLoginId(request.method, entry.key, preview, request.headers.authorization);
      const owner = await resolvePrincipal(request);
      if (!owner) throw unauthorizedFor(request);
      const reader = await previewPrincipal(appContext, owner, userId);
      request.auth = reader;
      reply.header(PREVIEW_HEADER, String(userId));
      reply.header("cache-control", "private, no-store");
      if (entry.key === "me") request.log.info({ ownerId: reader.previewOwnerId, userId }, "Workboard read-only preview");
    }
    const params = request.params as Record<string, unknown> | null;
    const pageLabelParam = typeof params?.pageLabel === "string" ? params.pageLabel : undefined;
    const verdict = await computeAuthPolicyVerdict({
      auth: entry.auth,
      resolvePrincipal: () => resolvePrincipal(request),
      hasMonitoringToken: () => hasValidSyncHealthMonitoringToken(request),
      resolvePageAccess: async (pageLabel) => {
        // The page and its realm in one statement.
        const page = await findActivePageRealmByLabel(appContext.db, pageLabel);
        if (!page) {
          return "not-found";
        }
        const resolved = await resolvePrincipal(request);
        // A page of the other realm is missing, not refused (sandbox/objects.ts): no «there, but not yours».
        if (ofOtherRealm(resolved, page.test)) {
          return "not-found";
        }
        request.pageRealmChecked = pageLabel;
        // A fans read answers by the viewer's teams (services/fan-reads.ts), every other read by the page's grant.
        const principal = resolved && FAN_READ_OPERATIONS.has(entry.key) ? await asFanReader(appContext, resolved) : resolved;
        return principal && canAccessPage(principal, page.id) ? "ok" : "denied";
      },
      pageLabelParam,
    });

    // chat-extension H-3: a narrow client token reaches only its profile's
    // routes (client-token-profile.ts).
    if (clientTokenAllowlistApplies(entry.auth)) {
      const principal = await resolvePrincipal(request);
      const refusal = clientTokenRouteRefusal(entry.key, principal)
        // The narrow web session (opened from the extension): the team's place
        // alone, an owner's device included (web-session-scopes.ts).
        ?? narrowWebSessionRefusal(entry.key, principal);
      if (refusal) {
        throw refusal;
      }
    }

    // The must_change_password route allowlist is gone
    // with the flag. Nothing reads the column any more; `mustChangePassword` on
    // the wire is a deprecated constant `false`.

    // The owner of the test team is denied by default: one table says what it may call (sandbox/owner-operations.ts).
    // Before the page's own answer, so an operation off the table is the same 403 for every page.
    if (verdict.allow || verdict.statusCode !== 401) {
      const sandboxRefusal = sandboxOwnerRefusal(entry.key, request.auth);
      if (sandboxRefusal) {
        throw sandboxRefusal;
      }
      // Hub is the owner's: a team lead keeps Workboard's reads and none of the console's alone (team-lead-reads.ts).
      const leadRefusal = teamLeadRefusal(entry.key, request.auth);
      if (leadRefusal) {
        throw leadRefusal;
      }
      // A content manager's login opens ContentOps alone: one table of what it may call (content-manager-operations.ts).
      const contentManager = contentManagerRefusal(entry.key, request.auth);
      if (contentManager) {
        throw contentManager;
      }
    }

    if (!verdict.allow) {
      switch (verdict.statusCode) {
        case 401:
          // The device-token lane's structured reason
          // travels on the middleware's 401 exactly as on the handler's.
          throw unauthorizedFor(request);
        case 404:
          // The message names the label for a HUMAN (the dashboard's own error
          // states read it) and is STATIC for an agent: on the read plane a page
          // outside the grant and a page that does not exist must be byte-for-byte
          // the same answer, and this refusal happens BEFORE the handler, so it
          // has to match the handler's own static 404 exactly.
          throw request.auth && isAgentPrincipal(request.auth)
            ? new NotFoundError()
            : new NotFoundError(`Page "${pageLabelParam}" was not found`);
        default:
          throw new ForbiddenError(`Authorization policy denied this request (${verdict.reason})`);
      }
    }
  });

  // The wall by object (sandbox/objects.ts): what the request names — params, query and body, parsed and validated by
  // now — is of the principal's realm; an object of the other realm is replaced by one that does not exist, so the
  // operation answers as for a missing object. Every route, every principal.
  server.addHook("preHandler", async (request) => {
    const entry = request.routeOptions.config.hubAuthPolicy;
    if (!entry) return;
    // Nobody to compare a realm with: no session, no bearer (a webhook, a public form) — nothing is looked at.
    if (request.auth === null || (request.auth === undefined && request.headers.authorization === undefined && request.cookies[SESSION_COOKIE_NAME] === undefined)) {
      return;
    }
    const parts = [request.params, request.query, request.body] as Array<Record<string, unknown> | null>;
    // The route's page the page check above proved of the principal's realm is not asked again (the validated params,
    // compared by value); a page label anywhere else in the request still is.
    const params = request.params as Record<string, unknown> | null;
    const checked = request.pageRealmChecked !== undefined && params !== null && params.pageLabel === request.pageRealmChecked
      ? { holder: params, field: "pageLabel" }
      : undefined;
    if (requestObjects(entry.key, parts, checked).length === 0) return;
    await hideObjectsOfOtherRealm(appContext, await resolvePrincipal(request), entry.key, parts, checked);
  });
  // …and the values it hid are put back wherever the answer repeats them («No person «x»»), as for a missing object.
  server.addHook("onSend", async (request, _reply, payload) => {
    if (typeof payload !== "string" || request.auth === null || request.auth === undefined) return payload;
    return restoreHidden([request.params, request.query, request.body], payload);
  });
  // A read of someone signed in is theirs and of now: no cache on the way or in the browser keeps it (the browser's
  // cache also makes identical reads of several tabs wait for one another). A route that says its own caching
  // (`cache-control`, an `etag` for a 304) keeps it.
  server.addHook("onSend", async (request, reply, payload) => {
    if ((request.method === "GET" || request.method === "HEAD") && request.auth !== null && request.auth !== undefined
      && !reply.hasHeader("cache-control") && !reply.hasHeader("etag")) {
      reply.header("cache-control", "private, no-store");
    }
    return payload;
  });

  // pg-boss for enqueuing sync trigger jobs (skip when no DB, e.g. contract
  // generation). Created before any route registers so the module context below
  // can carry it.
  let boss: PgBoss | null = null;
  const createdQueues = new Set<string>();
  if (appContext.config.databaseUrl) {
    boss = new PgBoss({
      connectionString: appContext.config.databaseUrl,
      // It sends jobs now and then: two connections, not pg's ten, which `poolLifetime` below would keep open idle.
      max: 2,
      // The api enqueues only; cron belongs to the scheduler role.
      schedule: false,
      // S7: job deletion only happens on a maintenance pass, so the effective
      // cadence is deleteAfterSeconds PLUS up to one interval. pg-boss defaults
      // this to 24h, which would double the 24h heartbeat retention pinned in
      // services/queue-retention.ts. Must match the worker and scheduler roles.
      maintenanceIntervalSeconds: 3600,
      // The role's pool lifetime (bootstrap.ts) for pg-boss's own pool, which
      // polls every few seconds; absent for tests and codegen.
      ...(appContext.poolLifetime ?? {}),
    });
    // Without a listener an EventEmitter 'error' throws and takes the API
    // down on a transient Postgres blip (audit B8). Log only: this instance
    // merely enqueues jobs, and /health covers API liveness.
    boss.on("error", (error) => {
      appContext.logger.error({ err: error }, "pg-boss api error");
    });
    await boss.start();
    await ensureSyncQueues(boss, createdQueues);
    await ensureOfapiQueues(boss, createdQueues);
    // Writers here (the ChatSpace feed) wake the worker's reversal alerts at once.
    await ensurePaymentReversalAlertsQueue(boss, createdQueues);
    registerPaymentReversalAlertsWaker(boss);
    // S7: LAST, after every queue this role creates exists — updateQueue on a
    // queue that has not been created yet matches zero rows.
    await reconcileQueueRetention(boss);
    server.addHook("onClose", async () => {
      registerPaymentReversalAlertsWaker(null);
      await boss!.stop();
    });
  }

  // What every extracted bounded-context module receives.
  const moduleContext: ApiModuleContext = {
    appContext,
    auth: requestAuth,
    boss,
    live,
  };

  server.setErrorHandler((error, request, reply) => {
    if (hasZodFastifySchemaValidationErrors(error)) {
      reply.code(400).send({
        error: "Bad Request",
        message: formatRequestValidationMessage(error, [
          request.body,
          request.query,
          request.params,
        ]),
        statusCode: 400,
      });
      return;
    }

    if (isResponseSerializationError(error)) {
      request.log.error(error);
      reply.code(500).send({
        error: "Internal Server Error",
        message: "Response validation failed",
        statusCode: 500,
      });
      return;
    }

    if (error instanceof QuotaDeniedError && error.reason !== null) {
      // The personal daily AI limit: the machine reason and when it starts over.
      if (error.retryAfterMs !== null) {
        reply.header("retry-after", String(Math.ceil(error.retryAfterMs / 1000)));
      }
      reply.code(error.statusCode).send({
        error: error.code,
        message: error.message,
        statusCode: error.statusCode,
        reason: error.reason,
        ...(error.retryAfterMs !== null ? { retryAfterMs: error.retryAfterMs } : {}),
      });
      return;
    }

    if (error instanceof FanslySyncWorkQueuedError) {
      // Documented structured extension (docs/error-handling.md §3): the
      // status link of the Fansly Sync Engine work the request waits in.
      reply.code(error.statusCode).send({
        error: error.code,
        message: error.message,
        statusCode: error.statusCode,
        statusUrl: error.statusUrl,
      });
      return;
    }

    if (
      (error instanceof UnauthorizedError
        || error instanceof ConflictError
        || error instanceof BadRequestError
        || error instanceof NotFoundError
        || error instanceof ServiceUnavailableError
        || error instanceof ClientFeatureDisabledError
        || error instanceof GenerationNotEligibleError)
      && error.reason !== null
    ) {
      // Documented structured extension (docs/error-handling.md §3): the
      // machine `reason` beside the code — token_revoked | token_expired on a
      // 401 for a presented device token, used | expired | revoked on the
      // account-link 409, too_short | too_long | common on the redeem 400, why
      // a chat-extension feature is unavailable on client_feature_disabled,
      // why a generation never becomes a dossier on generation_not_eligible,
      // an id of no outreach of the page on the outreach routes' 404.
      // A reason-less error keeps the plain envelope.
      reply.code(error.statusCode).send({
        error: error.code,
        message: error.message,
        statusCode: error.statusCode,
        reason: error.reason,
      });
      return;
    }

    if (error instanceof AppError) {
      reply.code(error.statusCode).send({
        error: error.code,
        message: error.message,
        statusCode: error.statusCode,
      });
      return;
    }

    const bodyError = requestBodyErrorStatus(error);
    if (bodyError !== null) {
      // Fastify's own refusal of the request body (malformed or empty JSON,
      // over the route's body limit, an unsupported content type) is the
      // client's mistake: its 4xx, not a 500.
      reply.code(bodyError.statusCode).send({
        error: bodyError.code,
        message: bodyError.message,
        statusCode: bodyError.statusCode,
      });
      return;
    }

    request.log.error(error);
    reply.code(500).send({
      error: "internal_error",
      message: "Internal Server Error",
      statusCode: 500,
    });
  });

  // --- Ops (health/sync/credits/diagnostics) --- (module: apps/runtime/src/modules/ops)
  registerOpsRoutes(server, moduleContext);

  // --- Identity (auth/sessions/users/api-keys) --- (module: apps/runtime/src/modules/identity)
  registerIdentityRoutes(server, moduleContext);

  // --- AI (gateway/usage) --- (module: apps/runtime/src/modules/ai)
  registerAiRoutes(server, moduleContext);
  registerAiAdminRoutes(server, moduleContext);

  // --- Ingest (webhook/capture/custody lanes) --- (module: apps/runtime/src/modules/ingest)
  await registerIngestRoutes(server, moduleContext);

  // --- Catalog (models/pages/credentials/proxies) --- (module: apps/runtime/src/modules/catalog)
  registerCatalogRoutes(server, moduleContext);

  // --- Finance (revenue/transactions/spenders/reporting) --- (module: apps/runtime/src/modules/finance)
  registerFinanceRoutes(server, moduleContext);

  // --- Audience (fans/subs/follows/growth) --- (module: apps/runtime/src/modules/audience)
  registerAudienceRoutes(server, moduleContext);

  // --- Conversations (profiles/threads/archive) --- (module: apps/runtime/src/modules/conversations)
  registerConversationsRoutes(server, moduleContext);

  // --- Voice notes (page-scoped render/status/audio) --- (module: apps/runtime/src/modules/voice)
  registerVoiceRoutes(server, moduleContext);

  // --- Phase 4: Dashboard + Admin routes ---

  // --- Insights (WP-S1 endpoints-cover serving: stats/content/money reads) ---
  // (module: apps/runtime/src/modules/insights). READ-ONLY: serving never
  // authorizes capture.
  registerInsightsRoutes(server, moduleContext);

  // --- Agent Read Plane (operations 1-10) --- (module: apps/runtime/src/modules/agent-read)
  registerAgentReadRoutes(server, moduleContext);

  // --- Fansly Sync Engine owner routes (history requests) --- (module: apps/runtime/src/modules/sync-engine)
  registerSyncEngineRoutes(server, moduleContext);
  registerPageBrowserRoutes(server, moduleContext);

  // --- Publications: wall posts (owner + agent drafts) --- (module: apps/runtime/src/modules/publications)
  registerPublicationRoutes(server, moduleContext);
  // Fan queues: the agent's preview, create and changes, the extension's portions.
  registerFanQueueRoutes(server, moduleContext);
  registerAgentTeamRoutes(server, moduleContext);
  registerMediaLookRoutes(server, moduleContext);
  // Workboard «Выплаты» from the agency ledger (the owner's session, read through Hub's payouts key).
  registerTeamLedgerRoutes(server, moduleContext);
  // Дела: what waits for a person, by reason key (the session, the extension, an agent key with write:matters).
  registerMatterRoutes(server, moduleContext);
  // Система → «Состояние»: every routine and copy for the owner; a reporter's list by its agent key (write:system_state).
  registerSystemStateRoutes(server, moduleContext);
  registerPeopleMessageRoutes(server, moduleContext);
  // The people registry: the team's list, the owner's card and writes, the agent feed and proposals.
  registerPeopleRoutes(server, moduleContext);
  // Agent reports: named markdown pages an agent key publishes (write:reports), read by session.
  registerAgentReportRoutes(server, moduleContext);
  // Заказ кастома: the board «Кастомы» (any session) and the agent key's door (write:customs).
  registerCustomOrderRoutes(server, moduleContext);
  // Отчёт смены: the shift and its report — the person's session and device token, an agent «со слов», the ledger's feed.
  registerShiftHandinRoutes(server, moduleContext);
  registerSaleClaimRoutes(server, moduleContext);
  registerPotsRoutes(server, moduleContext);
  registerTeamRoutes(server, moduleContext);
  registerSaleChainRoutes(server, moduleContext);
  // --- The owner's agent door (act:owner keys only) --- (module: apps/runtime/src/modules/owner-agent)
  registerOwnerAgentRoutes(server, moduleContext);
  registerTeamQuestionRoutes(server, moduleContext);
  registerLearnRoutes(server, moduleContext);
  // A model's forbidden words (0461): the owner's dictionary the publication checks read.
  registerForbiddenWordRoutes(server, moduleContext);
  registerPageChangeRoutes(server, moduleContext);
  registerErasureRoutes(server, moduleContext);
  // «Рассылки» kept by Hub: the page's outreaches, shared by its team, and each fan's send claimed once.
  registerOutreachRoutes(server, moduleContext);
  // Their files: the upload streams raw bytes to disk (its own body-parser scope).
  await registerPublicationFileRoutes(server, moduleContext);

  // --- Chat extension (client bootstrap) --- (module: apps/runtime/src/modules/client)
  await registerClientRoutes(server, moduleContext);

  // --- OFAPI vendor routes --- (module: apps/runtime/src/modules/ofapi-vendor)
  registerOfapiVendorRoutes(server, moduleContext);

  // --- The agency site's model questionnaire (public) --- (module: apps/runtime/src/modules/model-applications)
  await registerModelApplicationRoutes(server, moduleContext);

  // OpenAPI JSON
  server.get("/api/v1/openapi.json", {
    schema: routeSchemas.openApiJson,
  }, async (request) => {
    await requireOpenApiDocsOwner(request);
    return normalizeOpenApiDocument(server.swagger() as unknown as Record<string, unknown>);
  });

  // === Admin routes ===

  // SPA static file serving (production only): the console at /, Workboard
  // (apps/workboard) at /workboard/ — each with its own index.html as the
  // fallback of its own paths. Same origin, same session.
  const dashboardDist = resolveDashboardDistPath();
  if (dashboardDist || workboardDist) {
    const fastifyStatic = (await import("@fastify/static")).default;
    // One wildcard route per app, not a GET+HEAD route per build file (≈400 at every boot). Only a plain path names a
    // build's file, as when the router knew just those: `//`, a segment starting with a dot (`.`, `..`, a dotfile), a
    // NUL or a backslash — decoded, or anywhere in the path asked (`/workboard//x`) — goes on to the not-found handler
    // below instead of @fastify/send normalising it into a file or answering 403/400. The handler's own
    // `sendFile("index.html")` is no path asked.
    const isPlainPath = (path: string) => !/\/\/|(^|\/)\.|\0|\\/.test(path);
    const allowedPath = (pathname: string, _root: string, request: FastifyRequest) =>
      isPlainPath(pathname) && (!pathname.startsWith("/") || isPlainPath(request.url.split("?")[0] ?? ""));
    if (dashboardDist) {
      await server.register(fastifyStatic, { root: dashboardDist, prefix: "/", allowedPath });
    }
    if (workboardDist) {
      const assetsDir = join(workboardDist, "assets", sep);
      await server.register(fastifyStatic, {
        root: workboardDist,
        prefix: WORKBOARD_PREFIX,
        allowedPath,
        // The console's registration decorates reply.sendFile; this one must not again.
        decorateReply: !dashboardDist,
        // The build's `.br` / `.gz` beside each asset (packages/ui/vite/precompressAssets.ts).
        preCompressed: true,
        // A file under assets/ carries its content's hash in its name: kept for good. It is called for a file that is
        // sent alone, so a 404 stays `no-store` (below). The rest (the icon, index.html) asks again each time, as before.
        cacheControl: false,
        setHeaders: (res, path) => {
          const asset = path.startsWith(assetsDir);
          res.setHeader("cache-control", asset ? "public, max-age=31536000, immutable" : "public, max-age=0");
          if (asset) res.setHeader("vary", "Accept-Encoding");
        },
      });
      // The home's page. A route of its own: @fastify/static answers a folder's address itself, past the not-found handler
      // below, where every other page of Workboard is sent from.
      server.get(WORKBOARD_PREFIX, { schema: { hide: true } }, (request, reply) => sendWorkboardDocument(server, appContext, request, reply, workboardDist));
    }
    // A build's file that does not exist (a chunk of another build, asked for
    // around a deploy or rollback) must not get the app shell: nginx marks
    // 2xx under /assets/ immutable for a year, and the browser would keep the
    // HTML as that script. A plain 404 nobody stores instead.
    server.setNotFoundHandler((req, reply) => {
      const path = req.url.split("?")[0] ?? "";
      const isMissingAsset = (assetsPrefix: string) =>
        (req.method === "GET" || req.method === "HEAD") && path.startsWith(assetsPrefix);
      const sendMissingAsset = () =>
        reply.code(404).header("cache-control", "no-store").type("text/plain; charset=utf-8").send("Not Found\n");
      if (workboardDist && (path === "/workboard" || path.startsWith(WORKBOARD_PREFIX))) {
        if (isMissingAsset(`${WORKBOARD_PREFIX}assets/`)) {
          return sendMissingAsset();
        }
        // The extension's frame screens: the same page for everyone, nothing of a person in it (no cookie is read, the
        // data comes over the extension's port), so the browser keeps it for ten minutes and shows it for an hour more
        // while it asks again. The chunks it names outlive a deploy (scripts/deploy-production.sh, retained assets).
        if (isBoardFramePath(req.url)) return sendWorkboardFrame(path, reply, workboardDist);
        return sendWorkboardDocument(server, appContext, req, reply, workboardDist);
      }
      if (dashboardDist && !req.url.startsWith("/api/") && !req.url.startsWith("/documentation")) {
        if (isMissingAsset("/assets/")) {
          return sendMissingAsset();
        }
        return reply.sendFile("index.html", dashboardDist);
      }
      reply.status(404).send({ error: "Not Found", message: "Route not found", statusCode: 404 });
    });
  }

  return server;
}
