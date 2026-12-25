import { createHash } from "node:crypto";
import type { FanPulseMetrics, FanPulseRow } from "@agency_hub_core/contracts";
import { fanAccountState, type PulseAccount, type PulseEvent, type PulseMember, type PulsePayment, type PulseTalk } from "@agency_hub_core/db";
import { millsFromDollars, millsToDollarsNumber, millsToNumber, pulseTaskState, SPENDER_TIERS } from "@agency_hub_core/shared";
import { readContext, type PulseContext } from "./fan-pulse-context.ts";
import { findPulseCue } from "./fan-pulse-cues.ts";
import { contactClock, contactStatus, type ContactClock } from "./fan-pulse-contact.ts";
import { DAY, dayIndex, HOUR, iso, measurePulse, ms } from "./fan-pulse-metrics.ts";
import { readPulseReview, type PulseAssessment } from "./fan-pulse-review.ts";
import { pulseReminder } from "./fan-pulse-reminder.ts";

export { restarts } from "./fan-pulse-metrics.ts";

const REVIEW = millsToNumber(millsFromDollars(250));
const WHALE = SPENDER_TIERS[0].fromMills;
type Signal = FanPulseRow["signal"];
type Reason = FanPulseRow["reason"];
type WindowKind = FanPulseRow["window"];
/** The chat as it was read, the same for everybody. */
type Reading = {
  blocked: boolean; behind: boolean; partial: boolean; tailOnly: boolean; incoming: number; outgoing: number; age: number; median: number | null;
  tip: number; paid: number; support: number; now: number; gross: number;
  context: PulseContext; metrics: FanPulseMetrics; restarts: number; answered: number;
  payments: PulsePayment[]; gaps: number[]; saved: PulseAssessment; dispatch: FanPulseRow["dispatch"];
  fundraiser: FanPulseRow["fundraiser"]; goalTask: boolean;
  reminder: FanPulseRow["reminder"]; atLast: ReturnType<typeof measurePulse>["atLast"];
};
/** The same to one reader: the pause counts from the team's last message, on the pages open to them too. */
type Window = Reading & {
  clock: ContactClock; contact: FanPulseRow["contact"]; otherContact: FanPulseRow["otherContact"]; teamPause: boolean;
};

/** Who of the standings is a fan at all: not a page of the agency, not a winner of prizes alone, and somebody who paid. */
export const isPulseFan = (m: Pick<PulseMember, "service" | "award" | "gross">) => !m.service && !m.award && millsToNumber(m.gross) > 0;

function signal(w: Window, contact: FanPulseRow["contact"]): Signal {
  if (w.blocked) return "missing";
  if (contact?.stage === "watch") return "soon";
  if (contact?.stage === "priority") return w.age >= 14 ? "lost" : "fade";
  if (contact?.stage === "due") {
    if (w.metrics.payDrop) return "pay";
    if (contact.group === "new") return "start";
    return w.incoming ? "lost" : "quiet";
  }
  if (w.age > 60) return w.incoming ? "archive" : "never";
  return w.median ? "stable" : "few";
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

/** The reason can inform the review, but cannot pull it forward or make a quiet fan disappear. */
function windowKind(w: Window): NonNullable<WindowKind> {
  const { incoming, outgoing, context: c } = w;
  const last = c.sent.at(-1), previous = c.sent.at(-2);
  if (last && previous && c.sessions === 2 && last[0] - previous[0] >= 6 * HOUR
    && c.thanked && !c.questions.includes(last)
    && w.payments.some(([at, kind]) => kind === "subscription" && at > previous[0] && at < last[0])) return "renewal";
  if (c.questions.length) return "question";
  if (w.clock.group === "rare") return "sparse";
  return c.closed && incoming > outgoing ? "closing" : "rhythm";
}

/** Conflicts determine whether the chat can be approached. New questions and obligations
 * stay visible even when another person has the turn. No decision sends or reserves a DM. */
function decision(a: PulseAccount, w: Window): Decision {
  const { incoming, outgoing, now, tip, age, context: c, dispatch, gross, clock, contact } = w;
  const whale = gross >= WHALE;
  const risk = !w.teamPause && !!contact && contact.stage !== "waiting" && contact.stage !== "backlog";
  const next = incoming > outgoing && age <= 30;
  const missed = incoming > outgoing && age <= 60 && age > 7 && (c.open || c.substantive && !c.closed);
  const open = next && c.open;
  const pendingTip = tip > now - 7 * DAY && !c.acknowledged;
  const shortReply = next && age <= 7 && c.answeredQuestion && !c.caution && !c.held && !c.reader && !c.refusal
    && !w.teamPause && !w.otherContact && !w.fundraiser?.afterDialogue;
  const turn = shortReply || next && !c.closed && (age < 2 || open || c.caution === "attachment");
  const obligation = open || pendingTip || a.custom || ["approval", "complaint", "consent", "promise"].includes(c.caution ?? "");
  const locked = obligation || turn || missed;
  const conflict = (reason: Reason, fallback: number) =>
    decide("check", reason, locked ? 87 : risk && whale ? 46 : fallback);

  if (w.blocked) return decide("archive", "access", 0);
  if (c.hardStop) return decide("hold", "boundary", 8);
  if (w.behind && (!w.tailOnly || locked)) return conflict("history", 15);
  if (a.reversal) return conflict("chargeback", 20);
  if (a.held || a.queue?.leased) return locked ? conflict("hold", 18) : decide("hold", "hold", 12);
  // A verified campaign can explain a receipt, but it does not answer the fan.
  // All other receipts still require an actual, unique match or manual reconciliation.
  if (dispatch !== "none" && !w.goalTask) {
    const reason = dispatch === "post" ? "post" : dispatch === "sent" ? "confirmed" : "dispatch";
    if (locked || (next && incoming > ms(a.lastTask))) return conflict(reason, 60);
    return decide("hold", reason, 13);
  }
  if (c.sensitive) return decide("hold", "boundary", 10);
  if (c.caution === "space") return decide("hold", "space", 10);
  if (c.caution === "consent" && !turn) return decide("hold", "boundary", 10);
  if (c.caution === "approval" || c.caution === "complaint" || c.caution === "consent") {
    return decide("check", c.caution, c.caution === "approval" ? 97 : 92);
  }
  if (a.custom) return decide("check", "order", turn ? 95 : 58);
  // A recent sibling activity can call for a manual check. It cannot accelerate
  // a known cooldown here, or clear a conflicting fan turn on its own.
  const cooling = contact?.stage === "waiting" && (w.otherContact || outgoing > incoming);
  if (a.elsewhere && (locked || !cooling || w.reminder)) return conflict("elsewhere", 18);
  const supported = w.support > now - 30 * DAY;
  // Thanks belongs to the latest tip only. If that was the contribution and the fan has since
  // spoken again, assess the new turn normally. Keep the contribution as context on the card.
  const resumed = tip === w.support && c.acknowledgedAt > tip && incoming > c.acknowledgedAt
    && !c.held && !c.reader && !w.teamPause && !w.otherContact && !w.fundraiser?.afterDialogue;
  if (supported && (pendingTip || turn && !resumed)) return decide("check", "contribution", 84);
  if (c.caution === "attachment") return decide("check", "attachment", next && age <= 7 ? 84 : 30);
  if (pendingTip) return decide("check", "tip", tip > outgoing ? 93 : 65);
  if (a.queue) {
    if (locked) return conflict("queued", 87);
    if (w.teamPause || pulseTaskState(a.queue.timing, now) !== "ready") return decide("hold", "queued", 10);
    return a.queue.mine || !a.queue.by ? conflict("queued", a.queue.mine && risk ? 42 : 22) : decide("hold", "queued", 10);
  }
  if (c.caution === "promise") return decide("check", "promise", 78, 0, "promise");
  if (missed) return decide("check", "missedReply", c.open ? 79 : 66);
  // An explicit day belongs to the fan. It never authorises another approach on its own.
  if (w.reminder && !c.held && !c.reader && !c.unknown && !c.refusal && !c.leftOpen && !c.offer &&
    !supported && c.approaches < 2 && c.questions.length < 2 && !c.sent.some((e) => e[7])
    && (!c.caution || c.caution === "budget") && (!turn || incoming === ms(w.reminder.at) && w.reminder.kind === "request")) {
    const due = ms(w.reminder.due);
    return due <= now ? decide("check", "reminder", 85, due) : decide("wait", "reminder", 23, due);
  }
  if (turn && c.caution === "budget") return decide("check", "budget", 83);
  if (open) return age <= 7 ? decide("answer", "waiting", 99) : decide("check", "oldTurn", 79);
  if (shortReply) return decide("check", "reaction", 78);
  if (turn) return decide("answer", c.social ? "social" : "newTurn", c.social ? 68 : 82);
  if (c.held) return decide("hold", "paused", 12);
  // A personal send outside this reader's scope can only suppress an optional check. Never expose a hidden
  // page, person, timestamp, derived due date or attempt count. Questions and obligations above still win.
  if (w.teamPause) return decide("hold", "hold", 12);
  if (!contact) return decide("check", "history", 15);

  const { due } = clock;
  const kind = windowKind(w);
  const active = clock.group === "active";
  const waiting = contact.stage === "waiting";
  const review = (reason: Reason, weight = 48) => waiting
    ? decide("hold", reason, 14, due, kind) : decide("check", reason, weight, due, kind);
  // An unproven prefix is never a basis for a direct approach. Use a confirmed head
  // only to schedule a manual archive check, keeping the partial status visible.
  if (w.tailOnly) return review("history");
  if (c.refusal || c.leftOpen || c.caution === "budget" || c.offer) {
    // The team declining one request closes that subject, not every future review of this chat.
    // A fan's stop or request for space and a manual hold have all been honoured above.
    const reason = c.refusal || c.leftOpen ? "withdrawn" : c.caution === "budget" ? "budget" : "ourOffer";
    const when = c.offer || c.caution === "budget" ? Math.max(due, clock.since + 14 * DAY) : due;
    return when > now ? decide("hold", reason, 11, when, kind) : decide("check", reason, 43, when, kind);
  }
  if ((w.otherContact || a.elsewhere) && waiting) return review("elsewhere");
  if (c.reader || c.reactionOnly && w.atLast.active28 <= 1) {
    return waiting ? decide("wait", "reader", 16, due, kind) : review("reader");
  }
  if (c.fanPromise && !clock.attempts) {
    return waiting ? decide("wait", "fanPromise", 16, due, kind) : review("fanPromise");
  }
  if (kind === "renewal") return review("renewal");
  if (supported) {
    if (waiting || !c.acknowledged || incoming <= c.acknowledgedAt || !active || c.questions.length || c.closed || clock.attempts) {
      return review("support");
    }
    return decide("personal", "afterSupport", 71, due, kind);
  }
  if (c.unknown || c.sent.some((e) => e[7])) return review("unknown");
  if (clock.attempts || c.questions.length >= 2 || c.sessions >= 2 || c.sent.length > 3) return review("repeat");
  if (c.questions.length) {
    if (!waiting && !c.caution && c.sessions === 1 && age < 21 && active) {
      return decide("personal", "followUp", 68, due, kind);
    }
    return review("question");
  }
  if (waiting) return decide("wait", active ? "later" : clock.group === "new" ? "paid" : "sparse", 20, due, kind);
  if (contact.stage === "backlog" || !incoming || age > 21) return review("noTopic");
  if (next && !c.closed && !c.social) return review("oldTurn", 56);
  if (c.closed && outgoing - incoming < 6 * HOUR || next && c.social) {
    if (active && next && !c.ending && !c.caution && outgoing) return decide("personal", "checkIn", 60, due, kind);
    return review(c.ending ? "closed" : c.tiny ? "reaction" : "social");
  }
  if (w.saved && !w.saved.review.changed && w.saved.review.expired && w.saved.facts.disposition === "hold") return review("stale");
  return decide(whale ? "personal" : "return", c.acknowledged ? "confirmedTip" : c.topic ? "topic" : "rhythm", 56, due, kind);
}

/** A chatter may replace the draft. The archive still dates the contact, independently of whether that
 * message fulfilled the task. Borrow only a future pause from the chat, never a receipt or a call to act. */
function decisionWithContactDate(a: PulseAccount, w: Window): Decision {
  const action = decision(a, w);
  if (action.lane !== "hold" || !(action.reason === "confirmed" || action.reason === "dispatch" && w.dispatch === "record")
    || w.contact?.stage !== "waiting" || w.fundraiser?.afterDialogue || w.teamPause) return action;
  const last = w.context.sent.at(-1);
  if (!last || last[0] !== w.outgoing || last[0] < ms(a.lastTask) - 60_000) return action;
  if (typeof last[9] !== "number" && !(w.dispatch === "sent" && a.confirmation?.at === last[0])) return action;
  const pause = decision(a, { ...w, dispatch: "none" });
  if ((pause.lane !== "wait" && pause.lane !== "hold") || !pause.window || ms(pause.nextCheck) <= w.now) return action;
  return { ...action, nextCheck: pause.nextCheck, window: pause.window };
}

/** A campaign is a contact, not a reply. Give an unanswered invitation a week.
 * Preserve questions from the fan, deadlines and obligations. Never count the campaign as personal. */
function afterFundraiser(w: Window, action: Decision): Decision {
  const post = w.fundraiser;
  if (!post) return action;
  const outreach = action.lane === "personal" || action.lane === "return";
  if (post.similarTask && action.window && action.reason !== "promise") {
    return decide("check", "dispatch", 60);
  }
  if (post.similarTask && (outreach || action.lane === "answer")) {
    return decide("check", action.reason, action.weight, ms(action.nextCheck), action.window);
  }
  if (!post.afterDialogue || !action.window || action.reason === "promise" || action.reason === "budgetTopic") return action;
  const due = Math.max(ms(post.at) + 7 * DAY, ms(action.nextCheck));
  if (action.reason === "withdrawn") {
    return due > w.now ? decide("hold", action.reason, 11, due, action.window)
      : decide("check", action.reason, 43, due, action.window);
  }
  if ((action.lane === "hold" || action.lane === "wait") &&
    (due === ms(action.nextCheck) || ["reader", "fanPromise", "budget", "ourOffer", "support"].includes(action.reason))) {
    return { ...action, nextCheck: iso(due) };
  }
  return due > w.now ? decide("wait", "fundraiser", 19, due, action.window)
    : decide("check", "fundraiser", 48, due, action.window);
}

/** A team date schedules a check, never permission to write. A new question or a
 * stronger warning wins. An unanswered reminder stays on the team until reviewed. */
function teamCheck(due: number, w: Window, action: Decision): Decision {
  if (!due || w.blocked || action.lane === "answer" || action.needsAttention) return action;
  if (action.reason === "reminder" && ms(action.nextCheck) <= due) return action;
  const caution = w.tailOnly || action.lane === "check" && !action.window || action.lane === "hold" && !action.nextCheck
    || w.context.caution || w.fundraiser?.afterDialogue || action.reason === "ourOffer" || action.reason === "repeat";
  if (due <= w.now) return decide("check", caution ? action.reason : "teamDate", 83, due);
  if (caution && action.lane === "check") return action;
  return decide("wait", caution ? action.reason : "teamDate", 22, due);
}

/** What the row decided of its place in a shift; the minutes are added by `pulsePriority`. Unanswered obligations precede
 * optional check-ins. */
function scoreOf(a: PulseAccount, w: Window, weight: number, returned: boolean) {
  const { metrics: m, context: c, gross, incoming, outgoing } = w;
  const activity = 4 * Math.log2(1 + m.days) + Math.log2(1 + m.active28)
    + 0.5 * Math.log2(1 + millsToDollarsNumber(m.spend30Mills) / 25)
    - (c.questions.length ? 6 : 0) - (outgoing - incoming > 12 * HOUR ? 6 : 0) - (c.ping ? 3 : 0);
  const boost = (gross >= WHALE ? 40 : gross >= REVIEW ? 20 : 0) + (returned ? 16 : 0) + (m.declining ? 8 : 0) + (a.queue?.mine ? 6 : 0);
  return weight * 10 + boost + activity;
}

type Access = NonNullable<FanPulseRow["access"]>;

/** Separate the page's answer, the public explanation for a miss and the
 * actual chat. A new hint may withhold a suggestion but never grant access. */
function accessIssue(a: PulseAccount, account: FanPulseRow["account"], incoming: number, attempted: number, now: number): Access | undefined {
  if (account === "legacy") return undefined;
  const of = a.platform === "onlyfans";
  // An omitted ID in a later batch does not settle activity since the page's explicit miss.
  const pageUnavailable = of && account === "unchecked";
  const after = (pageUnavailable ? ms(a.accountProbeAt) : attempted) || now - 3 * DAY;
  const fresh = (at: number) => at > after && at <= now ? at : 0;
  const permission = of && a.chatAllowed != null && (!pageUnavailable || a.chatAllowed) && (account === "unknown" || !a.accountContactability
    || a.accountContactability === "unknown" || a.chatAllowed !== (a.accountContactability === "contactable"))
    ? fresh(ms(a.chatPermissionAt)) : 0;
  const issue = (): Access["issue"] | undefined => {
    if (account === "unknown") return attempted ? "omitted" : "never";
    if (account === "unchecked") return of ? "pageUnavailable" : "missing";
    if (account === "blocked") return of ? "blocked" : "publicOnly";
    if (account === "deleted") return of ? "deleted" : "notFound";
    if (of) {
      if (a.accountContactability === "restricted") return "restricted";
      if (a.accountContactability === "unavailable" || permission && !a.chatAllowed) return "closed";
      if (a.accountContactability !== "contactable") return "permission";
    }
    if (!a.conversation) return "noChat";
    if (a.unavailable) return "unavailable";
    if (a.visible !== true) return "hidden";
    return undefined;
  };
  const why = issue();
  if (!why) return undefined;
  const message = Math.max(fresh(incoming), fresh(ms(a.lastFanAt)));
  const payment = fresh(ms(a.lastPaid));
  const signalAt = Math.max(message, payment) || permission;
  const signal = !signalAt ? null : signalAt === message ? "message" : signalAt === payment ? "payment"
    : "permission";
  return {
    issue: why, attemptedAt: iso(attempted), missingSince: account === "seen" ? null : iso(ms(a.accountMissSince)),
    publicCheckedAt: why === "publicOnly" || why === "notFound" ? iso(ms(a.publicCheckedAt)) : null,
    signal, signalAt: iso(signalAt),
  };
}

/** Whoever reads the row: `elsewhere` — the fan is being talked to on another of their pages, `otherContact` — the team's last
 * message on those, `mine` — the queued task is in their hand, `own` — the logins whose messages are theirs. Nothing else of
 * a row depends on them. */
export interface PulseReader { elsewhere: boolean; otherContact: PulseAccount["otherContact"]; mine: boolean; own: ReadonlySet<number> }

/** A row but for what the clock says of it from minute to minute (`pulsePriority`). */
export type PulseScored = Omit<FanPulseRow, "priority"> & { score: number };

/** The chat read at `now`, once for everybody; what it gives makes the row of each reader. */
export function pulseReading(a: PulseAccount, talk: PulseTalk | undefined, now: number): (reader: PulseReader) => PulseScored {
  const events = (talk?.events ?? []).filter(([at]) => at <= now);
  const inputs = events.filter((e) => e[1] === "in").map((e) => e[0]);
  const incoming = inputs.at(-1) ?? (talk?.partial ? 0 : ms(a.olderIn));
  const last = events.findLast((e) => e[1] === "out");
  const earlier = !last && !talk?.partial ? a.olderOut : null;
  const outgoing = last?.[0] ?? ms(earlier?.at);
  const age = incoming ? (now - incoming) / DAY : Infinity;
  const tip = Math.max(ms(a.lastTip), events.findLast((e) => e[1] === "tip")?.[0] ?? 0);
  const paid = Math.max(ms(a.lastPaid), tip), task = ms(a.lastTask);
  const gross = millsToNumber(a.gross);
  const important = gross >= REVIEW;
  const state = fanAccountState(a);
  const attempted = Math.max(ms(a.accountProbeAt), a.platform === "onlyfans" ? ms(a.accountLookupAt) : 0);
  // A later list omission invalidates permission. A page-scoped negative answer
  // remains useful, dated by the actual response rather than the newer attempt.
  const omitted = attempted > ms(a.accountProbeAt) && state?.state !== "unchecked";
  const account = a.legacy ? "legacy" : omitted ? "unknown" : state?.state ?? "unknown";
  const hasChat = !!a.conversation;
  const access = accessIssue(a, account, incoming, attempted, now);
  const blocked = a.legacy || !!access;
  const partial = !!talk?.partial;
  // A known hole before a later complete exchange cannot change who spoke first this week.
  // Never infer a fresh turn through an undated hole or one that overlaps the current exchange.
  const oldest = events[0]?.[0] ?? now;
  const floor = Math.min(incoming, outgoing);
  const recentTurn = incoming > outgoing && age <= 2 && outgoing > oldest;
  const holes = a.missingTimes ?? [];
  const gap = a.incomplete || !!a.historyPaused || (!talk && ms(a.head) > now - 175 * DAY)
    || holes.some((at) => at === null || at >= (recentTurn ? outgoing : Math.min(floor, now - 21 * DAY)))
    || (partial && (!incoming || !outgoing || !recentTurn && oldest > now - 21 * DAY))
    || (ms(a.head) > ms(talk?.last) && ms(a.head) > now - 175 * DAY)
    || events.some((e) => e[5] && e[0] >= Math.min(incoming, outgoing))
    || (talk?.events.at(-1)?.[0] ?? 0) > now;
  const behind = gap || a.history !== "complete";
  const tailOnly = a.platform === "onlyfans" && behind && !gap && !partial && !!a.head && !!talk?.last
    && ms(a.head) === ms(talk.last) && !!(incoming || outgoing);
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
  const daily = new Array<number>(14).fill(0);
  for (const t of inputs) {
    const index = 13 - (dayIndex(now) - dayIndex(t));
    if (index >= 0 && index < daily.length) daily[index]!++;
  }
  const recent = inputs.findIndex((t) => t >= now - 2 * DAY);
  const recentReturn = recent > 0 && inputs[recent]! - inputs[recent - 1]! >= 7 * DAY;
  const reading: Reading = {
    ...measured, context, blocked, behind, partial, tailOnly, incoming, outgoing, now, age, gross, paid, tip, saved, dispatch,
    fundraiser, goalTask, reminder: !blocked && !behind && age <= 45 ? pulseReminder(events, now, ms(metrics.lastPurchase)) : null,
  };
  const row: PulseUndecided = {
    member: a.member, ref: a.ref, name: a.name, handle: a.handle, conversation: a.conversation, subscribed: a.subscribed, account,
    access, historyPaused: a.historyPaused || undefined, seenAt: iso(ms(a.seen)), checkedAt: state?.checkedAt ?? null,
    rank: a.legacy ? null : a.rank, grossMills: gross, hasChat, partial: partial || holes.length > 0 || tailOnly,
    lastIn: iso(incoming), lastOut: iso(outgoing), author: last?.[2] ?? earlier?.author ?? null, lastPaid: iso(ms(a.lastPaid)),
    lastTaskAt: iso(task), lastTip: iso(tip), lastQuestion: iso(context.questions.at(-1)?.[0] ?? 0),
    daily, gaps, median, payMedian, recentReturn, attempts: context.sessions, restarts, answered, metrics,
    personalMessages: context.sent.length, personalQuestions: context.questions.length,
    review: saved?.review ?? null, dispatch, dispatchedAt: iso(receipt?.at ?? 0),
    dispatchedBy: receipt?.by ?? null, supportAt: iso(support), acknowledged: context.acknowledged,
    acknowledgedAt: iso(context.acknowledgedAt), tipReplyAt: iso(context.tipReplyAt), fundraiser,
    caution: context.caution, stopAt: !blocked ? iso(context.stopAt ?? 0) : null, teamDate: a.teamDate ?? null, important,
  };
  return rowsOf({
    a, reading, row, now, cue: once(() => findPulseCue(events, now)),
    clockOf: (peer) => contactClock(inputs, incoming, context.sent, ms(a.firstPaid), peer, ms(earlier?.at)),
    sent: events.filter((e) => e[1] === "out" && e[0] > now - 30 * DAY),
    tail: events.filter((e) => e[1] !== "bulk").slice(-20),
  });
}

type Decided = "queue" | "lastByMe" | "version" | "verifiedTopic" | "topic" | "topicAt" | "cue" | "reconnect" | "reminder"
  | "signal" | "reviewAt" | "contact" | "otherContact" | Exclude<keyof Decision, "weight">;
type PulseUndecided = Omit<FanPulseRow, "priority" | Decided>;

function once<T>(read: () => T): () => T {
  let known: { value: T } | null = null;
  return () => (known ??= { value: read() }).value;
}

/** The row of a reader out of a chat already read: the decision, and what follows from it. */
function rowsOf({ a: account, reading, row, now, cue: findCue, clockOf, sent, tail }: {
  a: PulseAccount; reading: Reading; row: PulseUndecided; now: number; cue: () => ReturnType<typeof findPulseCue>;
  clockOf: (peerAt: number) => ContactClock;
  /** The team's messages of thirty days, and the end of the conversation the version tells apart. */
  sent: PulseEvent[]; tail: PulseEvent[];
}) {
  const { context, saved, incoming, outgoing, paid, tip, gross, dispatch, fundraiser, behind, blocked } = reading;
  return ({ elsewhere, otherContact: sibling, mine, own }: PulseReader): PulseScored => {
    const queue = account.queue && { ...account.queue, mine };
    const a = { ...account, queue, elsewhere };
    const theirs = (e: PulseEvent) => typeof e[9] === "number" && own.has(e[9]);
    const byMe = sent.findLast(theirs);
    // Keep the last known attempt on a sibling page in the sequence even if
    // someone here wrote again later. Display only the most recent sender.
    const peer = !blocked && sibling && ms(sibling.at) > incoming && ms(sibling.at) <= now ? sibling : undefined;
    const otherContact = peer && ms(peer.at) > outgoing ? { ...peer, at: new Date(peer.at).toISOString() } : undefined;
    const visibleAt = ms(peer?.at);
    const clock = clockOf(visibleAt);
    const shared = account.teamSentAt ?? 0;
    const teamPause = !blocked && shared > Math.max(visibleAt, incoming) && shared <= now
      && clockOf(shared).due > Math.max(now, clock.due);
    const timing = contactStatus(clock, now, Math.max(incoming, paid));
    const w: Window = { ...reading, clock, contact: timing, otherContact, teamPause };
    const teamDue = a.teamDate?.schedule ? Date.parse(a.teamDate.schedule.day + "T00:00:00+03:00") : 0;
    const base = afterFundraiser(w, decisionWithContactDate(a, w));
    // A contact already made on a planned day satisfies an ordinary topic reminder.
    // Requests and promises still need their own manual check.
    const skipTopic = a.teamDate?.schedule?.purpose === "topic" && (teamPause
      || Math.max(outgoing, ms(otherContact?.at)) >= teamDue
      || clock.attempts > 0 && clock.due > teamDue && !!base.window
      || base.reason === "boundary" || base.reason === "space" || base.reason === "paused"
      || !!queue && pulseTaskState(queue.timing, now) !== "ready");
    const result = teamCheck(skipTopic ? 0 : teamDue, w, base);
    // A later review date (e.g. after a campaign) must not leave an old chat outside both the shift and the
    // 90-day list once that date arrives. While it is still ahead, only the actual date is shown.
    const oldReview = timing?.stage === "backlog" && result.lane === "check" && !!result.nextCheck && ms(result.nextCheck) <= now;
    const contact = result.window && result.reason !== "promise"
      && (oldReview || result.reason !== "fundraiser" && ms(result.nextCheck) === clock.due) ? timing : undefined;
    const group = signal(w, contact);
    if (contact?.stage === "priority") {
      result.weight = 76;
      result.needsAttention = true;
    } else if (contact?.stage === "watch") {
      result.weight = 54;
    } else if (timing?.stage === "backlog" && result.window && result.reason !== "promise") {
      // The full old base remains filterable, without filling a shift with months of silent chats.
      result.shift = false;
      result.weight = 32;
    }
    const { weight, ...action } = result;
    const optional = action.lane === "personal" || action.lane === "return";
    const cue = optional && !context.caution && !context.held ? findCue() : null;
    if (action.reason === "followUp" && !cue && !context.topic) {
      action.lane = "check";
      action.reason = "question";
    }
    const verifiedTopic = !!saved && !saved.review.changed && !saved.review.expired && !saved.facts.guarded
      && !!outgoing && !w.partial && (action.lane === "personal" && saved.facts.kind === "topic" && saved.facts.checkpoint?.outcome === "care"
        && clock.due <= now && tip <= now - 7 * DAY
        || action.lane === "return" && saved.facts.kind === "return" && saved.facts.disposition === "back"
          && clock.due <= now);
    const reminder = action.reason === "reminder" ? w.reminder : null;
    const reconnect = (action.lane === "personal" || action.lane === "return") && !context.held && !context.caution
      && contact?.stage !== "watch"
      && !fundraiser?.afterDialogue && (!!cue || verifiedTopic || !!contact && !context.questions.length);
    // A mass send or the clock ticking cannot unmark a reviewed chat. A new personal message,
    // edited tail, payment, task, restriction or expired deadline can.
    const version = createHash("sha256").update(JSON.stringify([
      a.member, gross, row.account, incoming, outgoing, paid, tip, ms(a.lastTask), queue, group, action, contact, otherContact, saved?.review, w.support,
      tail.map((e) => e.slice(0, 11).map((value, i) => (i === 9 ? theirs(e) : value))), w.gaps, context.caution, context.sessions, context.acknowledged,
      a.reversal, a.custom, a.held, a.elsewhere, dispatch, a.confirmation, fundraiser, behind, context.hardStop, cue, reconnect, reminder, a.teamDate,
      // Even when the same urgent answer still leads, a new due date must outlive a local reading mark.
      teamDue > 0 && teamDue <= now, ...(row.access ? [row.access.issue, row.access.signal] : []),
    ])).digest("hex").slice(0, 20);
    return {
      ...row, verifiedTopic, version, queue, lastByMe: iso(byMe?.[0] ?? 0),
      topic: cue?.topic ?? context.topic, topicAt: iso(cue?.topicAt ?? context.topicAt), cue: cue?.cue ?? null,
      reconnect, reminder, signal: group, reviewAt: contact ? action.nextCheck : null, contact, otherContact, ...action,
      score: scoreOf(a, w, weight + (reconnect ? 5 : 0), row.recentReturn),
    };
  };
}
