import {
  admitFanslyWriteCommand,
  autostopPagePublishing,
  autostopPageManage,
  countPageManageWrites,
  countPagePublishingCommandsDue,
  getFanslyWriteCommand,
  getPageChange,
  getPageChangeSet,
  getPageChangeStep,
  getPageChangeStepCommand,
  getPageExternalId,
  getPageManageSettings,
  getSyncAttempt,
  hasEarlierActivePageChange,
  insertPageChangeEvent,
  insertPageChangeStepCommand,
  isTestPage,
  lastPageManageWriteAt,
  lastWrittenPageChangeSteps,
  listPageChangeSteps,
  listPageChangesOfSets,
  openMatter,
  refuseFanslyWriteCommand,
  refuseRestOfPageChangeSet,
  requeueFanslyWriteCommand,
  setPageChangeSetStatus,
  setPageChangeStatus,
  settleFanslyWriteCommand,
  skipPendingPageChangeSteps,
  updatePageChangeStep,
  type Database,
  type FanslyWriteRequestRecord,
  type PageChangeRecord,
  type PageChangeStepRecord,
  type SyncWorkRow,
} from "@agency_hub_core/db";
import { FANSLY_WRITE_BODY_MAX_BYTES, fanslyWritePermission, isFanslyManageWireId, isFanslyWriteSendable, type FanslyManageWireId, type FanslyWireId } from "@agency_hub_core/fansly";
import {
  PAGE_CHANGE_STEP_DONE,
  PAGE_CHANGE_STEP_FINISHED,
  PAGE_MANAGE_LIMITS,
  pageChangeThinkTimeMs,
  pageManageGapMs,
  pageManageInWorkHours,
  type PageChangeStatus,
} from "@agency_hub_core/shared";
import { sql } from "drizzle-orm";

import type { OutcomeDecision } from "../../engine/errors.ts";
import type {
  AdmitInput,
  ApplyInput,
  ApplyResult,
  CaptureOutcomeInput,
  CaptureOutcomeResult,
  ConfirmWriteInput,
  LocalApplyInput,
  OutcomeStep,
  PlanContext,
  RequestPlan,
  ResourceModule,
  StepPlan,
} from "../../engine/resource.ts";
import { nextWriteStep, writeAnswerVerdict, writeOutcomeDecision } from "../publish/commands.ts";
import { describeFanslyCommandRequest } from "../publish/derive.ts";
import { deriveStep, factsOfRead, preReadsOf, readRequestOf, verifyReadsOf, verifyStep, type ManageReadKey, type StepIntent } from "./derive.ts";

// The page actor's changes of a page's face (page management, docs/plans/2026-12-10-page-management):
// `manage.background`, one work row per approved change (its subject is the change's id). Its steps go one at a time,
// one change of the page at a time (the earliest first), each the same way:
//
//   pending ──local: the reads begin──► pre_reading ──the step's reads, fresh, through the page's browser──►
//   local: derive (deriveStep) ──► already_matched | stale | refused, or ──► waiting (params, a think time, a queued
//   command) ──guard, budget, the pause after the page's last write──► the write (one attempt, as every Hub write:
//   admitted with its fingerprint before the send, the browser's own check of its memo at the pause) ──► verifying
//   ──the reads after──► applied, or held (the page does not show it).
//
// Fail closed at every look before a step's write: the global switch (`pageManageEnabled`), the page's own
// (`manage_enabled`), no stop of the page's management or publishing, not a test page, the route verified, the
// page's browser taking management writes. A switch turned off stops the change where it is; a stale read, Fansly's
// refusal or an unknown answer stops its set: nothing more of it is sent, and an unknown one waits for a person.
// A write the page's browser refused as `memo_stale` goes back to its reads, at most three times, then holds.

/** The registry key (registry.ts). */
export const PAGE_MANAGE_KEY = "manage.background";

/** How long a plan waits for its attempt's answer to be applied. */
const AWAIT_MS = 5_000;
/** How soon the reads after a write go (the site's own reads follow its writes at once). */
const VERIFY_AFTER_MS = 3_000;
/** How often a step that waits for its turn, its switch or its browser looks again. */
const RECHECK_MS = 60_000;
/** A command sent back to the queue this many times without leaving holds its step. */
const NOT_SENT_MAX = 5;

const OPEN_STATUSES: readonly PageChangeStatus[] = ["approved", "pre_reading", "waiting_think_time", "writing", "verifying"];

/** A work's subject is its change's id. */
export function pageChangeIdOf(work: Pick<SyncWorkRow, "subject">): number | null {
  return /^[1-9][0-9]{0,17}$/.test(work.subject) ? Number(work.subject) : null;
}

/** What a request of this module carries for its admission and its apply. */
interface StepFacts {
  manage: true;
  changeId: number;
  stepId: number;
  phase: "pre" | "verify" | "write";
  key?: ManageReadKey;
  commandId?: number;
  fingerprint?: string;
  /** The day's ceiling the plan read (the admission counts against it in its transaction). */
  dailyLimit?: number;
  rollback?: boolean;
}

function factsOf(request: RequestPlan): StepFacts | null {
  const facts = request.step as Partial<StepFacts> | undefined;
  return facts?.manage === true && typeof facts.stepId === "number" && typeof facts.changeId === "number" ? (facts as StepFacts) : null;
}

type LocalAction =
  | "start_reads" | "derive" | "reread" | "verify" | "finish_change" | "stop"
  | "requeue" | "settle_unknown" | "refuse_not_sent";

interface LocalDetail {
  manage: true;
  action: LocalAction;
  changeId: number;
  stepId: number | null;
  reason: string;
  attemptId?: number;
}

function local(detail: Omit<LocalDetail, "manage">): Extract<StepPlan, { kind: "local" }> {
  return { kind: "local", reason: `manage_${detail.action}`, detail: { manage: true, ...detail } };
}

function isLocalDetail(value: unknown): value is LocalDetail {
  const detail = value as Partial<LocalDetail> | null;
  return typeof detail === "object" && detail !== null && detail.manage === true && typeof detail.action === "string" && typeof detail.changeId === "number";
}

const isWrite = (spec: FanslyWireId) => isFanslyManageWireId(spec);
const route = (step: PageChangeStepRecord) => step.stepKind as FanslyManageWireId;
const intentOf = (step: PageChangeStepRecord) => ({ route: step.stepKind, ...step.intent }) as StepIntent;

/** The database and the live switches as this module reads them (tests pass their own). */
export interface ManageModuleStore {
  isSendable(spec: FanslyWireId): boolean;
  /** A 0..1 draw for a think time. */
  draw(): number;
}

export const databaseManageStore: ManageModuleStore = {
  isSendable: isFanslyWriteSendable,
  draw: () => Math.random(),
};

/** The guard of a step not yet sent (see the head of the file). */
export type ManageGuardVerdict = { kind: "go" } | { kind: "stop"; reason: string } | { kind: "wait"; reason: string };

export function manageGuard(input: {
  globalEnabled: boolean;
  page: { manageEnabled: boolean; manageAutostopReason: string | null; publishingAutostopReason: string | null };
  testPage: boolean;
  routeVerified: boolean;
  transportManage: boolean;
}): ManageGuardVerdict {
  if (input.testPage) return { kind: "stop", reason: "test_page" };
  if (input.page.manageAutostopReason !== null) return { kind: "stop", reason: `page_stopped:${input.page.manageAutostopReason}` };
  if (input.page.publishingAutostopReason !== null) return { kind: "stop", reason: `page_stopped:${input.page.publishingAutostopReason}` };
  if (!input.globalEnabled) return { kind: "stop", reason: "manage_off" };
  if (!input.page.manageEnabled) return { kind: "stop", reason: "page_manage_off" };
  if (!input.routeVerified) return { kind: "stop", reason: "route_unverified" };
  if (!input.transportManage) return { kind: "wait", reason: "transport_cannot_manage" };
  return { kind: "go" };
}

/** The day's ceiling of a page's management writes: the live setting, never over the code's. */
export function pageManageDailyLimit(configured: number | undefined): number {
  const value = Number.isSafeInteger(configured) && (configured as number) > 0 ? (configured as number) : 0;
  return Math.min(value, PAGE_MANAGE_LIMITS.dailyCeiling);
}

/** Whether one more write fits the rolling day (an undo's own reserve beside it). */
export function pageManageBudgetAllows(counts: { all: number; rollback: number }, limit: number, rollback: boolean): boolean {
  if (limit <= 0) return false;
  if (rollback) return counts.all < limit + PAGE_MANAGE_LIMITS.rollbackReserve;
  return counts.all - counts.rollback < limit && counts.all < limit + PAGE_MANAGE_LIMITS.rollbackReserve;
}

const DAY_MS = 24 * 60 * 60_000;

/** The fresh reads of a step's phase, by key (a pre-read older than `rereadAfterMs` is not fresh). */
function readsOf(step: PageChangeStepRecord, phase: "pre" | "verify", now: Date): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const since = step.readsStartedAt?.getTime() ?? Number.POSITIVE_INFINITY;
  for (const [name, read] of Object.entries(step.reads)) {
    const [readPhase, ...rest] = name.split(":");
    if (readPhase !== phase) continue;
    if (phase === "pre" && (read.atMs < since || now.getTime() - read.atMs > PAGE_MANAGE_LIMITS.rereadAfterMs)) continue;
    out[rest.join(":")] = read.response;
  }
  return out;
}

function oldestPreReadMs(step: PageChangeStepRecord): number | null {
  const times = Object.entries(step.reads).filter(([name]) => name.startsWith("pre:")).map(([, read]) => read.atMs);
  return times.length === 0 ? null : Math.min(...times);
}

async function earlierResults(db: Database, step: PageChangeStepRecord): Promise<Map<number, Record<string, unknown> | null>> {
  const steps = await listPageChangeSteps(db, [step.changeId]);
  return new Map(steps.filter((item) => item.seqNo < step.seqNo).map((item) => [item.seqNo, (item.stepAfter ?? null) as Record<string, unknown> | null]));
}

/** The matter key of a stopped page change: must start with `${kind}:` (`matters_reason_key_check`). */
export function pageChangeMatterKey(status: "unknown" | "held" | "rejected", changeId: number): string {
  return `page_change.${status}:${changeId}`;
}

/** The matter of a change that waits for a person (`page_change.unknown`, `.held`, `.rejected`), in the change's transaction. */
async function openChangeMatter(tx: Database, change: PageChangeRecord, status: "unknown" | "held" | "rejected", reason: string): Promise<void> {
  const label = (await tx.execute<{ label: string }>(sql`select label from pages where id = ${change.pageId}`)).rows[0]?.label ?? `page ${change.pageId}`;
  const what = status === "unknown" ? "не знаем, прошла ли правка" : status === "rejected" ? "Fansly отказал в правке" : "правка остановлена";
  await openMatter(tx, {
    key: pageChangeMatterKey(status, change.id),
    kind: `page_change.${status}`,
    source: "server",
    title: `${label}: ${what} (${change.kind})`.slice(0, 300),
    object: { type: "page_change", id: String(change.id) },
    pageIds: [change.pageId],
    owner: { role: "owner" },
    money: false,
    evidence: { changeId: change.id, setId: change.changeSetId, kind: change.kind, entityKey: change.entityKey, reason, since: new Date().toISOString() },
    link: `/settings/pages/${encodeURIComponent(label)}/manage`,
  }, { door: "system" });
}

/** A change ends short of its goal: its set stops, what was not begun of it is refused. */
async function endChange(tx: Database, change: PageChangeRecord, status: "stale" | "rejected" | "unknown" | "refused" | "held", reason: string): Promise<void> {
  await skipPendingPageChangeSteps(tx, change.id, `change_${status}`);
  await setPageChangeStatus(tx, { id: change.id, status, reason });
  await refuseRestOfPageChangeSet(tx, change.changeSetId, `set_stopped:${status}`);
  const set = await getPageChangeSet(tx, change.changeSetId, { forUpdate: true });
  if (set !== null && (set.status === "approved" || set.status === "running")) {
    await setPageChangeSetStatus(tx, { id: set.id, status: "stopped", reason: `change_${change.id}_${status}:${reason}`.slice(0, 500) });
  }
  await insertPageChangeEvent(tx, {
    setId: change.changeSetId, event: `page_change.${status}`, actorUserId: null, actorAgentKeyId: null, door: "system",
    changes: { changeId: change.id, kind: change.kind, reason: reason.slice(0, 300) },
  });
  if (status === "unknown" || status === "held" || status === "rejected") await openChangeMatter(tx, change, status, reason);
}

/** Every step done: the change is applied; its set too once every change of it is. */
async function finishChange(tx: Database, change: PageChangeRecord): Promise<void> {
  const steps = await listPageChangeSteps(tx, [change.id]);
  const allMatched = steps.every((step) => step.state === "already_matched");
  await setPageChangeStatus(tx, {
    id: change.id,
    status: "applied",
    reason: allMatched ? "already_matched" : null,
    after: { steps: steps.map((step) => ({ seqNo: step.seqNo, route: step.stepKind, state: step.state, after: step.stepAfter ?? null })) },
  });
  const set = await getPageChangeSet(tx, change.changeSetId, { forUpdate: true });
  if (set === null) return;
  const changes = await listPageChangesOfSets(tx, [set.id]);
  if (set.status === "running" || set.status === "approved") {
    if (changes.every((item) => item.id === change.id || item.status === "applied")) {
      await setPageChangeSetStatus(tx, { id: set.id, status: "applied", reason: null });
      await insertPageChangeEvent(tx, { setId: set.id, event: "page_change_set.applied", actorUserId: null, actorAgentKeyId: null, door: "system", changes: { changes: changes.length } });
    }
  }
}

export function fanslyManageModule(store: ManageModuleStore = databaseManageStore): ResourceModule {
  /** Why an admission of a change's write was refused (its transaction rolled back, so this process remembers it):
   *  the next plan stops the change instead of planning the same request lap after lap — or, for the day's budget
   *  taken meanwhile, waits. */
  const refusedAdmissions = new Map<number, string>();
  return {
    async plan(work, ctx: PlanContext): Promise<StepPlan> {
      const changeId = pageChangeIdOf(work);
      if (changeId === null) return { kind: "quarantine", reason: "manage_subject_invalid" };
      const admissionRefused = refusedAdmissions.get(changeId);
      if (admissionRefused !== undefined) {
        refusedAdmissions.delete(changeId);
        if (admissionRefused === "daily_limit") return { kind: "wait", reason: "not_due", until: new Date(ctx.now.getTime() + 15 * 60_000) };
        return local({ action: "stop", changeId, stepId: null, reason: `admission_refused:${admissionRefused}` });
      }
      const change = await getPageChange(ctx.db, changeId);
      if (change === null) return { kind: "done", reason: "manage_change_missing" };
      if (change.pageId !== ctx.pageId) return { kind: "quarantine", reason: "manage_change_of_another_page" };
      if (!OPEN_STATUSES.includes(change.status)) return { kind: "done", reason: `manage_change_${change.status}` };
      const set = await getPageChangeSet(ctx.db, change.changeSetId);
      if (set === null) return { kind: "quarantine", reason: "manage_set_missing" };
      const steps = await listPageChangeSteps(ctx.db, [change.id]);
      const step = steps.find((item) => !PAGE_CHANGE_STEP_FINISHED.includes(item.state)) ?? null;
      const soon = new Date(ctx.now.getTime() + AWAIT_MS);
      const recheck = new Date(ctx.now.getTime() + RECHECK_MS);

      // A step's write in flight decides first (a crash between its admission and its answer included).
      const command = step === null ? null : await getPageChangeStepCommand(ctx.db, step.id);
      if (step !== null && command !== null && command.state === "sending") {
        const attempt = command.attemptId === null ? null : await getSyncAttempt(ctx.db, command.attemptId);
        const next = nextWriteStep(command, attempt);
        switch (next.kind) {
          case "await_apply":
          case "await_attempt":
            return { kind: "wait", reason: "dependency", until: soon };
          case "requeue":
            return local({ action: "requeue", changeId, stepId: step.id, attemptId: command.attemptId!, reason: next.reason });
          case "settle_unknown":
            return local({ action: "settle_unknown", changeId, stepId: step.id, attemptId: command.attemptId!, reason: next.reason });
          case "refuse_not_sent":
            return local({ action: "refuse_not_sent", changeId, stepId: step.id, attemptId: command.attemptId!, reason: next.reason });
          default:
            break;
        }
      }
      if (step === null) return local({ action: "finish_change", changeId, stepId: null, reason: "steps_done" });
      if (step.state === "unknown" || step.state === "held") return local({ action: "stop", changeId, stepId: step.id, reason: `step_${step.state}` });

      // Its reads after the write: reads only, no switch stops them.
      if (step.state === "verifying" || step.state === "sending") {
        if (step.state === "sending") return { kind: "wait", reason: "dependency", until: soon };
        const have = readsOf(step, "verify", ctx.now);
        const wanted = verifyReadsOf(intentOf(step)).find((key) => !(key in have));
        if (wanted === undefined) return local({ action: "verify", changeId, stepId: step.id, reason: "reads_after" });
        const read = readRequestOf(wanted);
        return { kind: "request", request: { spec: read.spec, params: read.params as never, step: { manage: true, changeId, stepId: step.id, phase: "verify", key: wanted } satisfies StepFacts } };
      }

      // A change not begun waits its turn: one change of a page at a time, the earliest first.
      if (change.status === "approved") {
        if (set.status !== "approved" && set.status !== "running") return local({ action: "stop", changeId, stepId: step.id, reason: `set_${set.status}` });
        if (await hasEarlierActivePageChange(ctx.db, ctx.pageId, change.id)) return { kind: "wait", reason: "dependency", until: recheck };
      }

      // Fail closed before every read and write of a step not yet sent.
      const [config, settings, testPage] = await Promise.all([
        ctx.settings === undefined ? Promise.resolve(null) : ctx.settings.read(),
        getPageManageSettings(ctx.db, ctx.pageId),
        isTestPage(ctx.db, ctx.pageId),
      ]);
      const spec = route(step);
      const verdict = manageGuard({
        globalEnabled: config?.pageManageEnabled === true,
        page: settings,
        testPage,
        routeVerified: store.isSendable(spec),
        transportManage: ctx.transportWrites?.(fanslyWritePermission(spec), spec) === true,
      });
      if (verdict.kind === "stop") return local({ action: "stop", changeId, stepId: step.id, reason: verdict.reason });
      if (verdict.kind === "wait") return { kind: "wait", reason: "dependency", until: recheck };

      if (step.state === "pending" || step.readsStartedAt === null) return local({ action: "start_reads", changeId, stepId: step.id, reason: "begin" });

      if (step.state === "pre_reading") {
        const have = readsOf(step, "pre", ctx.now);
        const wanted = preReadsOf(intentOf(step)).find((key) => !(key in have));
        if (wanted === undefined) return local({ action: "derive", changeId, stepId: step.id, reason: "reads_before" });
        const read = readRequestOf(wanted);
        return { kind: "request", request: { spec: read.spec, params: read.params as never, step: { manage: true, changeId, stepId: step.id, phase: "pre", key: wanted } satisfies StepFacts } };
      }

      // waiting: the request derived, its think time, the page's pace.
      const oldest = oldestPreReadMs(step);
      if (oldest === null || ctx.now.getTime() - oldest > PAGE_MANAGE_LIMITS.rereadAfterMs) return local({ action: "reread", changeId, stepId: step.id, reason: "reads_old" });
      if (step.notBefore !== null && ctx.now < step.notBefore) return { kind: "wait", reason: "not_due", until: step.notBefore };
      if (!pageManageInWorkHours(ctx.now)) return { kind: "wait", reason: "not_due", until: new Date(ctx.now.getTime() + 15 * 60_000) };
      const last = await lastPageManageWriteAt(ctx.db, ctx.pageId);
      if (last !== null) {
        const gapUntil = new Date(last.getTime() + pageManageGapMs(step.id));
        if (ctx.now < gapUntil) return { kind: "wait", reason: "not_due", until: gapUntil };
      }
      if (await countPagePublishingCommandsDue(ctx.db, ctx.pageId, new Date(ctx.now.getTime() + PAGE_MANAGE_LIMITS.publishingQuietMs)) > 0) {
        return { kind: "wait", reason: "dependency", until: recheck };
      }
      const dailyLimit = pageManageDailyLimit(config?.pageManageDailyLimit);
      const rollback = set.source === "rollback";
      const counts = await countPageManageWrites(ctx.db, ctx.pageId, new Date(ctx.now.getTime() - DAY_MS));
      if (!pageManageBudgetAllows(counts, dailyLimit, rollback)) return { kind: "wait", reason: "not_due", until: new Date(ctx.now.getTime() + 15 * 60_000) };
      if (command === null || command.state !== "queued" || step.params === null) return local({ action: "reread", changeId, stepId: step.id, reason: "no_queued_command" });
      const described = describeFanslyCommandRequest(spec, step.params);
      if (Buffer.byteLength(described.body, "utf8") > FANSLY_WRITE_BODY_MAX_BYTES) return local({ action: "stop", changeId, stepId: step.id, reason: "body_too_large" });
      return {
        kind: "request",
        request: {
          spec,
          params: step.params as never,
          step: { manage: true, changeId, stepId: step.id, phase: "write", commandId: command.id, fingerprint: described.fingerprint, dailyLimit, rollback } satisfies StepFacts,
        },
      };
    },

    async onAdmit(tx, work, request: RequestPlan, admission: AdmitInput): Promise<void> {
      const facts = factsOf(request);
      if (facts === null) throw new Error("manage: a request not of a page change's step");
      if (facts.phase !== "write") return;
      const fail = (reason: string): never => {
        refusedAdmissions.set(facts.changeId, reason);
        throw new Error(`manage: step ${facts.stepId}'s write is not admitted: ${reason}`);
      };
      const command = facts.commandId === undefined ? null : await getFanslyWriteCommand(tx, facts.commandId, { forUpdate: true });
      if (command === null || command.state !== "queued" || command.pageChangeStepId !== facts.stepId) return fail(`command_${command?.state ?? "missing"}`);
      const step = await getPageChangeStep(tx, facts.stepId, { forUpdate: true });
      if (step === null || step.state !== "waiting" || step.changeId !== facts.changeId || step.params === null) return fail(`step_${step?.state ?? "missing"}`);
      if (route(step) !== request.spec || !isWrite(request.spec)) return fail("route_not_of_step");
      if (!store.isSendable(request.spec)) return fail("route_unverified");
      const described = describeFanslyCommandRequest(request.spec, step.params);
      if (described.fingerprint !== facts.fingerprint || admission.writeFingerprint !== facts.fingerprint) return fail("fingerprint_mismatch");
      // The page's switch row, locked: two admissions of one page count the day in turn.
      await tx.execute(sql`select page_id from page_publishing_settings where page_id = ${command.pageId} for update`);
      const settings = await getPageManageSettings(tx, command.pageId);
      if (!settings.manageEnabled || settings.manageAutostopReason !== null || settings.publishingAutostopReason !== null) return fail("page_manage_off");
      const change = await getPageChange(tx, facts.changeId);
      const set = change === null ? null : await getPageChangeSet(tx, change.changeSetId);
      if (change === null || !OPEN_STATUSES.includes(change.status) || change.approvedDesiredSha256 !== change.desiredSha256) return fail("change_not_approved");
      if (set === null || (set.status !== "approved" && set.status !== "running")) return fail(`set_${set?.status ?? "missing"}`);
      const counts = await countPageManageWrites(tx, command.pageId, new Date(Date.now() - DAY_MS));
      if (!pageManageBudgetAllows(counts, facts.dailyLimit ?? 0, facts.rollback === true)) return fail("daily_limit");
      const record: FanslyWriteRequestRecord = { spec: request.spec, ...described, facts: { pageChangeStepId: step.id, changeId: change.id, setId: set.id, desiredSha256: change.desiredSha256 } };
      if (!await admitFanslyWriteCommand(tx, { id: command.id, attemptId: admission.attemptId, workId: work.id, request: record })) return fail("not_queued");
      await updatePageChangeStep(tx, { id: step.id, state: "sending", from: ["waiting"] });
      await setPageChangeStatus(tx, { id: change.id, status: "writing", reason: null });
      refusedAdmissions.delete(change.id);
    },

    async confirmWrite(db, work, input: ConfirmWriteInput): Promise<string | null> {
      const changeId = pageChangeIdOf(work);
      if (changeId === null) return "manage_subject_invalid";
      const change = await getPageChange(db, changeId);
      if (change === null || change.status !== "writing") return `change_${change?.status ?? "missing"}`;
      const steps = await listPageChangeSteps(db, [change.id]);
      const step = steps.find((item) => item.state === "sending");
      if (step === undefined) return "no_step_sending";
      const command = await getPageChangeStepCommand(db, step.id);
      if (command === null || command.state !== "sending" || command.attemptId !== input.attemptId) return `command_${command?.state ?? "missing"}`;
      if (command.requestFingerprint !== input.writeFingerprint) return "fingerprint_mismatch";
      const [set, settings, enabled, testPage] = await Promise.all([
        getPageChangeSet(db, change.changeSetId),
        getPageManageSettings(db, change.pageId),
        input.settings === undefined ? Promise.resolve(undefined) : input.settings.field("pageManageEnabled"),
        isTestPage(db, change.pageId),
      ]);
      if (set === null || (set.status !== "approved" && set.status !== "running")) return `set_${set?.status ?? "missing"}`;
      if (change.approvedDesiredSha256 !== change.desiredSha256) return "change_not_approved";
      if (testPage) return "test_page";
      if (settings.manageAutostopReason !== null || settings.publishingAutostopReason !== null) return "page_stopped";
      if (!settings.manageEnabled) return "page_manage_off";
      // Fail closed: no live settings, no management.
      if (enabled !== true) return "manage_off";
      if (!store.isSendable(route(step))) return "route_unverified";
      return null;
    },

    unsendable(work, error) {
      const changeId = pageChangeIdOf(work);
      if (changeId === null) return { kind: "quarantine", reason: "manage_subject_invalid" };
      return local({ action: "stop", changeId, stepId: null, reason: `unsendable:${error.reason}` });
    },

    outcome(decision: OutcomeDecision, step: OutcomeStep): OutcomeDecision {
      return isWrite(step.request.spec) ? writeOutcomeDecision(decision) : decision;
    },

    async outcomeInCapture(tx, decision, input: CaptureOutcomeInput): Promise<CaptureOutcomeResult> {
      if (decision.work.action === "apply" || !isWrite(input.step.request.spec)) return { decision };
      const facts = factsOf(input.step.request);
      if (facts === null || facts.phase !== "write" || facts.commandId === undefined) return { decision };
      const command = await getFanslyWriteCommand(tx, facts.commandId, { forUpdate: true });
      if (command === null || command.state !== "sending" || command.attemptId !== input.attemptId) return { decision };
      const verdict = writeAnswerVerdict({
        errorClass: decision.errorClass,
        outcome: input.step.outcome,
        httpStatus: input.step.httpStatus,
        fanslyErrorEnvelope: input.step.fanslyErrorEnvelope,
      });
      if (verdict === null) return { decision };
      if (!await settleFanslyWriteCommand(tx, { id: command.id, attemptId: input.attemptId, to: verdict.to, reason: verdict.reason, httpStatus: input.step.httpStatus, observationId: input.observation?.id ?? null })) return { decision };
      await updatePageChangeStep(tx, { id: facts.stepId, state: verdict.to, reason: verdict.reason });
      const change = await getPageChange(tx, facts.changeId, { forUpdate: true });
      if (change !== null) await endChange(tx, change, verdict.to, verdict.reason);
      // A 401, 403 or 429 to a page's write stops its publishing and its management alike (plan §1.2 item 5).
      if (verdict.autostop !== null) await autostopPagePublishing(tx, input.pageId, verdict.autostop);
      return { decision: { ...decision, work: { action: "close", closeReason: `manage_${verdict.to}`, result: { changeId: facts.changeId, stepId: facts.stepId, state: verdict.to, reason: verdict.reason } } } };
    },

    async apply(tx, input: ApplyInput): Promise<ApplyResult> {
      const facts = factsOf(input.request);
      const again = (at: Date = input.now): ApplyResult => ({ work: { satisfiesRevision: false, nextDueAt: at }, followups: [] });
      if (facts === null) return { work: { satisfiesRevision: true, close: "done", closeReason: "manage_not_a_step" }, followups: [] };
      const step = await getPageChangeStep(tx, facts.stepId, { forUpdate: true });
      if (step === null) return { work: { satisfiesRevision: true, close: "done", closeReason: "manage_step_missing" }, followups: [] };
      if (facts.phase === "write") {
        const command = facts.commandId === undefined ? null : await getFanslyWriteCommand(tx, facts.commandId, { forUpdate: true });
        if (command === null || command.state !== "sending" || command.attemptId !== input.attempt.id) return again();
        // A success envelope proves nothing by itself (the contract §1): the reads after decide.
        await settleFanslyWriteCommand(tx, { id: command.id, attemptId: input.attempt.id, to: "answered", reason: null, result: { answered: true }, httpStatus: input.attempt.httpStatus, observationId: input.observation.id });
        await updatePageChangeStep(tx, { id: step.id, state: "verifying", reason: null, from: ["sending"] });
        await setPageChangeStatus(tx, { id: step.changeId, status: "verifying", reason: null });
        return { ...again(new Date(input.now.getTime() + VERIFY_AFTER_MS)), counters: { manage_written: 1 } };
      }
      const wantState = facts.phase === "pre" ? "pre_reading" : "verifying";
      if (step.state !== wantState || facts.key === undefined) return again();
      const reads = { ...step.reads, [`${facts.phase}:${facts.key}`]: { atMs: input.now.getTime(), observationId: input.observation.id, response: factsOfRead(facts.key, input.response, input.ownRef) } };
      await updatePageChangeStep(tx, { id: step.id, state: step.state, reads, from: [wantState] });
      return again();
    },

    async applyLocal(tx, input: LocalApplyInput): Promise<ApplyResult> {
      const detail = input.plan?.detail;
      const again = (at: Date = input.now): ApplyResult => ({ work: { satisfiesRevision: false, nextDueAt: at }, followups: [] });
      const closed = (reason: string): ApplyResult => ({ work: { satisfiesRevision: true, close: "done", closeReason: reason }, followups: [] });
      const changeId = pageChangeIdOf(input.work);
      if (!isLocalDetail(detail) || changeId === null || detail.changeId !== changeId) return again();
      const change = await getPageChange(tx, changeId, { forUpdate: true });
      if (change === null) return closed("manage_change_missing");
      const step = detail.stepId === null ? null : await getPageChangeStep(tx, detail.stepId, { forUpdate: true });
      const accountId = await getPageExternalId(tx, change.pageId);

      switch (detail.action) {
        case "finish_change": {
          if (!OPEN_STATUSES.includes(change.status)) return closed(`manage_change_${change.status}`);
          const steps = await listPageChangeSteps(tx, [change.id]);
          if (!steps.every((item) => PAGE_CHANGE_STEP_DONE.includes(item.state))) {
            const failed = steps.find((item) => !PAGE_CHANGE_STEP_DONE.includes(item.state))!;
            await endChange(tx, change, failed.state === "stale" ? "stale" : "refused", `step_${failed.state}:${failed.stateReason ?? ""}`);
            return closed("manage_change_stopped");
          }
          await finishChange(tx, change);
          return { ...closed("manage_change_applied"), counters: { manage_change_applied: 1 } };
        }
        case "stop": {
          if (!OPEN_STATUSES.includes(change.status) && change.status !== "unknown" && change.status !== "held") return closed(`manage_change_${change.status}`);
          if (change.status === "unknown" || change.status === "held") return closed(`manage_change_${change.status}`);
          // Nothing of it written yet: refused; a part written: held for a person.
          const steps = await listPageChangeSteps(tx, [change.id]);
          const written = steps.some((item) => item.state === "applied");
          const current = step ?? steps.find((item) => !PAGE_CHANGE_STEP_FINISHED.includes(item.state)) ?? null;
          const command = current === null ? null : await getPageChangeStepCommand(tx, current.id, { forUpdate: true });
          // A write admitted or sent is never stopped here: its answer settles it.
          if (command !== null && command.state === "sending") return again(new Date(input.now.getTime() + AWAIT_MS));
          if (command !== null && command.state === "queued") await refuseFanslyWriteCommand(tx, { id: command.id, reason: detail.reason });
          if (current !== null && !PAGE_CHANGE_STEP_FINISHED.includes(current.state) && current.state !== "held" && current.state !== "unknown") {
            await updatePageChangeStep(tx, { id: current.id, state: written ? "held" : "refused", reason: detail.reason });
          }
          await endChange(tx, change, written || current?.state === "held" ? "held" : "refused", detail.reason);
          return closed(`manage_stopped:${detail.reason}`);
        }
        case "start_reads": {
          if (step === null || (step.state !== "pending" && step.state !== "pre_reading")) return again();
          await updatePageChangeStep(tx, { id: step.id, state: "pre_reading", reads: {}, readsStartedAt: input.now, from: ["pending", "pre_reading"] });
          await setPageChangeStatus(tx, { id: change.id, status: "pre_reading", reason: null });
          const set = await getPageChangeSet(tx, change.changeSetId, { forUpdate: true });
          if (set !== null && set.status === "approved") {
            await setPageChangeSetStatus(tx, { id: set.id, status: "running", reason: null });
          }
          return again();
        }
        case "reread": {
          if (step === null || step.state !== "waiting") return again();
          await updatePageChangeStep(tx, { id: step.id, state: "pre_reading", reads: {}, readsStartedAt: input.now, from: ["waiting"] });
          await setPageChangeStatus(tx, { id: change.id, status: "pre_reading", reason: null });
          return again();
        }
        case "derive": {
          if (step === null || step.state !== "pre_reading") return again();
          if (accountId === null) {
            await endChange(tx, change, "refused", "page_account_unknown");
            return closed("manage_change_refused");
          }
          const derived = deriveStep({ intent: intentOf(step), reads: readsOf(step, "pre", input.now), accountId, earlier: await earlierResults(tx, step) });
          const command = await getPageChangeStepCommand(tx, step.id, { forUpdate: true });
          switch (derived.kind) {
            case "matched": {
              if (command !== null && command.state === "queued") await refuseFanslyWriteCommand(tx, { id: command.id, reason: "already_matched" });
              await updatePageChangeStep(tx, { id: step.id, state: "already_matched", reason: null, stepAfter: derived.after ?? null, from: ["pre_reading"] });
              return again();
            }
            case "stale":
            case "refuse": {
              if (command !== null && command.state === "queued") await refuseFanslyWriteCommand(tx, { id: command.id, reason: derived.reason });
              const to = derived.kind === "stale" ? "stale" : "refused";
              await updatePageChangeStep(tx, { id: step.id, state: to, reason: derived.reason, from: ["pre_reading"] });
              // A step after one written of the same change: the page is half changed — held for a person.
              const written = (await listPageChangeSteps(tx, [change.id])).some((item) => item.state === "applied");
              await endChange(tx, change, written ? "held" : to, derived.reason);
              return closed(`manage_change_${to}`);
            }
            case "write": {
              const notBefore = new Date(input.now.getTime() + pageChangeThinkTimeMs(step.stepKind, store.draw()));
              await updatePageChangeStep(tx, { id: step.id, state: "waiting", params: derived.params as unknown as Record<string, unknown>, stepBefore: derived.liveBefore, notBefore, from: ["pre_reading"] });
              await setPageChangeStatus(tx, { id: change.id, status: "waiting_think_time", reason: null, liveBefore: derived.liveBefore });
              if (command === null || command.state === "refused") {
                const inserted = await insertPageChangeStepCommand(tx, { pageId: change.pageId, stepId: step.id, step: step.stepKind.replace("manage.", "manage_"), notBefore });
                if (inserted === null) return again();
              }
              return again(notBefore);
            }
          }
          return again();
        }
        case "verify": {
          if (step === null || step.state !== "verifying") return again();
          const verdict = verifyStep({ intent: intentOf(step), reads: readsOf(step, "verify", input.now), params: step.params ?? {}, liveBefore: step.stepBefore });
          if (verdict.ok) {
            await updatePageChangeStep(tx, { id: step.id, state: "applied", reason: null, stepAfter: verdict.after, from: ["verifying"] });
            await setPageChangeStatus(tx, { id: change.id, status: "pre_reading", reason: null });
            return { ...again(), counters: { manage_step_applied: 1 } };
          }
          await updatePageChangeStep(tx, { id: step.id, state: "held", reason: `readback:${verdict.reason}`, from: ["verifying"] });
          await endChange(tx, change, "held", `readback:${verdict.reason}`);
          // Two readbacks off in a row on the page: its management stops until the owner looks (plan §4.2).
          const last = await lastWrittenPageChangeSteps(tx, change.pageId, 2);
          if (last.length === 2 && last.every((item) => item.reason?.startsWith("readback:") === true)) await autostopPageManage(tx, change.pageId, "readback_mismatch");
          return closed("manage_change_held");
        }
        case "requeue": {
          if (step === null || detail.attemptId === undefined) return again();
          const command = await getPageChangeStepCommand(tx, step.id, { forUpdate: true });
          if (command === null) return again();
          if (!await requeueFanslyWriteCommand(tx, { id: command.id, attemptId: detail.attemptId, reason: detail.reason })) return again();
          const memoStale = detail.reason.includes("memo_stale");
          const retries = step.memoRetryCount + (memoStale ? 1 : 0);
          if (retries > PAGE_MANAGE_LIMITS.memoRetryMax || command.notSentCount + 1 >= NOT_SENT_MAX) {
            await refuseFanslyWriteCommand(tx, { id: command.id, reason: detail.reason });
            await updatePageChangeStep(tx, { id: step.id, state: "refused", reason: detail.reason });
            const written = (await listPageChangeSteps(tx, [change.id])).some((item) => item.state === "applied");
            await endChange(tx, change, written ? "held" : "refused", detail.reason);
            return closed("manage_change_stopped");
          }
          // Never left: read the page again, derive anew.
          await updatePageChangeStep(tx, { id: step.id, state: "pre_reading", reason: detail.reason, reads: {}, readsStartedAt: input.now, memoRetryCount: Math.min(retries, PAGE_MANAGE_LIMITS.memoRetryMax) });
          await setPageChangeStatus(tx, { id: change.id, status: "pre_reading", reason: null });
          return { ...again(), counters: { manage_not_sent: 1 } };
        }
        case "refuse_not_sent": {
          if (step === null || detail.attemptId === undefined) return again();
          const command = await getPageChangeStepCommand(tx, step.id, { forUpdate: true });
          if (command === null) return again();
          if (!(await requeueFanslyWriteCommand(tx, { id: command.id, attemptId: detail.attemptId, reason: detail.reason }) && await refuseFanslyWriteCommand(tx, { id: command.id, reason: detail.reason }))) return again();
          await updatePageChangeStep(tx, { id: step.id, state: "refused", reason: detail.reason });
          const written = (await listPageChangeSteps(tx, [change.id])).some((item) => item.state === "applied");
          await endChange(tx, change, written ? "held" : "refused", detail.reason);
          return closed("manage_change_refused");
        }
        case "settle_unknown": {
          if (step === null || detail.attemptId === undefined) return again();
          const command = await getPageChangeStepCommand(tx, step.id, { forUpdate: true });
          if (command === null || !await settleFanslyWriteCommand(tx, { id: command.id, attemptId: detail.attemptId, to: "unknown", reason: detail.reason })) return again();
          await updatePageChangeStep(tx, { id: step.id, state: "unknown", reason: detail.reason });
          await endChange(tx, change, "unknown", detail.reason);
          return { ...closed("manage_change_unknown"), counters: { manage_unknown: 1 } };
        }
      }
      return again();
    },
  };
}
