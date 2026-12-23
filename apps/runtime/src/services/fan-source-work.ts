import type { FanSourceAnalysis, FanSourceHoldBody, FanSourceWork } from "@agency_hub_core/contracts";
import type { ArchivedLine, ChatspaceTabReport, FanReachRow, SourceMember } from "@agency_hub_core/db";

import { CHATSPACE_TAB_SILENCE_MS } from "./chatspace-tab-watch.ts";
import { closedTo, ONLINE_RULES } from "./client-online-rules.ts";
import { contactBoundary } from "./fan-source-review.ts";

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const platformId = /^[1-9]\d{0,29}$/;

// ChatSpace uses the account of the server tab, never the OnlyFans page id or a guessed account.
// A stale tab, a contradictory binding or a second account with that label has no safe destination.
export function chatAccount(label: string, report: Pick<ChatspaceTabReport, "reportedAt" | "accounts" | "socket"> | null, bindings: Readonly<Record<string, string>>, now: number) {
  if (!report || !Number.isFinite(report.reportedAt.getTime()) || report.reportedAt.getTime() < now - CHATSPACE_TAB_SILENCE_MS
    || report.reportedAt.getTime() > now + 60_000) return null;
  if (report.socket && (!report.socket.authed || report.socket.state !== "open")) return null;
  const matches = report.accounts.filter((a) => a.pageLabel === label);
  const account = matches[0]?.hostAccountId;
  if (!account || !platformId.test(account) || matches.length !== 1 || !matches[0]?.covered || matches[0].subscribed === false
    || report.accounts.filter((a) => a.hostAccountId === account).length !== 1) return null;
  const key = `onlymonster:${account}`;
  if (bindings[key] && bindings[key] !== label) return null;
  if (Object.entries(bindings).some(([host, value]) => value === label && host.startsWith("onlymonster:") && key !== host)) return null;
  return account;
}

export function canTake(work: FanSourceWork, action: FanSourceHoldBody["action"]) {
  if (action === "release") return !!work.hold?.mine;
  if (work.hold && (!work.hold.mine || work.hold.action === "later")) return false;
  return work.kind === "first" || work.kind === "reply" || work.kind === "follow";
}

/** The work as nobody in particular has it: whose turn it is by login. */
export type SourceWork = Omit<FanSourceWork, "hold"> & { hold: { action: "open" | "later"; user: number; by: string; until: string } | null };

/** Told before anybody is asked whether they are busy with the fan: there is nobody to write to, or the archive is behind. */
const SETTLED: ReadonlySet<FanSourceWork["reason"]> = new Set(["ended", "unknown", "restricted", "dismissed", "catching_up", "opt_out"]);

/** The work as this login has it: a colleague who is talking to the fan now goes first, their own turn is «mine». `talking` —
 * the newest first. */
export function workFor(work: SourceWork, talking: readonly { user: number; name: string }[], user: number): FanSourceWork {
  const colleagues = talking.filter((who) => who.user !== user).map((who) => who.name);
  if (colleagues.length > 0 && !SETTLED.has(work.reason)) {
    return { kind: "wait", reason: "busy", until: null, colleague: colleagues.join(", "), revision: work.revision, hold: null };
  }
  const { hold } = work;
  return { ...work, hold: hold && { action: hold.action, mine: hold.user === user, by: hold.by, until: hold.until } };
}

/** One disposition per subscriber. The editorial comment never proves a touch or a response. */
export function contactWork(row: SourceMember, conversation: ArchivedLine[], version: string,
  analysis: FanSourceAnalysis, archiveBehind: boolean, ctx: { now: Date; reach: FanReachRow | null; online: Date | null }): SourceWork {
  const { reach, online } = ctx;
  const now = ctx.now.getTime();
  const period = row.periods.at(-1);
  const turn = row.hold;
  // New evidence wakes a deferred chat. Keep a live reader's turn if the fan sends
  // a clarification while that reader is still writing.
  const hold = turn && turn.action !== "release" && turn.version !== null
    && (turn.action === "open" || turn.version === version) && Date.parse(turn.until) > now
    ? { action: turn.action, user: turn.user, by: turn.by, until: turn.until } : null;
  const plan = (kind: FanSourceWork["kind"], reason: FanSourceWork["reason"], until?: number): SourceWork =>
    ({ kind, reason, until: until ? new Date(until).toISOString() : null, colleague: null,
      revision: turn?.revision ?? 0, hold: ["reply", "first", "follow"].includes(kind) ? hold : null });
  if (period?.closed) return plan("closed", "ended");
  if (!period?.started) return plan("stop", "unknown");
  if (!reach || !reach.isSubscriber || !platformId.test(row.ref)) return plan("stop", "restricted");
  const closed = closedTo(reach);
  if (closed === "unreachable" || ["blocked", "unavailable", "restricted", "gone"].includes(row.status ?? "")) return plan("stop", "restricted");
  if (closed === "dismissed") return plan("stop", "dismissed");
  if (archiveBehind) return plan("wait", "catching_up");
  const boundary = contactBoundary(row.messages, conversation);
  if (boundary === "opt_out") return plan("stop", "opt_out");
  if (row.sending || (row.busyUntil && row.busyUntil.getTime() > now)) return plan("wait", "busy");
  if (analysis.group === "lead" || analysis.group === "tech") return plan("check", "handoff");
  if (boundary === "end") return plan("check", "no_request");
  const last = conversation.at(-1);
  const lastIn = conversation.findLast((m) => m.kind === "fan");
  // A manual follow-up in ChatSpace has no «Онлайн» attempt. A second session of
  // outbound messages with no reply gets the same cooldown. Consecutive bubbles
  // of one response are not extra attempts.
  const gap = ONLINE_RULES.wroteRecentlyHours * HOUR;
  const unanswered = conversation.slice(conversation.findLastIndex((m) => m.kind === "fan") + 1);
  const repeated = unanswered.some((m, i) => i > 0 && Date.parse(m.at) - Date.parse(unanswered[i - 1]!.at) >= gap);
  const attempt = Math.max(reach.lastSentAttemptAt?.getTime() ?? 0, repeated && last ? Date.parse(last.at) : 0);
  if (attempt && (!lastIn || Date.parse(lastIn.at) <= attempt) && attempt + ONLINE_RULES.attemptCooldownDays * DAY > now)
    return plan("wait", "attempt", attempt + ONLINE_RULES.attemptCooldownDays * DAY);
  if (last?.kind === "fan") {
    if (analysis.group === "rest" || (analysis.group === "check" && !analysis.rank)) return plan("check", "no_request");
    return plan("reply", "incoming");
  }
  if (analysis.group === "check" && analysis.rank) return plan("check", "review");
  const recent = Math.max(last ? Date.parse(last.at) : 0, reach.lastAttributionAt?.getTime() ?? 0);
  const afterHi = !lastIn && !!last && conversation.every((m) => m.kind === "hi");
  const back = afterHi && online && online.getTime() > recent;
  const until = recent + (back ? gap : ONLINE_RULES.silentDays * DAY);
  if (until > now) return plan("wait", "recent", until);
  if (!last) return plan("first", "no_contact");
  return plan("follow", afterHi ? "after_hi" : "quiet");
}
