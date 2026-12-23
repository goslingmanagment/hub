import { createHash } from "node:crypto";
import type { FanPulseMetrics, FanPulseRow } from "@agency_hub_core/contracts";
import { fanAccountState, type PulseAccount, type PulsePayment, type PulseTalk } from "@agency_hub_core/db";
import { millsFromDollars, millsToDollarsNumber, millsToNumber, SPENDER_TIERS } from "@agency_hub_core/shared";
import { readContext, type PulseContext } from "./fan-pulse-context.ts";
import { findPulseCue } from "./fan-pulse-cues.ts";
import { breaksRhythm, DAY, dayIndex, HOUR, iso, measurePulse, ms } from "./fan-pulse-metrics.ts";
import { readPulseReview, type PulseAssessment } from "./fan-pulse-review.ts";
import { pulseReminder } from "./fan-pulse-reminder.ts";

export { restarts } from "./fan-pulse-metrics.ts";

const REVIEW = millsToNumber(millsFromDollars(250));
const WHALE = SPENDER_TIERS[0].fromMills;
type Signal = FanPulseRow["signal"];
type Reason = FanPulseRow["reason"];
type WindowKind = FanPulseRow["window"];
type Window = {
  blocked: boolean; behind: boolean; incoming: number; outgoing: number; age: number; median: number | null;
  tip: number; paid: number; support: number; signal: Signal; early: number; now: number; gross: number;
  context: PulseContext; metrics: FanPulseMetrics; restarts: number; answered: number;
  payments: PulsePayment[]; saved: PulseAssessment; dispatch: FanPulseRow["dispatch"];
  fundraiser: FanPulseRow["fundraiser"]; goalTask: boolean;
  reminder: FanPulseRow["reminder"]; atLast: ReturnType<typeof measurePulse>["atLast"];
};

function signal(age: number, median: number | null, early: boolean, metrics: FanPulseMetrics, fresh: boolean): Signal {
  if (breaksRhythm(age, median)) return age >= 14 ? "lost" : "fade";
  if (metrics.payDrop) return "pay";
  if (fresh && age >= 30) return "quiet";
  if (!median && age >= 5 && age < 30 && fresh) return "start";
  if (median && age >= 1 && age <= 21 && (age >= 3 || age >= Math.max(3, median) - 1 || metrics.declining || early)) return "soon";
  if (age > 60) return Number.isFinite(age) ? "archive" : "never";
  return median ? "stable" : "few";
}

function dispatchOf(a: PulseAccount, now: number): FanPulseRow["dispatch"] {
  if (a.dispatched) return "pending";
  if (ms(a.lastTask) <= now - 2 * DAY) return "none";
  if (!a.confirmation || a.confirmation.at > now) return "record";
  return a.confirmation.post ? "post" : "sent";
}

type Decision = {
  lane: FanPulseRow["lane"]; reason: Reason; nextCheck: string | null; window: WindowKind;
  shift: boolean; needsAttention: boolean; weight: number;
};
function decide(lane: Decision["lane"], reason: Reason, weight: number, when = 0, window: WindowKind = null): Decision {
  return { lane, reason, nextCheck: iso(when), window, weight, shift: weight >= 40, needsAttention: weight >= 75 };
}

/** A date opens a manual review only. A renewal followed by an explicit acknowledgement
 * can explain one extra session. Never use a receipt or a queue label as a personal reply. */
function personalWindow(w: Window, subscribed: boolean) {
  const { incoming, outgoing, metrics, median, context: c, paid } = w;
  const last = c.sent.at(-1), previous = c.sent.at(-2);
  const renewal = !!(last && previous && c.sessions === 2 && last[0] - previous[0] >= 6 * HOUR
    && c.thanked && !c.questions.includes(last)
    && w.payments.some(([at, kind]) => kind === "subscription" && at > previous[0] && at < last[0]));
  const strong = metrics.returnGapHours !== null && 3 * w.answered >= 2 * w.restarts;
  const minimum = Math.max(2, median ?? 0) * DAY;
  const regular = w.atLast.contactDays * DAY;
  const period = Math.max(minimum, strong ? Math.min(regular, metrics.returnGapHours! * HOUR) : regular);
  const quiet = Math.max(incoming + period, paid + 2 * DAY, outgoing + 2 * DAY);
  function at(kind: NonNullable<WindowKind>, due: number) {
    return { kind, due, strong, renewal };
  }
  if (renewal) return at("renewal", Math.max(quiet, outgoing + 4 * DAY));
  if (!median && w.atLast.active28 >= 2 && subscribed && !c.questions.length) {
    return at("comeback", Math.max(incoming + 10 * DAY, outgoing + 10 * DAY, paid + 2 * DAY));
  }
  if (c.caution === "promise") return at("promise", Math.max(incoming + minimum, outgoing + 2 * DAY));
  if (c.questions.length) {
    return at("question", Math.max(quiet, outgoing + (c.questions.length > 1 ? 7 : 4) * DAY));
  }
  if (!median || w.atLast.active28 < 4) {
    return at("sparse", Math.max(incoming + Math.max(14 * DAY, regular), outgoing + 14 * DAY, paid + 2 * DAY));
  }
  return at(c.closed && incoming > outgoing ? "closing" : "rhythm", Math.max(quiet, outgoing + 2 * DAY));
}

/** Conflicts determine whether the chat can be approached. New questions and obligations
 * stay visible even when another person has the turn. No decision sends or reserves a DM. */
function decision(a: PulseAccount, w: Window): Decision {
  const { incoming, outgoing, now, paid, tip, age, context: c, dispatch, gross, signal: group } = w;
  const whale = gross >= WHALE;
  const early = !!w.early && w.early <= now;
  const risk = ["fade", "lost", "soon", "pay", "quiet", "start"].includes(group);
  const next = incoming > outgoing && age <= 30;
  const missed = incoming > outgoing && age <= 60 && age > 7 && (c.open || c.substantive && !c.closed);
  const open = next && c.open;
  const pendingTip = tip > now - 7 * DAY && !c.acknowledged;
  const turn = next && !c.closed && (age < 2 || open || c.caution === "attachment");
  const obligation = open || pendingTip || a.custom || ["approval", "complaint", "consent", "promise"].includes(c.caution ?? "");
  const locked = obligation || turn || missed;
  const conflict = (reason: Reason, fallback: number) =>
    decide("check", reason, locked ? 87 : risk && whale ? 46 : fallback);

  if (w.blocked) return decide("archive", "access", 0);
  if (c.hardStop) return decide("hold", "boundary", 8);
  if (w.behind) return conflict("history", 15);
  if (a.reversal) return conflict("chargeback", 20);
  if (a.held || a.queue?.leased) return locked ? conflict("hold", 18) : decide("hold", "hold", 12);
  // A verified campaign can explain a receipt, but it does not answer the fan.
  // All other receipts still require an actual, unique match or manual reconciliation.
  if (dispatch !== "none" && !w.goalTask) {
    const reason = dispatch === "post" ? "post" : dispatch === "sent" ? "confirmed" : "dispatch";
    return locked || (next && incoming > ms(a.lastTask)) ? conflict(reason, 60) : decide("hold", reason, 13);
  }
  if (c.sensitive) return decide("hold", "boundary", 10);
  if (c.caution === "space") return decide("hold", "space", 10);
  if (c.caution === "consent" && !turn) return decide("hold", "boundary", 10);
  if (c.caution === "approval" || c.caution === "complaint" || c.caution === "consent") {
    return decide("check", c.caution, c.caution === "approval" ? 97 : 92);
  }
  if (a.custom) return decide("check", "order", turn ? 95 : 58);
  if (a.elsewhere) return conflict("elsewhere", 18);
  const supported = w.support > now - 30 * DAY;
  if (supported && (turn || pendingTip)) return decide("check", "contribution", 84);
  if (c.caution === "attachment") return decide("check", "attachment", next && age <= 7 ? 84 : 30);
  if (pendingTip) return decide("check", "tip", tip > outgoing ? 93 : 65);
  if (a.queue) return locked || a.queue.mine || !a.queue.by ? conflict("queued", a.queue.mine && risk ? 42 : 22) : decide("hold", "queued", 10);
  if (c.caution === "promise") return decide("check", "promise", 78, 0, "promise");
  if (missed) return decide("check", "missedReply", c.open ? 79 : 66);
  // An explicit day belongs to the fan. It never authorises another approach on its own.
  if (w.reminder && !c.held && !c.reader && !c.unknown && !c.refusal && !c.leftOpen && !c.offer &&
    !supported && c.approaches < 2 && c.questions.length < 2 && !c.sent.some((e) => e[7])
    && (!c.caution || c.caution === "budget") && (!turn || incoming === ms(w.reminder.at) && w.reminder.kind === "request")) {
    const due = ms(w.reminder.due);
    return due <= now ? decide("check", "reminder", 85, due) : decide("wait", "reminder", 23, due);
  }
  const clock = personalWindow(w, a.subscribed);
  // A personal attempt shortly before the archive cutoff can have a review after it.
  const lastActivity = Math.max(incoming, outgoing, paid, ms(w.fundraiser?.at));
  const eligible = !!incoming && (age <= 60 || lastActivity >= now - 30 * DAY && lastActivity - incoming <= 60 * DAY);
  const cooldown = (reason: "budget" | "ourOffer", weight: number) => {
    if (!eligible || c.held || c.reader || c.refusal || c.leftOpen ||
        c.approaches >= 2 || c.unknown || c.sent.some((e) => e[7])) return decide("hold", reason, weight);
    // Review the exchange, never repeat an offer on a timer.
    const due = Math.max(incoming + 14 * DAY, outgoing + 14 * DAY, paid + 7 * DAY);
    return due <= now ? decide("check", reason, 43, due, clock.kind) : decide("hold", reason, weight, due, clock.kind);
  };
  if (c.caution === "budget") {
    // A spending limit is not permission to sell. Only an established conversation
    // with an independent topic and no unanswered approach warrants a manual look.
    if (!turn && whale && risk && age < 21 && w.metrics.active28 >= 4 && c.topic && !c.held
      && !c.ping && !c.unknown && !c.offer && !c.refusal && !c.leftOpen && !c.sent.some((e) => e[7])
      && c.questions.length < 2 && c.sent.length <= 3 && (clock.renewal || c.sessions < 2 && !c.questions.length)
      && paid <= now - 2 * DAY && clock.due <= now) {
      return decide("check", "budgetTopic", 50, clock.due, clock.kind);
    }
    return turn ? decide("check", "budget", 83) : cooldown("budget", 11);
  }
  if (open) return age <= 7 ? decide("answer", "waiting", 99) : decide("check", "oldTurn", 79);
  if (turn) return decide("answer", c.social ? "social" : "newTurn", c.social ? 68 : 82);
  if (next && !c.closed && !c.social) return decide("check", "oldTurn", age <= 7 ? 56 : 33);
  if (c.reader || c.reactionOnly && w.atLast.active28 <= 1) {
    return decide("wait", "reader", 16);
  }
  if (!eligible) {
    return risk && paid > now - 30 * DAY ? decide("check", "review", 28) : decide("archive", "inactive", 2);
  }
  if (c.refusal || c.leftOpen) return decide("hold", "withdrawn", 8);
  if (c.held) return decide("hold", "paused", 12);
  const active = w.metrics.active28 >= 5;
  if (c.approaches >= 2) return decide("hold", "repeat", 12);
  if (c.offer) return cooldown("ourOffer", 9);
  if (c.unknown || c.sent.some((e) => e[7])) return decide("check", "unknown", risk && whale ? 44 : 24);
  if (c.fanPromise && !c.ping && !c.questions.length && c.sessions <= 2 && c.sent.length <= 3) {
    const due = Math.max(incoming + w.atLast.contactDays * DAY, outgoing + 2 * DAY, paid + 2 * DAY);
    return due <= now ? decide("check", "fanPromise", 52, due) : decide("wait", "fanPromise", 16, due);
  }

  // A reply in the conversation plus one later approach is one restart, not two.
  // After that approach the clock can bring the chat back for review only.
  const tried = !clock.renewal && (c.approaches > 0 || c.sessions >= 2 || c.sent.length > 3 || c.questions.length >= 2);
  // Keep the existing early review for established spenders. Compute it even
  // before it is due, so the date shown in Pause is the one the shift will use.
  const personalDue = w.early && clock.kind === "rhythm" && !tried && !c.closed && !c.social && !supported
    ? Math.min(w.early, clock.due) : clock.due;
  const due = Math.max(personalDue, tried ? outgoing + 7 * DAY : 0, paid + (w.atLast.active28 < 5 && !whale ? 7 : 2) * DAY);
  const when = (reason: Reason, weight = 50) => due > now
    ? decide("hold", reason, 14, due, clock.kind) : decide("check", reason, weight, due, clock.kind);
  if (tried) return when("repeat");
  if (supported) {
    if (due > now) return decide("hold", "support", 14, due, clock.kind);
    // A contribution is neither a ban on a normal conversation nor a reason to start one.
    if (!c.acknowledged || incoming <= c.acknowledgedAt || !active || c.questions.length || c.closed) {
      return decide("check", "support", 48, due, clock.kind);
    }
    return decide("personal", "afterSupport", 71, due, clock.kind);
  }
  if (clock.renewal) return when("renewal", 59);
  if (c.questions.length) {
    if (due <= now && !c.caution && c.sessions === 1 && age < 21 &&
        (active || whale && w.metrics.active28 >= 4)) return decide("personal", "followUp", 68, due, clock.kind);
    return when("question", active || clock.strong ? 59 : 44);
  }
  if (c.closed && outgoing - incoming < 6 * HOUR || next && c.social) {
    const reason = c.ending ? "closed" : c.tiny ? "reaction" : "social";
    if (due > now) return decide("wait", reason, 12, due, clock.kind);
    if ((active || whale && risk) && next && !c.ending && c.topic && !c.caution && w.metrics.active28 >= 4
      && age < 21 && w.median && outgoing) return decide("personal", "checkIn", 69, due, clock.kind);
    return decide("check", reason, 45, due, clock.kind);
  }
  if (due > now) {
    const reason = paid > now - 2 * DAY ? "paid" : w.saved?.review.checkpoint && w.saved.review.changed && age < 2
      ? "complete" : clock.kind === "sparse" ? "sparse" : clock.kind === "comeback" ? "returning" : age < 2 ? "recent" : "later";
    return decide("wait", reason, 20, due, clock.kind);
  }
  if (age > 21) return decide("check", "noTopic", 42, due, clock.kind);
  if (clock.kind === "sparse" || clock.kind === "comeback") {
    return decide("check", clock.kind === "sparse" ? "sparse" : "returning", 52, due, clock.kind);
  }
  if (risk && w.saved && !w.saved.review.changed && w.saved.review.expired && w.saved.facts.disposition === "hold") {
    return decide("check", "stale", 45, due, clock.kind);
  }
  if (active || risk) {
    const reason = c.acknowledged ? "confirmedTip" : c.topic ? "topic" : early ? "early" : "rhythm";
    return decide(whale ? "personal" : "return", reason, active ? 72 : whale ? 65 : 57, due, clock.kind);
  }
  return decide("check", "revisit", 44, due, clock.kind);
}

/** A campaign is a contact, not a reply. Give an unanswered invitation a week.
 * Preserve questions from the fan, deadlines and obligations. Never count the campaign as personal. */
function afterFundraiser(w: Window, action: Decision): Decision {
  const post = w.fundraiser;
  if (!post) return action;
  const outreach = action.lane === "personal" || action.lane === "return";
  if (post.similarTask && (outreach || action.lane === "answer")) {
    return decide("check", action.reason, action.weight, ms(action.nextCheck), action.window);
  }
  if (!post.afterDialogue || !action.window || action.reason === "promise" || action.reason === "budgetTopic") return action;
  const due = Math.max(ms(post.at) + 7 * DAY, ms(action.nextCheck));
  if (action.lane === "hold" || action.lane === "wait") return { ...action, nextCheck: iso(due) };
  return due > w.now ? decide("wait", "fundraiser", 19, due, action.window)
    : decide("check", "fundraiser", 48, due, action.window);
}

/** A team date schedules a check, never permission to write. A new question or a
 * stronger warning wins. An unanswered reminder stays on the team until reviewed. */
function teamCheck(due: number, w: Window, action: Decision): Decision {
  if (!due || w.blocked || action.lane === "answer" || action.needsAttention) return action;
  if (action.reason === "reminder" && ms(action.nextCheck) <= due) return action;
  const caution = action.lane === "check" && !action.window || action.lane === "hold" && !action.nextCheck
    || w.context.caution || w.fundraiser?.afterDialogue || action.reason === "ourOffer" || action.reason === "repeat";
  if (due <= w.now) return decide("check", caution ? action.reason : "teamDate", 83, due);
  if (caution && action.lane === "check") return action;
  return decide("wait", caution ? action.reason : "teamDate", 22, due);
}

/** Ordering within a shift, not a probability. Unanswered obligations precede optional check-ins. */
function priority(a: PulseAccount, w: Window, weight: number, returned: boolean) {
  const { metrics: m, age, context: c, gross, incoming, outgoing, now } = w;
  const activity = 4 * Math.log2(1 + m.days) + Math.log2(1 + m.active28)
    + 0.5 * Math.log2(1 + millsToDollarsNumber(m.spend30Mills) / 25) - 1.5 * Math.log2(Math.max(1, (incoming ? age : 90) / 2))
    - (c.questions.length ? 6 : 0) - (outgoing - incoming > 12 * HOUR ? 6 : 0) - (c.ping ? 3 : 0);
  const recent = ms(a.seen) <= now && ms(a.seen) > now - 10 * 60_000;
  const pending = m.pendingSince && m.usualReplyMinutes && now - ms(m.pendingSince) > m.usualReplyMinutes * 60_000;
  const boost = (gross >= WHALE ? 40 : gross >= REVIEW ? 20 : 0) + (recent ? 18 : 0)
    + (pending ? 20 : 0) + (returned ? 16 : 0) + (m.declining ? 8 : 0) + (a.queue?.mine ? 6 : 0);
  return Math.max(0, Math.round(weight * 10 + boost + activity));
}

export function pulseRow(a: PulseAccount, talk: PulseTalk | undefined, now: number): FanPulseRow {
  const { member, ref, name, handle, queue, subscribed } = a;
  const events = (talk?.events ?? []).filter(([at]) => at <= now);
  const inputs = events.filter((e) => e[1] === "in").map((e) => e[0]);
  const incoming = inputs.at(-1) ?? (talk?.partial ? 0 : ms(a.olderIn));
  const last = events.findLast((e) => e[1] === "out");
  const outgoing = last?.[0] ?? 0;
  const byMe = events.findLast((e) => e[1] === "out" && e[9] && e[0] > now - 30 * DAY);
  const age = incoming ? (now - incoming) / DAY : Infinity;
  const tip = Math.max(ms(a.lastTip), events.findLast((e) => e[1] === "tip")?.[0] ?? 0);
  const paid = Math.max(ms(a.lastPaid), tip), task = ms(a.lastTask);
  const gross = millsToNumber(a.gross);
  const important = gross >= REVIEW;
  const state = fanAccountState(a);
  const account = a.legacy ? "legacy" : state?.state ?? "unknown";
  const hasChat = !!a.conversation;
  const blocked = account !== "seen" || !hasChat || a.visible !== true || a.unavailable
    || (a.platform === "onlyfans" && a.accountContactability !== "contactable");
  const partial = !!talk?.partial;
  // A known hole before a later complete exchange cannot change who spoke first this week.
  // Never infer a fresh turn through an undated hole or one that overlaps the current exchange.
  const oldest = events[0]?.[0] ?? now;
  const floor = Math.min(incoming, outgoing);
  const recentTurn = incoming > outgoing && age <= 2 && outgoing > oldest;
  const holes = a.missingTimes ?? [];
  const behind = a.incomplete || a.history !== "complete" || (!talk && ms(a.head) > now - 175 * DAY)
    || holes.some((at) => at === null || at >= (recentTurn ? outgoing : Math.min(floor, now - 21 * DAY)))
    || (partial && (!incoming || !outgoing || !recentTurn && oldest > now - 21 * DAY))
    || (ms(a.head) > ms(talk?.last) && ms(a.head) > now - 175 * DAY)
    || events.some((e) => e[5] && e[0] >= Math.min(incoming, outgoing))
    || (talk?.events.at(-1)?.[0] ?? 0) > now;
  const dispatch = dispatchOf(a, now);
  const receipt = dispatch === "sent" || dispatch === "post" ? a.confirmation : null;
  const post = events.findLast((e) => e[1] === "fundraiser" && !e[5]);
  // The 48-hour task list expiring is not new evidence. If nothing personal has
  // happened since an edited campaign, its mismatch still warrants a manual look.
  const afterDialogue = !!post && post[0] > Math.max(incoming, outgoing);
  const fundraiser = post ? {
    at: new Date(post[0]).toISOString(), by: post[2], afterDialogue,
    similarTask: (dispatch === "record" || dispatch === "none" && afterDialogue)
      && ms(a.similarPostAt) === post[0] && Math.abs(task - post[0]) <= 60_000,
  } : null;
  const goalTask = !!fundraiser && (fundraiser.similarTask || dispatch === "post" && events.some((e) =>
    e[1] === "fundraiser" && !e[5] && e[0] === receipt?.at));
  const saved = readPulseReview(a.assessment, events, now, {
    incoming, outgoing, paid, task: Math.max(task, post?.[0] ?? 0), tip, behind, blocked, partial, holes,
  });
  const context = readContext(events, talk?.incoming ?? [], incoming, outgoing, tip, now, saved);
  const measured = measurePulse(a, events, inputs, now, partial, !!context.questions.length);
  const { gaps, median, metrics, support, payMedian, restarts, answered } = measured;
  // A chat tip can precede its financial record. Don't borrow the amount of an older payment.
  if (tip > ms(a.lastTip) + 60_000) metrics.lastTipMills = null;
  const early = important && !blocked && median && age <= 60
    ? Math.max(incoming + Math.max(2, Math.ceil(median)) * DAY, outgoing + 2 * DAY) : 0;
  const group = blocked ? "missing" : signal(age, median, !!early && early <= now, metrics, paid > now - 30 * DAY || (age >= 30 && subscribed));
  const daily = new Array<number>(14).fill(0);
  for (const t of inputs) {
    const index = 13 - (dayIndex(now) - dayIndex(t));
    if (index >= 0 && index < daily.length) daily[index]!++;
  }
  const recent = inputs.findIndex((t) => t >= now - 2 * DAY);
  const recentReturn = recent > 0 && inputs[recent]! - inputs[recent - 1]! >= 7 * DAY;
  const w: Window = {
    ...measured, context, blocked, behind, incoming, outgoing, now, age, gross, early, paid, tip, signal: group, saved, dispatch,
    fundraiser, goalTask, reminder: !blocked && !behind && age <= 45 ? pulseReminder(events, now, ms(metrics.lastPurchase)) : null,
  };
  const teamDue = a.teamDate?.schedule ? Date.parse(a.teamDate.schedule.day + "T00:00:00+03:00") : 0;
  const result = teamCheck(teamDue, w, afterFundraiser(w, decision(a, w)));
  // Keep the full dated backlog in Review. Give each ordinary check a week on shift.
  // A missed reply, a requested day and a live conversation never age out this way.
  if (result.lane === "check" && result.window && result.reason !== "promise" && result.nextCheck
    && ms(result.nextCheck) < now - 7 * DAY && metrics.active28 < 5 && answered < 2 && gross < WHALE) {
    result.shift = false;
    result.weight = 32;
  }
  const { weight, ...action } = result;
  const optional = action.lane === "personal" || action.lane === "return";
  const cue = optional && !context.caution && !context.held
    ? findPulseCue(events, now) : null;
  if (action.reason === "followUp" && !cue && !context.topic) {
    action.lane = "check";
    action.reason = "question";
  }
  const verifiedTopic = !!saved && !saved.review.changed && !saved.review.expired && !saved.facts.guarded
    && !!outgoing && !partial && (action.lane === "personal" && saved.facts.kind === "topic" && saved.facts.checkpoint?.outcome === "care"
      && personalWindow(w, subscribed).due <= now && tip <= now - 7 * DAY
      || action.lane === "return" && saved.facts.kind === "return" && saved.facts.disposition === "back"
        && incoming + metrics.contactDays * DAY <= now);
  const reminder = action.reason === "reminder" ? w.reminder : null;
  const reconnect = optional && !context.held && !context.caution && !fundraiser?.afterDialogue && (!!cue || verifiedTopic);
  // A mass send or the clock ticking cannot unmark a reviewed chat. A new personal message,
  // edited tail, payment, task, restriction or expired deadline can.
  const version = createHash("sha256").update(JSON.stringify([
    member, gross, account, incoming, outgoing, paid, tip, task, queue, group, action, saved?.review, support,
    events.filter((e) => e[1] !== "bulk").slice(-20), gaps, context.caution, context.sessions, context.acknowledged,
    a.reversal, a.custom, a.held, a.elsewhere, dispatch, a.confirmation, fundraiser, behind, context.hardStop, cue, reconnect, reminder, a.teamDate,
    // Even when the same urgent answer still leads, a new due date must outlive a local reading mark.
    teamDue > 0 && teamDue <= now,
  ])).digest("hex").slice(0, 20);
  return {
    member, ref, name, handle, conversation: a.conversation, verifiedTopic, version, queue, subscribed, account, seenAt: iso(ms(a.seen)), checkedAt: state?.checkedAt ?? null,
    rank: a.legacy ? null : a.rank, grossMills: gross, hasChat, partial: partial || holes.length > 0,
    lastIn: iso(incoming), lastOut: iso(outgoing), author: last?.[2] ?? null, lastPaid: iso(ms(a.lastPaid)),
    lastTaskAt: iso(task), lastTip: iso(tip), lastQuestion: iso(context.questions.at(-1)?.[0] ?? 0),
    daily, gaps, median, payMedian, recentReturn, attempts: context.sessions, restarts, answered, metrics,
    personalMessages: context.sent.length, personalQuestions: context.questions.length,
    review: saved?.review ?? null, lastByMe: iso(byMe?.[0] ?? 0), dispatch, dispatchedAt: iso(receipt?.at ?? 0),
    dispatchedBy: receipt?.by ?? null, supportAt: iso(support), acknowledged: context.acknowledged,
    acknowledgedAt: iso(context.acknowledgedAt), tipReplyAt: iso(context.tipReplyAt),
    topic: cue?.topic ?? context.topic, topicAt: iso(cue?.topicAt ?? context.topicAt), cue: cue?.cue ?? null, fundraiser,
    caution: context.caution, priority: priority(a, w, weight + (reconnect ? 5 : 0), recentReturn), reconnect, reminder, teamDate: a.teamDate ?? null,
    signal: group, important, reviewAt: iso(early), ...action,
  };
}
