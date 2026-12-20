import { createHash } from "node:crypto";
import { z } from "zod";

import {
  fanSourceAnalysisSchema, fanSourceViewSchema,
  type FanSource, type FanSourceBoard, type FanSourceHistory, type FanSourceRow, type FanSourceView,
} from "@agency_hub_core/contracts";
import {
  listAllAutomatedTexts, readSourceView, reviewedLinks, sourceMembers, sourceSyncState, sourceTemplateFingerprints,
  storeSourceAnalyses, SYNC_STREAM_POLICY, writeSourceView,
  type Database, type ReviewedLink, type SourceMember,
} from "@agency_hub_core/db";
import { millsToNumber, sumMills } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { isNarrowPrincipal, requireSessionUser, type AuthPrincipal } from "./auth.ts";
import { autoOpenings, isAutomatedText } from "./automated-texts.ts";
import { loadEffectiveConfigField } from "./effective-config.ts";
import { ConflictError, ForbiddenError, NotFoundError } from "./errors.ts";
import { automaticReview } from "./fan-source-review.ts";
import { isTestPrincipal } from "./sandbox/realm.ts";
import { ledPagesFor, teamPagesFor } from "./teams.ts";

function describe(link: ReviewedLink): FanSource {
  const { binding, title, pageLabel, account } = link;
  return { binding, title, pageLabel, account };
}

async function access(app: AppContext, principal: AuthPrincipal) {
  requireSessionUser(principal);
  if (isNarrowPrincipal(principal) || isTestPrincipal(principal)) throw new ForbiddenError("Full live session required");
  const pages = await teamPagesFor(app, principal);
  const scope = principal.user.role === "owner" ? pages
    : (await ledPagesFor(app, principal)).filter((id) => pages?.includes(id));
  return { user: principal.user.id, links: scope?.length === 0 ? [] : await reviewedLinks(app.db, scope) };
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
function frequentOn(db: Database, page: number) {
  const cached = digests.get(db) ?? new Map<number, { until: number; value: Promise<string[]> }>();
  const hit = cached.get(page);
  if (hit && hit.until > Date.now()) return hit.value;
  const value = sourceTemplateFingerprints(db, page);
  cached.set(page, { until: Date.now() + 60_000, value });
  digests.set(db, cached);
  void value.catch(() => { if (cached.get(page)?.value === value) cached.delete(page); });
  return value;
}

async function members(db: Database, link: ReviewedLink, member?: number) {
  const [rows, templates] = await Promise.all([
    frequentOn(db, link.page).then((frequent) => sourceMembers(db, link, frequent, member)),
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

export function sourceRow(row: SourceMember, number: number): FanSourceRow {
  const { id, ref, name, handle, status, arrival, next } = row;
  const { started, closed } = row.periods.at(-1) ?? { started: null, closed: null };
  const visible = row.messages.filter((m) => m.kind !== "deleted");
  const conversation = visible.filter((m) => started && time(m.at) >= time(started)
    && (!closed || time(m.at) < time(closed)) && personal(m.kind));
  const outgoing = conversation.filter((m) => m.kind !== "fan");
  const first = outgoing[0];
  const last = conversation.at(-1);
  const version = evidenceVersion(row);
  // A webhook can advance the conversation before the body reaches the archive. Suppress stale
  // advice but keep the evidence signature intact: the missing message might be a broadcast.
  const latest = row.messages.at(-1);
  const archiveBehind = !!row.headAt && (!latest || row.headAt.getTime() > time(latest.at))
    && !row.messages.some((m) => m.ref === row.headRef);
  const review = !archiveBehind && row.evidence === version ? fanSourceAnalysisSchema.parse(row.analysis) : null;
  const before = visible.filter((m) => started && time(m.at) < time(started)).length;
  const payments = row.payments.filter((p) => p.netMills > 0).length;
  const waitingSince = !archiveBehind && !closed && last?.kind === "fan"
    ? conversation[conversation.findLastIndex((m) => m.kind !== "fan") + 1]!.at : null;
  return {
    id, ref, name, handle, number, started, closed, status, arrival, next, version,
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
    analysis: review ?? automaticReview({ status, started, closed, before, archiveBehind, paid: payments > 0, conversation }),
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

export async function fanSourceList(app: AppContext, principal: AuthPrincipal, binding: number): Promise<FanSourceBoard> {
  const { link, user } = await resolve(app, principal, binding);
  const asOf = new Date().toISOString();
  const [records, view, sync, reconcileMinutes] = await Promise.all([
    members(app.db, link), readSourceView(app.db, binding, user), sourceSyncState(app.db, link),
    loadEffectiveConfigField(app.db, app.config, "ofapiDmReconcileIntervalMinutes"),
  ]);
  let last = records.reduce((n, r) => Math.max(n, r.number ?? 0), 0);
  // Late arrivals can predate visible rows. Their membership ids, unlike subscription dates, only grow.
  const numbers = new Map(records.filter((r) => !r.number).sort((a, b) => a.id - b.id).map((r) => [r.id, ++last]));
  return {
    source: describe(link), asOf, walkedAt: sync.complete?.toISOString() ?? null,
    roster: freshness("fan_identities", sync.complete, sync.pending, time(asOf)),
    dialogs: { ...freshness("dm_conversations", sync.conversations, sync.checking, time(asOf), reconcileMinutes),
      at: sync.conversations?.toISOString() ?? null },
    rows: records.map((row) => sourceRow(row, row.number ?? numbers.get(row.id)!)),
    view: fanSourceViewSchema.parse(view ?? absent),
  };
}

export async function fanSourceHistory(app: AppContext, principal: AuthPrincipal, binding: number, member: number): Promise<FanSourceHistory> {
  const { link } = await resolve(app, principal, binding);
  const [row] = await members(app.db, link, member);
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
  const [link] = await reviewedLinks(db, undefined, batch.binding);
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
