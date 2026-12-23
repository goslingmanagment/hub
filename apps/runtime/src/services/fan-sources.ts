import { createHash } from "node:crypto";
import { z } from "zod";

import {
  CLIENT_ACTIVITY_LOST_MINUTES, IN_CONVERSATION_MINUTES, fanSourceAnalysisSchema, fanSourceViewSchema,
  type FanSourceHoldBody, type FanSourceHoldResult,
  type FanSource, type FanSourceBoard, type FanSourceHistory, type FanSourceRow, type FanSourceView,
} from "@agency_hub_core/contracts";
import {
  chatspaceTabPagesOf, latestChatspaceTabReport, listOnlineCandidates, listRecentPageAuthors, writeSourceHold,
  listAllAutomatedTexts, readSourceView, reviewedLinks, sourceMembers, sourceSyncState, sourceTemplateFingerprints,
  storeSourceAnalyses, SYNC_STREAM_POLICY, writeSourceView,
  type Database, type ReviewedLink, type SourceMember,
} from "@agency_hub_core/db";
import { millsToNumber, moscowDayOfMs, sumMills } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { isNarrowPrincipal, requireSessionUser, type AuthPrincipal } from "./auth.ts";
import { autoOpenings, isAutomatedText } from "./automated-texts.ts";
import { serverUserId } from "./chatspace-tab-watch.ts";
import { inConversationOf } from "./client-in-conversation.ts";
import { loadClientSwitches } from "./client-switches.ts";
import { loadEffectiveConfigField } from "./effective-config.ts";
import { ConflictError, ForbiddenError, NotFoundError } from "./errors.ts";
import type { Keep } from "./fan-pulse.ts";
import { automaticReview } from "./fan-source-review.ts";
import { canTake, chatAccount, contactWork, type WorkContext } from "./fan-source-work.ts";
import { isTestPrincipal } from "./sandbox/realm.ts";
import { ledPagesFor, personOfLogin, teamFactsFor, teamPagesFor } from "./teams.ts";

function describe(link: ReviewedLink): FanSource {
  const { binding, title, pageLabel, account } = link;
  return { binding, title, pageLabel, account };
}

/** Direct page access only. A reviewed source can separately grant access to one binding. */
export async function reactivationAccess(app: AppContext, principal: AuthPrincipal) {
  requireSessionUser(principal);
  if (isNarrowPrincipal(principal) || isTestPrincipal(principal)) throw new ForbiddenError("Full live session required");
  const pages = await teamPagesFor(app, principal);
  let scope = pages;
  let reader: { chatter: number } | undefined;
  if (principal.user.role !== "owner") {
    const facts = await teamFactsFor(app, principal);
    const person = personOfLogin(facts, principal.user.id);
    // A view grant or work on another page of the model is not a grant to read these conversations.
    if (principal.user.role === "chatter" && facts.people.some((p) => p.personId === person && !p.test && p.role === "chatter")) {
      reader = { chatter: principal.user.id };
    }
    const working = reader
      ? facts.working.filter((w) => w.personId === person && principal.assignedPageIds.includes(w.pageId)).map((w) => w.pageId) : [];
    const led = await ledPagesFor(app, principal);
    scope = principal.user.role === "content_manager" ? [] : pages?.filter((id) => led.includes(id) || working.includes(id)) ?? [];
  }
  return { user: principal.user.id, scope, reader };
}

async function access(app: AppContext, principal: AuthPrincipal) {
  const { user, scope, reader } = await reactivationAccess(app, principal);
  return { user, links: await reviewedLinks(app.db, scope, reader) };
}

async function resolve(app: AppContext, principal: AuthPrincipal, binding: number) {
  const { links, user } = await access(app, principal);
  const link = links.find((l) => l.binding === binding);
  if (!link) throw new NotFoundError("No such source");
  return { link, user };
}

export async function fanSources(app: AppContext, principal: AuthPrincipal) {
  const { links } = await access(app, principal);
  return { sources: links.map(describe) };
}

const time = (at: string) => new Date(at).getTime();
const personal = (kind: string) => kind === "fan" || kind === "us" || kind === "hi";
const absent = { revision: 0, preferences: { stars: [], seen: {}, notes: {}, lists: [] } };

// Looking up page-wide recurring templates is the expensive part of opening a single conversation.
// Share just these short-lived digests across readers. Access, roster, attributions, messages and
// preferences are always read afresh, including when a second reader is already on this page.
const digests = new WeakMap<Database, Map<number, { until: number; value: Promise<string[]> }>>();
function minuteOf(db: Database, page: number) {
  const cached = digests.get(db) ?? new Map<number, { until: number; value: Promise<string[]> }>();
  const hit = cached.get(page);
  if (hit && hit.until > Date.now()) return hit.value;
  const value = sourceTemplateFingerprints(db, page);
  cached.set(page, { until: Date.now() + 60_000, value });
  digests.set(db, cached);
  void value.catch(() => { if (cached.get(page)?.value === value) cached.delete(page); });
  return value;
}

/**
 * Where a memory of the page's mass templates plugs in, under `sources:templates:<page id>` for about an hour; absent —
 * the minute above. A template decides which messages are evidence, and with them a row's `version`: the list, the hold and
 * the history of one page take the same memory, or a hold would refuse the version its own list has just shown.
 */
export interface SourceKeep { templates?: Keep | undefined }

/** Digests of the page's mass texts sent without an author (`sourceTemplateFingerprints`): the same for every reader. */
export function sourceTemplates(db: Database, page: number, { templates }: SourceKeep = {}): Promise<string[]> {
  return templates ? templates(`sources:templates:${page}`, () => sourceTemplateFingerprints(db, page)) : minuteOf(db, page);
}

async function members(db: Database, link: ReviewedLink, member?: number, keep?: SourceKeep) {
  const [rows, templates] = await Promise.all([
    sourceTemplates(db, link.page, keep).then((frequent) => sourceMembers(db, link, frequent, member)),
    listAllAutomatedTexts(db),
  ]);
  const openings = autoOpenings(templates);
  for (const row of rows) {
    for (const m of row.messages) {
      if (m.kind === "us" && !m.sender && isAutomatedText(m.text.slice(0, 2000), openings)) m.kind = "bulk";
    }
  }
  return rows;
}

// The same fingerprint protects editorial advice and a reader's check mark. An edit, a delayed
// capture, a deletion, attribution or payment changes it. A presence signal or a broadcast does not.
export function evidenceVersion(row: SourceMember) {
  const messages = row.messages.filter((m) => m.kind !== "bulk")
    .map((m) => [m.ref, time(m.at), m.kind, m.sender, m.fingerprint]);
  const periods = row.periods.map((p) => [p.started && time(p.started), p.closed && time(p.closed)]);
  const payments = row.payments.map((p) => [time(p.at), p.netMills, p.tip]);
  return createHash("sha256").update(JSON.stringify([row.id, periods, payments, messages, row.status])).digest("hex").slice(0, 32);
}

export function sourceRow(row: SourceMember, number: number,
  ctx: WorkContext = { now: new Date(), user: 0, candidate: null, others: null }): FanSourceRow {
  const { id, ref, name, handle, status, arrival, next } = row;
  const { started, closed } = row.periods.at(-1) ?? { started: null, closed: null };
  const visible = row.messages.filter((m) => m.kind !== "deleted");
  const conversation = visible.filter((m) => started && time(m.at) >= time(started)
    && (!closed || time(m.at) < time(closed)) && personal(m.kind));
  const outgoing = conversation.filter((m) => m.kind !== "fan");
  const first = outgoing[0];
  const lastOut = outgoing.at(-1);
  const day = moscowDayOfMs(ctx.now.getTime());
  const today = outgoing.filter((m) => moscowDayOfMs(time(m.at)) === day);
  const last = conversation.at(-1);
  const version = evidenceVersion(row);
  // A webhook can advance the conversation before the body reaches the archive. Suppress stale
  // advice but keep the evidence signature intact: the missing message might be a broadcast.
  const latest = row.messages.at(-1);
  const archiveBehind = row.pendingArchive || (!!row.headAt && (!latest || row.headAt.getTime() > time(latest.at))
    && !row.messages.some((m) => m.ref === row.headRef));
  const review = !archiveBehind && row.evidence === version ? fanSourceAnalysisSchema.parse(row.analysis) : null;
  const before = visible.filter((m) => started && time(m.at) < time(started)).length;
  const payments = row.payments.filter((p) => p.netMills > 0).length;
  const waitingSince = !archiveBehind && !closed && last?.kind === "fan"
    ? conversation[conversation.findLastIndex((m) => m.kind !== "fan") + 1]!.at : null;
  const analysis = review ?? automaticReview({ status, started, closed, before, archiveBehind, paid: payments > 0, conversation });
  return {
    id, ref, name, handle, number, started, closed, status, arrival, next, version,
    lastOut: lastOut?.at ?? null, lastSender: lastOut?.sender ?? null, lastHi: lastOut?.kind === "hi",
    personal: outgoing.filter((m) => m.kind === "us").length, today: today.length > 0,
    mineToday: today.some((m) => m.author === ctx.user),
    work: contactWork(row, conversation, version, analysis, archiveBehind, ctx),
    linked: row.linked.toISOString(), online: row.online?.toISOString() ?? null,
    basis: !started ? "unknown" : row.multi ? "multi" : row.prior ? "prior" : "single",
    messages: visible.length, before, waitingSince, archiveBehind,
    incoming: conversation.length - outgoing.length, outgoing: outgoing.length,
    last: last?.at ?? null, lastIn: conversation.findLast((m) => m.kind === "fan")?.at ?? null,
    side: !last ? null : last.kind === "fan" ? "fan" : last.kind === "hi" ? "hi" : "us",
    sender: last?.sender ?? null, firstSender: first?.sender ?? null, firstHi: first?.kind === "hi", firstOut: first?.at ?? null,
    netMills: millsToNumber(sumMills(row.payments.map((p) => p.netMills))),
    payments, lastPaid: row.payments.at(-1)?.at ?? null,
    reviewedAt: row.reviewed?.toISOString() ?? null,
    analysisOrigin: review ? "review" : "automatic",
    analysis,
  };
}

function freshness(stream: "dm_conversations" | "fan_identities", at: Date | null, running: boolean, now: number,
  reconcileMinutes = 0): FanSourceBoard["roster"] {
  const policy = SYNC_STREAM_POLICY[stream];
  // A reconciliation may fall on the first scheduler tick after the configured interval.
  const cadenceSeconds = Math.max(policy.cadenceSeconds, Math.ceil(reconcileMinutes * 60));
  const tolerance = policy.queueDelayThresholdMs + (reconcileMinutes ? policy.cadenceSeconds * 1000 : 0);
  const late = at && now - at.getTime() > cadenceSeconds * 1000 + tolerance;
  return { cadenceSeconds, state: late ? "late" : running ? "waiting" : at ? "ready" : "unknown" };
}

async function chatTarget(app: AppContext, link: ReviewedLink) {
  const id = await serverUserId(app, Date.now());
  if (!id) return null;
  const [report, switches, pages] = await Promise.all([
    latestChatspaceTabReport(app.db, id), loadClientSwitches(app), chatspaceTabPagesOf(app.db, id),
  ]);
  if (!pages.some((p) => p.pageId === link.page && p.pageLabel === link.pageLabel)) return null;
  return chatAccount(link.pageLabel, report, switches.settings.hostBindings, Date.now());
}

async function currentRows(db: Database, link: ReviewedLink, user: number, now: Date, member?: number, keep?: SourceKeep) {
  const records = await members(db, link, member, keep);
  if (!records.length) return [];
  // Reuse «Онлайн»'s cross-channel marks, attempts and presence instead of treating this source as an island.
  const [facts, authors] = await Promise.all([
    listOnlineCandidates(db, { pageId: link.page, platform: "onlyfans", now, fanIds: records.map((r) => r.fanId),
      minutes: 0, onlineRefs: [], limit: records.length }),
    listRecentPageAuthors(db, { pageId: link.page, now, minutes: IN_CONVERSATION_MINUTES, lostMinutes: CLIENT_ACTIVITY_LOST_MINUTES }),
  ]);
  const candidates = new Map(facts.map((r) => [r.fanRef, r]));
  const talking = new Map(inConversationOf(authors, user).map((f) => [f.fanRef, f.chatters.filter((who) => !who.isMe)]));
  let last = records.reduce((n, r) => Math.max(n, r.number ?? 0), 0);
  // Late arrivals can predate visible rows. Their membership ids, unlike subscription dates, only grow.
  const numbers = new Map(records.filter((r) => !r.number).sort((a, b) => a.id - b.id).map((r) => [r.id, ++last]));
  return records.map((r) => {
    const active = talking.get(r.ref);
    const others = active?.length ? { names: active.map((a) => a.name), lastSentAt: new Date(active[0]!.lastSentAt) } : null;
    return sourceRow(r, r.number ?? numbers.get(r.id)!, { user, now, candidate: candidates.get(r.ref) ?? null, others });
  });
}

export async function fanSourceList(app: AppContext, principal: AuthPrincipal, binding: number,
  options: { keep?: SourceKeep } = {}): Promise<FanSourceBoard> {
  const { link, user } = await resolve(app, principal, binding);
  const now = new Date();
  const [rows, view, sync, reconcileMinutes, target] = await Promise.all([
    currentRows(app.db, link, user, now, undefined, options.keep), readSourceView(app.db, binding, user), sourceSyncState(app.db, link),
    loadEffectiveConfigField(app.db, app.config, "ofapiDmReconcileIntervalMinutes"), chatTarget(app, link),
  ]);
  return {
    source: describe(link), asOf: now.toISOString(), walkedAt: sync.complete?.toISOString() ?? null, chatReady: !!target,
    roster: freshness("fan_identities", sync.complete, sync.pending, now.getTime()),
    dialogs: { ...freshness("dm_conversations", sync.conversations, sync.checking, now.getTime(), reconcileMinutes),
      at: sync.conversations?.toISOString() ?? null },
    rows, view: fanSourceViewSchema.parse(view ?? absent),
  };
}

// A turn opens a destination for the reader, never a platform request. Only an observed message
// changes coverage. There is no "sent" transition here and nothing that needs a reaper.
export async function fanSourceHold(app: AppContext, principal: AuthPrincipal, binding: number, member: number,
  input: FanSourceHoldBody, options: { keep?: SourceKeep } = {}): Promise<FanSourceHoldResult> {
  const { user, link } = await resolve(app, principal, binding);
  const now = new Date();
  const [[r], account] = await Promise.all([
    currentRows(app.db, link, user, now, member, options.keep), input.action === "open" ? chatTarget(app, link) : null,
  ]);
  if (!r) throw new NotFoundError("No such member");
  if (r.version !== input.version || r.work.revision !== input.revision || !canTake(r.work, input.action)
    || (input.action === "open" && !account)) throw new ConflictError("Refresh the source and check this chat");
  const until = new Date(Date.now() + (input.action === "open" ? 10 : input.action === "later" ? 120 : 0) * 60_000).toISOString();
  const revision = await writeSourceHold(app.db, link, member, user, { ...input, until });
  if (!revision) throw new ConflictError("This chat is already being handled");
  return { revision, hold: input.action === "release" ? null : { action: input.action, mine: true, by: "Вы", until },
    chat: account ? { account, fan: r.ref } : null };
}

export async function fanSourceHistory(app: AppContext, principal: AuthPrincipal, binding: number, member: number,
  options: { keep?: SourceKeep } = {}): Promise<FanSourceHistory> {
  const { link } = await resolve(app, principal, binding);
  const [row] = await members(app.db, link, member, options.keep);
  if (!row) throw new NotFoundError("No such member");
  return {
    member, version: evidenceVersion(row), payments: row.payments, periods: row.periods,
    messages: row.messages.map(({ ref, at, kind, sender, text, tipText, reply, media, priceMills, tipMills }) => ({
      ref, at, kind, sender, text, tipText: tipText.replace(/^<p>|<\/p>$/gi, ""), reply, media, priceMills, tipMills,
    })),
  };
}

export async function saveFanSourceView(app: AppContext, principal: AuthPrincipal, binding: number, view: FanSourceView) {
  const { user } = await resolve(app, principal, binding);
  const revision = await writeSourceView(app.db, binding, user, view.revision, view.preferences);
  if (!revision) throw new ConflictError("This view was changed in another window");
  return { revision, preferences: view.preferences };
}

// The local analyst supplies stable membership and message references, never transcript bodies.
// An import cannot turn an older snapshot into advice on a conversation that has since changed.
const batchSchema = z.object({
  binding: z.number().int().positive(), page: z.string(), link: z.string(), at: z.number().int().positive(),
  rows: z.array(z.object({
    ref: z.string(), number: z.number().int().positive(), start: z.number().nullable(), closed: z.number().nullable(),
    count: z.number().int().nonnegative(), analysis: fanSourceAnalysisSchema, net: z.number().int(),
    snapshot: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
  }).strict()).min(1).max(5000),
}).strict();

export async function importFanSourceReviews(db: Database, input: unknown, apply: boolean) {
  const batch = batchSchema.parse(input);
  const [link] = await reviewedLinks(db, undefined, { importing: batch.binding });
  if (!link || link.pageLabel !== batch.page || link.link !== batch.link || batch.at * 1000 > Date.now()) {
    throw new Error("Inactive or mismatched traffic link or future cutoff");
  }
  const byFan = new Map((await members(db, link)).map((r) => [r.ref, r]));
  const cutoff = batch.at * 1000 + 999;
  const second = (at: string | null | undefined) => at ? Math.floor(time(at) / 1000) : null;
  const reviews = batch.rows.map((item) => {
    const row = byFan.get(item.ref);
    if (!row || (row.number && row.number !== item.number)) throw new Error(`Unknown or renumbered member ${item.number}`);
    const period = row.periods.at(-1);
    const refs = new Set(row.messages.filter((m) => m.kind !== "deleted" && time(m.at) <= cutoff).map((m) => m.ref));
    const history = row.messages.filter((m) => time(m.at) <= cutoff);
    const snapshot = createHash("sha256").update(JSON.stringify(history.map((m) => [m.ref, m.fingerprint]))).digest("hex");
    const valid = item.snapshot === snapshot && second(period?.started) === item.start && second(period?.closed) === item.closed
      && history.length === item.count
      && !row.messages.some((m) => time(m.at) > cutoff && m.kind !== "bulk")
      && !row.payments.some((p) => time(p.at) > cutoff)
      && millsToNumber(sumMills(row.payments.map((p) => p.netMills))) === item.net
      && item.analysis.evidence.every((e) => refs.has(e.ref));
    return { id: row.id, number: item.number, analysis: item.analysis, version: valid ? evidenceVersion(row) : "historical" };
  });
  if (new Set(reviews.map((r) => r.id)).size !== reviews.length || new Set(reviews.map((r) => r.number)).size !== reviews.length) {
    throw new Error("Duplicate source member or number");
  }
  const written = apply ? await storeSourceAnalyses(db, link.binding, new Date(batch.at * 1000).toISOString(), reviews) : 0;
  return { members: byFan.size, reviewed: reviews.length, current: reviews.filter((r) => r.version !== "historical").length, written };
}
