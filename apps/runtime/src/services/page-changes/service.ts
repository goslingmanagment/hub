// Page management's one service (docs/plans/2026-12-10-page-management): both doors of phase 1 — the owner's console
// and agent keys of the page — call it alike and get the same diff, statuses, error reasons and `allowedActions`.
// Nothing here talks to Fansly: a change is prepared against what Hub knows of the page (its last reads, its own
// applied changes laid over), approved as shown (its sha256), and carried out by the page's actor
// (`manage.background`, sync/fansly/manage/module.ts), one step at a time.
//
// Fail closed: the page's own switch (`manage_enabled`, the owner's) is on, and its management not stopped, to prepare
// and to approve; the global switch (`pageManageEnabled`) too to approve. The model's forbidden words are checked on
// every text a change writes (blocking ones refuse it, at the prepare and again at the approval), an undo's too.

import type {
  PageChangeApproveBody,
  PageChangeDesired,
  PageChangePrepareBody,
  PageChangeSetWire,
  PageChangeWire,
  PageManageState,
} from "@agency_hub_core/contracts";
import {
  approvePageChanges,
  closeMatter,
  findOpenPageChange,
  findPageChangeSetByKey,
  getPageChangeSet,
  getPageManageSettings,
  getSyncPageTransport,
  insertPageChange,
  insertPageChangeEvent,
  insertPageChangeSet,
  insertPageChangeStep,
  isTestPage,
  listModelForbiddenWords,
  listPageChangeSets,
  listPageChangeSteps,
  listPageChangesOfSets,
  setPageChangeSetStatus,
  setPageChangeStatus,
  setPageManageSwitch,
  countPageManageWrites,
  upsertDemand,
  type Database,
  type PageChangeRecord,
  type PageChangeSetRecord,
  type PageChangeStepRecord,
} from "@agency_hub_core/db";
import { findForbiddenWords, PAGE_MANAGE_LIMITS, type ForbiddenWordRule, type PageChangeSource } from "@agency_hub_core/shared";
import { sql } from "drizzle-orm";

import type { AppContext } from "../../bootstrap.ts";
import { PAGE_MANAGE_KEY, pageChangeMatterKey, pageManageDailyLimit } from "../../sync/fansly/manage/module.ts";
import { recordAudit, type AuditContext } from "../auth.ts";
import { loadEffectiveConfig } from "../effective-config.ts";
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from "../errors.ts";
import { canonicalJson, compilePageChange, overlayAppliedChanges, PageChangeRefusal, sha256, undoOf, type AppliedChange, type CompiledChange } from "./compile.ts";
import { readPageManageFacts } from "./state.ts";

type App = Pick<AppContext, "db" | "config">;

/** Who acts through a door: the owner (console), or an agent key of the page. */
export type PageChangeActor =
  | { kind: "owner"; userId: number }
  | { kind: "agent"; agentKeyId: number; canApprove: boolean };

/** The page a door names, resolved: a live Fansly page of the actor's realm. */
export interface ManagedPage { id: number; label: string; platform: string; modelId: number | null }

const canApprove = (actor: PageChangeActor) => actor.kind === "owner" || actor.canApprove;
const actorColumns = (actor: PageChangeActor) => ({ userId: actor.kind === "owner" ? actor.userId : null, agentKeyId: actor.kind === "agent" ? actor.agentKeyId : null });

/** The page by its label, for a door: a Fansly page, or «not found» / 400. */
export async function managedPageByLabel(db: Database, label: string, realm: "live" | "test"): Promise<ManagedPage> {
  const result = await db.execute<{ id: string; label: string; platform: string; model_id: string | null }>(sql`
    select id, label, platform::text as platform, model_id from pages where label = ${label} and deleted_at is null and status = 'active'
  `);
  const row = result.rows[0];
  if (row === undefined) throw new NotFoundError("Page not found");
  const page = { id: Number(row.id), label: row.label, platform: row.platform, modelId: row.model_id === null ? null : Number(row.model_id) };
  if ((await isTestPage(db, page.id)) !== (realm === "test")) throw new NotFoundError("Page not found");
  if (page.platform !== "fansly") throw new BadRequestError("Page management is Fansly's only", { reason: "not_fansly" });
  return page;
}

async function forbiddenRules(db: Database, modelId: number | null): Promise<ForbiddenWordRule[]> {
  if (modelId === null) return [];
  return (await listModelForbiddenWords(db, modelId)).map(({ id, term, matchKind, severity }) => ({ id, term, matchKind, severity }));
}

/** The words of the dictionary a change's texts carry: blocking ones refuse it; warnings go with it. */
function checkWords(compiled: CompiledChange, rules: readonly ForbiddenWordRule[]): string[] {
  const hits = compiled.texts.flatMap((text) => findForbiddenWords(text, rules));
  const blocking = [...new Set(hits.filter((hit) => hit.rule.severity === "blocking").map((hit) => hit.rule.term))];
  if (blocking.length > 0) {
    throw new BadRequestError(`The model's forbidden words: ${blocking.map((term) => `"${term}"`).join(", ")} (${compiled.kind})`, { reason: "forbidden_word" });
  }
  return [...new Set(hits.filter((hit) => hit.rule.severity === "warning").map((hit) => hit.rule.term))].map((term) => `Слово из словаря модели (предупреждение): «${term}».`);
}

async function switches(app: App, pageId: number) {
  const [config, settings] = await Promise.all([loadEffectiveConfig(app.db, app.config), getPageManageSettings(app.db, pageId)]);
  return {
    globalEnabled: config.pageManageEnabled === true,
    dailyLimit: pageManageDailyLimit(config.pageManageDailyLimit),
    settings,
    pageOn: settings.manageEnabled && settings.manageAutostopReason === null && settings.publishingAutostopReason === null,
  };
}

function requirePageOn(state: Awaited<ReturnType<typeof switches>>): void {
  if (!state.pageOn) {
    const why = state.settings.manageAutostopReason ?? state.settings.publishingAutostopReason;
    throw new ConflictError(why === null ? "The page's management is off" : `The page's management is stopped: ${why}`, { reason: "page_manage_off" });
  }
}

// ── the wire ─────────────────────────────────────────────────────────────────

interface StoredBefore { state: unknown; diff: PageChangeWire["diff"]; warnings: string[] }

function storedBefore(change: PageChangeRecord): StoredBefore {
  const value = (change.beforeSnapshot ?? {}) as Partial<StoredBefore>;
  return { state: value.state ?? null, diff: Array.isArray(value.diff) ? value.diff : [], warnings: Array.isArray(value.warnings) ? value.warnings : [] };
}

/** The revision of a set as shown: what an approval names. */
export function pageChangeSetSha256(set: Pick<PageChangeSetRecord, "id">, changes: readonly Pick<PageChangeRecord, "seqNo" | "kind" | "entityKey" | "desiredSha256" | "beforeSnapshot">[]): string {
  return sha256(canonicalJson({ id: set.id, changes: changes.map((change) => [change.seqNo, change.kind, change.entityKey, change.desiredSha256, sha256(canonicalJson(change.beforeSnapshot ?? null))]) }));
}

const iso = (value: Date | null) => (value === null ? null : value.toISOString());

async function actorNames(db: Database, sets: readonly PageChangeSetRecord[]): Promise<{ users: Map<number, string>; keys: Map<number, string> }> {
  const userIds = [...new Set(sets.flatMap((set) => [set.preparedByUserId, set.approvedByUserId]).filter((id): id is number => id !== null))];
  const keyIds = [...new Set(sets.flatMap((set) => [set.preparedByAgentKeyId, set.approvedByAgentKeyId]).filter((id): id is number => id !== null))];
  const [users, keys] = await Promise.all([
    userIds.length === 0 ? [] : db.execute<{ id: string; username: string }>(sql`select id, username from users where id = any(${`{${userIds.join(",")}}`}::bigint[])`).then((result) => result.rows),
    keyIds.length === 0 ? [] : db.execute<{ id: string; name: string }>(sql`select id, name from agent_keys where id = any(${`{${keyIds.join(",")}}`}::bigint[])`).then((result) => result.rows),
  ]);
  return { users: new Map(users.map((row) => [Number(row.id), row.username])), keys: new Map(keys.map((row) => [Number(row.id), row.name])) };
}

interface WireContext { pageLabel: string; actor: PageChangeActor; globalEnabled: boolean; pageOn: boolean }

function allowedActions(set: PageChangeSetRecord, changes: readonly PageChangeRecord[], ctx: WireContext): PageChangeSetWire["allowedActions"] {
  const actions: PageChangeSetWire["allowedActions"] = [];
  const approver = canApprove(ctx.actor);
  if (set.status === "draft" && approver && ctx.globalEnabled && ctx.pageOn) actions.push("approve");
  const notBegun = changes.every((change) => change.status === "draft" || change.status === "approved");
  if (set.status === "draft" || (set.status === "approved" && notBegun)) actions.push("discard");
  if (approver && changes.some((change) => change.status === "unknown" || change.status === "held")) actions.push("resolve");
  if (approver && (set.status === "applied" || set.status === "stopped") && changes.some((change) => change.status === "applied" && change.statusReason !== "already_matched")) actions.push("undo");
  return actions;
}

function setWire(
  set: PageChangeSetRecord,
  changes: readonly PageChangeRecord[],
  steps: readonly PageChangeStepRecord[],
  names: Awaited<ReturnType<typeof actorNames>>,
  ctx: WireContext,
): PageChangeSetWire {
  const actor = (userId: number | null, keyId: number | null) => (userId !== null
    ? { kind: "owner" as const, name: names.users.get(userId) ?? `user ${userId}` }
    : { kind: "agent" as const, name: names.keys.get(keyId ?? 0) ?? `key ${keyId ?? "?"}` });
  return {
    id: set.id,
    pageLabel: ctx.pageLabel,
    title: set.title,
    source: set.source,
    parentChangeSetId: set.parentChangeSetId,
    status: set.status,
    statusReason: set.statusReason,
    reason: set.reason,
    setSha256: pageChangeSetSha256(set, changes),
    preparedBy: actor(set.preparedByUserId, set.preparedByAgentKeyId),
    approvedBy: set.approvedAt === null ? null : actor(set.approvedByUserId, set.approvedByAgentKeyId),
    createdAt: set.createdAt.toISOString(),
    approvedAt: iso(set.approvedAt),
    finishedAt: iso(set.finishedAt),
    changes: changes.map((change) => {
      const before = storedBefore(change);
      return {
        id: change.id,
        seqNo: change.seqNo,
        kind: change.kind,
        entityKey: change.entityKey,
        status: change.status,
        statusReason: change.statusReason,
        before: before.state,
        desired: change.desired,
        desiredSha256: change.desiredSha256,
        diff: before.diff,
        warnings: before.warnings,
        liveBefore: change.liveBeforeSnapshot ?? null,
        after: change.afterSnapshot ?? null,
        undoOfChangeId: change.undoOfChangeId,
        steps: steps.filter((step) => step.changeId === change.id).map((step) => ({
          id: step.id,
          seqNo: step.seqNo,
          route: step.stepKind,
          intent: step.intent,
          state: step.state,
          stateReason: step.stateReason,
          notBefore: iso(step.notBefore),
          finishedAt: iso(step.finishedAt),
        })),
      };
    }),
    allowedActions: allowedActions(set, changes, ctx),
  };
}

async function setsWire(app: App, page: ManagedPage, sets: readonly PageChangeSetRecord[], actor: PageChangeActor): Promise<PageChangeSetWire[]> {
  const changes = await listPageChangesOfSets(app.db, sets.map((set) => set.id));
  const [steps, names, state] = await Promise.all([listPageChangeSteps(app.db, changes.map((change) => change.id)), actorNames(app.db, sets), switches(app, page.id)]);
  const ctx: WireContext = { pageLabel: page.label, actor, globalEnabled: state.globalEnabled, pageOn: state.pageOn };
  return sets.map((set) => setWire(set, changes.filter((change) => change.changeSetId === set.id), steps, names, ctx));
}

async function oneSetWire(app: App, page: ManagedPage, setId: number, actor: PageChangeActor): Promise<PageChangeSetWire> {
  const set = await getPageChangeSet(app.db, setId);
  if (set === null || set.pageId !== page.id) throw new NotFoundError("Change set not found");
  return (await setsWire(app, page, [set], actor))[0]!;
}

// ── reads ────────────────────────────────────────────────────────────────────

async function appliedChangesOf(db: Database, pageId: number): Promise<AppliedChange[]> {
  const result = await db.execute<{ id: string; desired_json: PageChangeDesired; finished_at: Date | string }>(sql`
    select id, desired_json, finished_at from page_changes
     where page_id = ${pageId} and status = 'applied' and finished_at > now() - interval '14 days'
     order by finished_at
  `);
  const ids = result.rows.map((row) => Number(row.id));
  const steps = await listPageChangeSteps(db, ids);
  return result.rows.map((row) => ({
    desired: row.desired_json,
    finishedAt: row.finished_at instanceof Date ? row.finished_at : new Date(row.finished_at),
    stepAfters: steps.filter((step) => step.changeId === Number(row.id)).map((step) => (step.stepAfter ?? null) as Record<string, unknown> | null),
  }));
}

async function knownFacts(db: Database, pageId: number) {
  const [facts, applied] = await Promise.all([readPageManageFacts(db, pageId), appliedChangesOf(db, pageId)]);
  return overlayAppliedChanges(facts, applied);
}

/** What Hub knows of the page's face, its switches and its open sets. */
export async function pageManageState(app: App, page: ManagedPage, actor: PageChangeActor): Promise<PageManageState> {
  const [facts, state, words, open] = await Promise.all([
    knownFacts(app.db, page.id),
    switches(app, page.id),
    page.modelId === null ? Promise.resolve([]) : listModelForbiddenWords(app.db, page.modelId),
    listPageChangeSets(app.db, page.id, { open: true, limit: 20 }),
  ]);
  const writes = await countPageManageWrites(app.db, page.id, new Date(Date.now() - 24 * 60 * 60_000));
  return {
    pageLabel: page.label,
    platform: page.platform,
    globalEnabled: state.globalEnabled,
    manageEnabled: state.settings.manageEnabled,
    manageAutostopReason: state.settings.manageAutostopReason ?? state.settings.publishingAutostopReason,
    writesLastDay: writes.all,
    dailyLimit: state.dailyLimit,
    // The operator says it at its hello to the engine's process, not to the API's: not known here (v1).
    browserTakesManage: null,
    forbiddenWords: words.length,
    state: {
      displayName: facts.displayName,
      about: facts.about,
      tags: facts.tags,
      automatedMessages: facts.rules.map((rule) => ({
        id: rule.id, triggerType: rule.triggerType, tierId: rule.tierId,
        delaySeconds: rule.delayMs === null ? null : rule.delayMs / 1000,
        cooldownSeconds: rule.cooldownMs === null ? null : rule.cooldownMs / 1000,
        content: rule.content, attachments: rule.attachments,
      })),
      tiers: facts.tiers.map((tier) => ({ id: tier.id, name: tier.name, color: tier.color, pos: tier.pos, benefits: tier.benefits, active: tier.active })),
      walls: facts.walls.map((wall) => ({ id: wall.id, name: wall.name, pos: wall.pos, hidden: wall.hidden, main: wall.main })),
      pins: facts.pins.map((pin) => ({ postId: pin.postId, wallId: pin.wallId, pos: pin.pos })),
    },
    readAt: {
      profile: iso(facts.readAt.profile), settings: iso(facts.readAt.settings), tags: iso(facts.readAt.tags),
      automatedMessages: iso(facts.readAt.automatedMessages), tiers: iso(facts.readAt.tiers), walls: iso(facts.readAt.walls),
    },
    open: await setsWire(app, page, open, actor),
  };
}

export async function listPageChangeSetsWire(app: App, page: ManagedPage, query: { status: "open" | "all"; limit: number }, actor: PageChangeActor) {
  const sets = await listPageChangeSets(app.db, page.id, { open: query.status === "open", limit: query.limit });
  return { sets: await setsWire(app, page, sets, actor) };
}

export async function showPageChangeSet(app: App, page: ManagedPage, setId: number, actor: PageChangeActor): Promise<PageChangeSetWire> {
  return oneSetWire(app, page, setId, actor);
}

// ── prepare ──────────────────────────────────────────────────────────────────

const isUniqueViolation = (error: unknown) => (error as { code?: string } | null)?.code === "23505" || (error as { cause?: { code?: string } } | null)?.cause?.code === "23505";

/** The compiled changes of a request, checked against the page and the model's words (throws 400 / 409). */
async function compileAll(app: App, page: ManagedPage, desired: readonly PageChangeDesired[]): Promise<Array<CompiledChange & { warnings: string[] }>> {
  if (desired.length > PAGE_MANAGE_LIMITS.changesPerSetMax) throw new BadRequestError(`At most ${PAGE_MANAGE_LIMITS.changesPerSetMax} changes in one set`, { reason: "too_many_changes" });
  const [facts, rules] = await Promise.all([knownFacts(app.db, page.id), forbiddenRules(app.db, page.modelId)]);
  const compiled = desired.map((item) => {
    try {
      return compilePageChange(facts, item);
    } catch (error) {
      if (error instanceof PageChangeRefusal) throw new BadRequestError(error.message, { reason: error.reason });
      throw error;
    }
  });
  const keys = compiled.map((change) => change.entityKey);
  if (new Set(keys).size !== keys.length) throw new BadRequestError("Two changes of one set change the same thing", { reason: "duplicate_entity" });
  return compiled.map((change) => ({ ...change, warnings: [...change.warnings, ...checkWords(change, rules)] }));
}

async function insertSet(app: App, page: ManagedPage, input: {
  compiled: ReadonlyArray<CompiledChange & { warnings: string[] }>;
  title: string | null;
  reason: string;
  idempotencyKey: string;
  source: PageChangeSource;
  parentChangeSetId: number | null;
  undoOf: ReadonlyArray<number | null>;
  actor: PageChangeActor;
}): Promise<number> {
  const who = actorColumns(input.actor);
  try {
    return await app.db.transaction(async (raw) => {
      const tx = raw as unknown as Database;
      const set = await insertPageChangeSet(tx, {
        pageId: page.id, title: input.title, source: input.source, parentChangeSetId: input.parentChangeSetId, idempotencyKey: input.idempotencyKey,
        reason: input.reason, preparedByUserId: who.userId, preparedByAgentKeyId: who.agentKeyId,
      });
      if (set === null) throw new ConflictError("A set with this idempotency key was prepared meanwhile", { reason: "idempotency_race" });
      for (const [index, change] of input.compiled.entries()) {
        const open = await findOpenPageChange(tx, page.id, change.entityKey);
        if (open !== null) throw new ConflictError(`An open change of ${change.entityKey} exists (#${open.id}, ${open.status})`, { reason: "entity_busy" });
        const row = await insertPageChange(tx, {
          pageId: page.id, changeSetId: set.id, seqNo: index + 1, kind: change.kind, entityKey: change.entityKey, entityRef: change.entityRef,
          beforeSnapshot: { state: change.before, diff: change.diff, warnings: change.warnings } satisfies StoredBefore,
          desired: change.desired, desiredSha256: change.desiredSha256, undoOfChangeId: input.undoOf[index] ?? null,
        });
        for (const [stepIndex, step] of change.steps.entries()) {
          const { route, ...intent } = step;
          await insertPageChangeStep(tx, { pageId: page.id, changeId: row.id, seqNo: stepIndex + 1, stepKind: route, targetRef: null, intent, expectedIntermediate: null });
        }
      }
      await insertPageChangeEvent(tx, {
        setId: set.id, event: input.source === "rollback" ? "page_change_set.undo_prepared" : "page_change_set.prepared",
        actorUserId: who.userId, actorAgentKeyId: who.agentKeyId, door: "api",
        changes: {
          door: input.actor.kind === "owner" ? "console" : "agent_key",
          reason: input.reason.slice(0, 500),
          changes: input.compiled.map((change) => ({ kind: change.kind, entityKey: change.entityKey, desiredSha256: change.desiredSha256, steps: change.steps.length })),
        },
      });
      return set.id;
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw new ConflictError("An open change of the same thing exists, or the idempotency key was used", { reason: "entity_busy" });
    throw error;
  }
}

/** A request's identity under its idempotency key: the same changes, the same reason. */
function requestSha(body: { changes: readonly PageChangeDesired[]; reason: string }): string {
  return sha256(canonicalJson({ changes: body.changes.map((change) => sha256(canonicalJson(change))), reason: body.reason.trim() }));
}

async function replayed(app: App, page: ManagedPage, key: string, body: { changes: readonly PageChangeDesired[]; reason: string }, actor: PageChangeActor): Promise<PageChangeSetWire | null> {
  const existing = await findPageChangeSetByKey(app.db, page.id, key);
  if (existing === null) return null;
  const changes = await listPageChangesOfSets(app.db, [existing.id]);
  const same = requestSha({ changes: changes.map((change) => change.desired as PageChangeDesired), reason: existing.reason }) === requestSha(body);
  if (!same) throw new ConflictError("This idempotency key was used for another request", { reason: "idempotency_key_reused" });
  return oneSetWire(app, page, existing.id, actor);
}

export async function preparePageChangeSet(app: App, page: ManagedPage, body: PageChangePrepareBody, actor: PageChangeActor): Promise<PageChangeSetWire> {
  const again = await replayed(app, page, body.idempotencyKey, body, actor);
  if (again !== null) return again;
  requirePageOn(await switches(app, page.id));
  const compiled = await compileAll(app, page, body.changes);
  const setId = await insertSet(app, page, {
    compiled, title: body.title ?? null, reason: body.reason.trim(), idempotencyKey: body.idempotencyKey,
    source: actor.kind === "owner" ? "owner_ui" : "agent_key", parentChangeSetId: null, undoOf: [], actor,
  });
  return oneSetWire(app, page, setId, actor);
}

// ── approve, discard ─────────────────────────────────────────────────────────

function requireApprover(actor: PageChangeActor): void {
  if (!canApprove(actor)) throw new ForbiddenError("Approving a page change needs approve:page_changes");
}

export async function approvePageChangeSet(app: App, page: ManagedPage, setId: number, body: PageChangeApproveBody, actor: PageChangeActor): Promise<PageChangeSetWire> {
  requireApprover(actor);
  const found = await getPageChangeSet(app.db, setId);
  if (found === null || found.pageId !== page.id) throw new NotFoundError("Change set not found");
  if (found.status !== "draft") {
    if (found.approveIdempotencyKey === body.idempotencyKey) return oneSetWire(app, page, setId, actor);
    throw new ConflictError(`The set is ${found.status}, not a draft`, { reason: "not_draft" });
  }
  const state = await switches(app, page.id);
  if (!state.globalEnabled) throw new ConflictError("Page management is off for every page (pageManageEnabled)", { reason: "page_manage_off" });
  requirePageOn(state);
  if (await getSyncPageTransport(app.db, page.id) === null) throw new ConflictError("The page has no actor of the sync engine", { reason: "no_sync_page" });
  // The model's words as they stand now: a word added since the prepare refuses the approval.
  const draft = await listPageChangesOfSets(app.db, [setId]);
  const rules = await forbiddenRules(app.db, page.modelId);
  for (const change of draft) {
    const texts = textsOf(change.desired as PageChangeDesired);
    const blocking = [...new Set(texts.flatMap((text) => findForbiddenWords(text, rules)).filter((hit) => hit.rule.severity === "blocking").map((hit) => hit.rule.term))];
    if (blocking.length > 0) throw new BadRequestError(`The model's forbidden words: ${blocking.map((term) => `"${term}"`).join(", ")} (${change.kind})`, { reason: "forbidden_word" });
  }
  const who = actorColumns(actor);
  await app.db.transaction(async (raw) => {
    const tx = raw as unknown as Database;
    const set = await getPageChangeSet(tx, setId, { forUpdate: true });
    if (set === null || set.status !== "draft") throw new ConflictError("The set is no longer a draft", { reason: "not_draft" });
    const changes = await listPageChangesOfSets(tx, [setId]);
    if (pageChangeSetSha256(set, changes) !== body.setSha256) throw new ConflictError("The set is not as shown (its sha256 moved)", { reason: "set_changed" });
    await approvePageChanges(tx, setId);
    await setPageChangeSetStatus(tx, { id: setId, status: "approved", reason: null, approved: { userId: who.userId, agentKeyId: who.agentKeyId, idempotencyKey: body.idempotencyKey, reason: body.reason.trim() } });
    const now = new Date();
    for (const change of changes) {
      await upsertDemand(tx, {
        pageId: page.id,
        resource: PAGE_MANAGE_KEY,
        subject: String(change.id),
        kind: "goal",
        class: "planned",
        dueAt: now,
        deadlineAt: null,
        demand: { reasons: [`page_change:${change.id}`] },
        createOnly: true,
      });
    }
    await insertPageChangeEvent(tx, {
      setId, event: "page_change_set.approved", actorUserId: who.userId, actorAgentKeyId: who.agentKeyId, door: "api",
      changes: { door: actor.kind === "owner" ? "console" : "agent_key", reason: body.reason.trim().slice(0, 500), setSha256: body.setSha256 },
    });
  });
  return oneSetWire(app, page, setId, actor);
}

/** The texts a wanted state writes (the approval checks them against the dictionary as it stands). */
function textsOf(desired: PageChangeDesired): string[] {
  switch (desired.kind) {
    case "display_name":
      return [desired.displayName];
    case "bio":
      return [desired.about];
    case "tags":
      return desired.tags;
    case "automated_message":
      return [desired.content];
    case "tier":
      return [desired.name, ...desired.benefits];
    case "wall":
      return [desired.name];
    default:
      return [];
  }
}

export async function discardPageChangeSet(app: App, page: ManagedPage, setId: number, body: { reason: string }, actor: PageChangeActor): Promise<PageChangeSetWire> {
  const who = actorColumns(actor);
  await app.db.transaction(async (raw) => {
    const tx = raw as unknown as Database;
    const set = await getPageChangeSet(tx, setId, { forUpdate: true });
    if (set === null || set.pageId !== page.id) throw new NotFoundError("Change set not found");
    const changes = await listPageChangesOfSets(tx, [setId]);
    const notBegun = changes.every((change) => change.status === "draft" || change.status === "approved");
    if (!(set.status === "draft" || (set.status === "approved" && notBegun))) throw new ConflictError(`A ${set.status} set is not discarded: turn the page's management off to stop it`, { reason: "not_discardable" });
    for (const change of changes) await setPageChangeStatus(tx, { id: change.id, status: "discarded", reason: body.reason.trim().slice(0, 500) });
    await tx.execute(sql`
      update page_change_steps set state = 'skipped', state_reason = 'discarded', finished_at = coalesce(finished_at, now()), updated_at = now()
       where change_id in (select id from page_changes where change_set_id = ${setId}) and state in ('pending', 'pre_reading', 'waiting')
    `);
    await setPageChangeSetStatus(tx, { id: setId, status: "discarded", reason: body.reason.trim().slice(0, 500) });
    await insertPageChangeEvent(tx, { setId, event: "page_change_set.discarded", actorUserId: who.userId, actorAgentKeyId: who.agentKeyId, door: "api", changes: { door: actor.kind === "owner" ? "console" : "agent_key", reason: body.reason.trim().slice(0, 500) } });
  });
  return oneSetWire(app, page, setId, actor);
}

// ── resolve, undo ────────────────────────────────────────────────────────────

export async function resolvePageChange(app: App, page: ManagedPage, setId: number, body: { changeId: number; outcome: "applied" | "not_applied"; reason: string }, actor: PageChangeActor): Promise<PageChangeSetWire> {
  requireApprover(actor);
  const who = actorColumns(actor);
  let previousStatus: "unknown" | "held" = "held";
  await app.db.transaction(async (raw) => {
    const tx = raw as unknown as Database;
    const set = await getPageChangeSet(tx, setId, { forUpdate: true });
    if (set === null || set.pageId !== page.id) throw new NotFoundError("Change set not found");
    const change = (await listPageChangesOfSets(tx, [setId])).find((item) => item.id === body.changeId);
    if (change === undefined) throw new NotFoundError("Change not found in this set");
    if (change.status !== "unknown" && change.status !== "held") throw new ConflictError(`The change is ${change.status}: only an unknown or held one is resolved`, { reason: "not_resolvable" });
    previousStatus = change.status;
    const why = `resolved:${body.reason.trim()}`.slice(0, 500);
    await setPageChangeStatus(tx, { id: change.id, status: body.outcome === "applied" ? "applied" : "refused", reason: why });
    await insertPageChangeEvent(tx, {
      setId, event: "page_change.resolved", actorUserId: who.userId, actorAgentKeyId: who.agentKeyId, door: "api",
      changes: { door: actor.kind === "owner" ? "console" : "agent_key", changeId: change.id, outcome: body.outcome, reason: body.reason.trim().slice(0, 500) },
    });
  });
  await closeMatter(app.db, { key: pageChangeMatterKey(previousStatus, body.changeId), how: "resolved", writer: "server" }, { door: "api", userId: who.userId, agentKeyId: who.agentKeyId });
  return oneSetWire(app, page, setId, actor);
}

export async function undoPageChangeSet(app: App, page: ManagedPage, setId: number, body: { reason: string; idempotencyKey: string }, actor: PageChangeActor): Promise<PageChangeSetWire> {
  requireApprover(actor);
  const set = await getPageChangeSet(app.db, setId);
  if (set === null || set.pageId !== page.id) throw new NotFoundError("Change set not found");
  if (set.status !== "applied" && set.status !== "stopped") throw new ConflictError(`A ${set.status} set has nothing to undo`, { reason: "not_undoable" });
  const changes = (await listPageChangesOfSets(app.db, [setId])).filter((change) => change.status === "applied" && change.statusReason !== "already_matched");
  if (changes.length === 0) throw new ConflictError("Nothing of this set was written", { reason: "not_undoable" });
  const steps = await listPageChangeSteps(app.db, changes.map((change) => change.id));
  // Last written, first undone.
  const ordered = [...changes].sort((a, b) => b.seqNo - a.seqNo);
  const desired: PageChangeDesired[] = [];
  const undo: number[] = [];
  for (const change of ordered) {
    const back = undoOf({
      desired: change.desired as PageChangeDesired,
      before: storedBefore(change).state,
      stepAfters: steps.filter((step) => step.changeId === change.id).map((step) => (step.stepAfter ?? null) as Record<string, unknown> | null),
    });
    if ("reason" in back) throw new BadRequestError(`Change #${change.id} (${change.kind}) cannot be undone: ${back.reason}`, { reason: back.reason });
    desired.push(back.desired);
    undo.push(change.id);
  }
  const request = { changes: desired, reason: body.reason.trim() };
  const again = await replayed(app, page, body.idempotencyKey, request, actor);
  if (again !== null) return again;
  requirePageOn(await switches(app, page.id));
  const compiled = await compileAll(app, page, desired);
  const newSetId = await insertSet(app, page, {
    compiled, title: `Откат #${setId}`, reason: body.reason.trim(), idempotencyKey: body.idempotencyKey,
    source: "rollback", parentChangeSetId: setId, undoOf: undo, actor,
  });
  return oneSetWire(app, page, newSetId, actor);
}

// ── the owner's switch ───────────────────────────────────────────────────────

export async function switchPageManage(
  app: App,
  page: ManagedPage,
  body: { enabled: boolean; clearAutostop?: boolean | undefined; note?: string | undefined },
  ownerUserId: number,
  audit: AuditContext,
): Promise<PageManageState> {
  const settings = await setPageManageSwitch(app.db, { pageId: page.id, enabled: body.enabled, clearAutostop: body.clearAutostop === true, userId: ownerUserId });
  await recordAudit(app, {
    ...audit,
    eventType: "page_manage.switch",
    platformAccountId: page.id,
    metadata: {
      enabled: body.enabled,
      clearAutostop: body.clearAutostop === true,
      manageEnabled: settings.manageEnabled,
      ...(body.note === undefined ? {} : { note: body.note }),
    },
  });
  if (body.enabled && !settings.manageEnabled) {
    throw new ConflictError(`The page's management is stopped (${settings.manageAutostopReason ?? "?"}): clear the stop to turn it on`, { reason: "page_manage_stopped" });
  }
  return pageManageState(app, page, { kind: "owner", userId: ownerUserId });
}

