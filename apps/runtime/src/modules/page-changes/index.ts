import { routeSchemas } from "@agency_hub_core/contracts";

import { auditCtx } from "../../api/request-auth.ts";
import { isAgentPrincipal, isOwnerAgentPrincipal } from "../../services/auth.ts";
import { ForbiddenError } from "../../services/errors.ts";
import {
  approvePageChangeSet,
  discardPageChangeSet,
  listPageChangeSetsWire,
  managedPageByLabel,
  pageManageState,
  preparePageChangeSet,
  resolvePageChange,
  showPageChangeSet,
  switchPageManage,
  undoPageChangeSet,
  type PageChangeActor,
} from "../../services/page-changes/service.ts";
import { realmOf } from "../../services/sandbox/realm.ts";
import { beginAgentRequest, settleAgentRequest as settled, staticNotFound, writeAgentAudit } from "../agent-read/index.ts";
import type { ApiModuleContext, ApiServer } from "../context.ts";

/**
 * Page management's two doors (docs/plans/2026-12-10-page-management), one service behind both
 * (services/page-changes/service.ts): the owner's console (`/api/v1/admin/pages/:pageLabel/…`, owner session) and the
 * page's agent keys (`/api/v1/agent/pages/:pageLabel/…`). `write:page_changes` reads, prepares and discards;
 * `approve:page_changes` approves (its own drafts too, as the owner's button), resolves and undoes. The page's own
 * switch is the owner's alone. Never through the owner's agent door (`OWNER_AGENT_NEVER`).
 */
export function registerPageChangeRoutes(server: ApiServer, ctx: ApiModuleContext) {
  const { appContext } = ctx;
  const { db } = appContext;
  const { requirePrincipal, requireAgentKeyPrincipal } = ctx.auth;

  // ── the owner's console ────────────────────────────────────────────────────

  async function owner(request: Parameters<typeof requirePrincipal>[0], label: string) {
    const principal = await requirePrincipal(request);
    if (isAgentPrincipal(principal) || isOwnerAgentPrincipal(principal)) throw new ForbiddenError("The owner's console only");
    const page = await managedPageByLabel(db, label, realmOf(principal));
    const actor: PageChangeActor = { kind: "owner", userId: principal.user.id };
    return { principal, page, actor };
  }

  server.get("/api/v1/admin/pages/:pageLabel/page-changes/state", { schema: routeSchemas.adminPageManageState }, async (request) => {
    const { page, actor } = await owner(request, request.params.pageLabel);
    return pageManageState(appContext, page, actor);
  });

  server.post("/api/v1/admin/pages/:pageLabel/manage", { schema: routeSchemas.adminPageManageSwitch }, async (request) => {
    const { principal, page } = await owner(request, request.params.pageLabel);
    if (isAgentPrincipal(principal) || isOwnerAgentPrincipal(principal)) throw new ForbiddenError("The owner's console only");
    return switchPageManage(appContext, page, request.body, principal.user.id, auditCtx(principal));
  });

  server.get("/api/v1/admin/pages/:pageLabel/page-changes", { schema: routeSchemas.adminPageChangeList }, async (request) => {
    const { page, actor } = await owner(request, request.params.pageLabel);
    return listPageChangeSetsWire(appContext, page, request.query, actor);
  });

  server.post("/api/v1/admin/pages/:pageLabel/page-changes", { schema: routeSchemas.adminPageChangePrepare }, async (request) => {
    const { page, actor } = await owner(request, request.params.pageLabel);
    return preparePageChangeSet(appContext, page, request.body, actor);
  });

  server.get("/api/v1/admin/pages/:pageLabel/page-changes/:id", { schema: routeSchemas.adminPageChangeShow }, async (request) => {
    const { page, actor } = await owner(request, request.params.pageLabel);
    return showPageChangeSet(appContext, page, request.params.id, actor);
  });

  server.post("/api/v1/admin/pages/:pageLabel/page-changes/:id/approve", { schema: routeSchemas.adminPageChangeApprove }, async (request) => {
    const { page, actor } = await owner(request, request.params.pageLabel);
    return approvePageChangeSet(appContext, page, request.params.id, request.body, actor);
  });

  server.post("/api/v1/admin/pages/:pageLabel/page-changes/:id/discard", { schema: routeSchemas.adminPageChangeDiscard }, async (request) => {
    const { page, actor } = await owner(request, request.params.pageLabel);
    return discardPageChangeSet(appContext, page, request.params.id, request.body, actor);
  });

  server.post("/api/v1/admin/pages/:pageLabel/page-changes/:id/resolve", { schema: routeSchemas.adminPageChangeResolve }, async (request) => {
    const { page, actor } = await owner(request, request.params.pageLabel);
    return resolvePageChange(appContext, page, request.params.id, request.body, actor);
  });

  server.post("/api/v1/admin/pages/:pageLabel/page-changes/:id/undo", { schema: routeSchemas.adminPageChangeUndo }, async (request) => {
    const { page, actor } = await owner(request, request.params.pageLabel);
    return undoPageChangeSet(appContext, page, request.params.id, request.body, actor);
  });

  // ── agent keys of the page ─────────────────────────────────────────────────

  type Capability = "write:page_changes" | "approve:page_changes";

  async function agent(request: Parameters<typeof requireAgentKeyPrincipal>[0], label: string, operation: string, required: Capability[]) {
    const principal = await requireAgentKeyPrincipal(request);
    const scope = await beginAgentRequest(appContext, principal, { operation, requiredCapabilities: required });
    return { principal, scope, label };
  }

  /** The key's page, or the plane's one static 404 (a page outside the grant does not exist for the key). */
  async function grantedPage(scope: Awaited<ReturnType<typeof agent>>["scope"], principal: Awaited<ReturnType<typeof agent>>["principal"], label: string) {
    if (!scope.pages.some((candidate) => candidate.pageLabel === label)) throw staticNotFound();
    const page = await managedPageByLabel(db, label, realmOf(principal));
    const actor: PageChangeActor = { kind: "agent", agentKeyId: principal.agentKeyId, canApprove: principal.capabilities.includes("approve:page_changes") };
    return { page, actor };
  }

  async function audited(principal: { agentKeyId: number }, operation: string, pageId: number, summary: Record<string, unknown>) {
    await writeAgentAudit(db, { agentKeyId: principal.agentKeyId, operation, pageIds: [pageId], verbatimText: false, requestSummary: summary });
  }

  server.get("/api/v1/agent/pages/:pageLabel/page-changes/state", { schema: routeSchemas.agentPageManageState }, async (request) => {
    const { principal, scope } = await agent(request, request.params.pageLabel, "agentPageManageState", ["write:page_changes"]);
    return settled(scope, async () => {
      const { page, actor } = await grantedPage(scope, principal, request.params.pageLabel);
      return pageManageState(appContext, page, actor);
    });
  });

  server.get("/api/v1/agent/pages/:pageLabel/page-changes", { schema: routeSchemas.agentPageChangeList }, async (request) => {
    const { principal, scope } = await agent(request, request.params.pageLabel, "agentPageChangeList", ["write:page_changes"]);
    return settled(scope, async () => {
      const { page, actor } = await grantedPage(scope, principal, request.params.pageLabel);
      return listPageChangeSetsWire(appContext, page, request.query, actor);
    }, (result) => result.sets.length);
  });

  server.post("/api/v1/agent/pages/:pageLabel/page-changes", { schema: routeSchemas.agentPageChangePrepare }, async (request) => {
    const { principal, scope } = await agent(request, request.params.pageLabel, "agentPageChangePrepare", ["write:page_changes"]);
    return settled(scope, async () => {
      const { page, actor } = await grantedPage(scope, principal, request.params.pageLabel);
      const set = await preparePageChangeSet(appContext, page, request.body, actor);
      await audited(principal, "agentPageChangePrepare", page.id, { pageChangeSetId: set.id, changeCount: set.changes.length, setSha256: set.setSha256 });
      return set;
    });
  });

  server.get("/api/v1/agent/pages/:pageLabel/page-changes/:id", { schema: routeSchemas.agentPageChangeShow }, async (request) => {
    const { principal, scope } = await agent(request, request.params.pageLabel, "agentPageChangeShow", ["write:page_changes"]);
    return settled(scope, async () => {
      const { page, actor } = await grantedPage(scope, principal, request.params.pageLabel);
      return showPageChangeSet(appContext, page, request.params.id, actor);
    });
  });

  server.post("/api/v1/agent/pages/:pageLabel/page-changes/:id/approve", { schema: routeSchemas.agentPageChangeApprove }, async (request) => {
    const { principal, scope } = await agent(request, request.params.pageLabel, "agentPageChangeApprove", ["approve:page_changes"]);
    return settled(scope, async () => {
      const { page, actor } = await grantedPage(scope, principal, request.params.pageLabel);
      const set = await approvePageChangeSet(appContext, page, request.params.id, request.body, actor);
      await audited(principal, "agentPageChangeApprove", page.id, { pageChangeSetId: set.id, setSha256: request.body.setSha256 });
      return set;
    });
  });

  server.post("/api/v1/agent/pages/:pageLabel/page-changes/:id/discard", { schema: routeSchemas.agentPageChangeDiscard }, async (request) => {
    const { principal, scope } = await agent(request, request.params.pageLabel, "agentPageChangeDiscard", ["write:page_changes"]);
    return settled(scope, async () => {
      const { page, actor } = await grantedPage(scope, principal, request.params.pageLabel);
      const set = await discardPageChangeSet(appContext, page, request.params.id, request.body, actor);
      await audited(principal, "agentPageChangeDiscard", page.id, { pageChangeSetId: set.id });
      return set;
    });
  });

  server.post("/api/v1/agent/pages/:pageLabel/page-changes/:id/resolve", { schema: routeSchemas.agentPageChangeResolve }, async (request) => {
    const { principal, scope } = await agent(request, request.params.pageLabel, "agentPageChangeResolve", ["approve:page_changes"]);
    return settled(scope, async () => {
      const { page, actor } = await grantedPage(scope, principal, request.params.pageLabel);
      const set = await resolvePageChange(appContext, page, request.params.id, request.body, actor);
      await audited(principal, "agentPageChangeResolve", page.id, { pageChangeSetId: set.id, pageChangeId: request.body.changeId, outcome: request.body.outcome });
      return set;
    });
  });

  server.post("/api/v1/agent/pages/:pageLabel/page-changes/:id/undo", { schema: routeSchemas.agentPageChangeUndo }, async (request) => {
    const { principal, scope } = await agent(request, request.params.pageLabel, "agentPageChangeUndo", ["approve:page_changes"]);
    return settled(scope, async () => {
      const { page, actor } = await grantedPage(scope, principal, request.params.pageLabel);
      const set = await undoPageChangeSet(appContext, page, request.params.id, request.body, actor);
      await audited(principal, "agentPageChangeUndo", page.id, { pageChangeSetId: set.id, changeCount: set.changes.length });
      return set;
    });
  });
}
