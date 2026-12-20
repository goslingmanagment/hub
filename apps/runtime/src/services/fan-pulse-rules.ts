import { createHash } from "node:crypto";
import { shiftReviewMedian, type FanPulseRow } from "@agency_hub_core/contracts";
import { fanAccountState, type PulseAccount, type PulseEvent, type PulseTalk } from "@agency_hub_core/db";
import { millsFromDollars, millsToNumber } from "@agency_hub_core/shared";
import { contactBoundary } from "./fan-source-review.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const REVIEW = millsToNumber(millsFromDollars(250));
const PERSONAL = millsToNumber(millsFromDollars(600));
const dayIndex = (at: number) => Math.floor((at + 3 * HOUR) / DAY);
const ms = (value: string | Date | null | undefined) => value ? new Date(value).getTime() : 0;
const iso = (value: number) => value ? new Date(value).toISOString() : null;

function cadence(days: number[]) {
  const tail = days.slice(-10);
  const gaps = tail.slice(1).map((day, i) => day - tail[i]!);
  return { gaps, median: gaps.length >= 3 ? shiftReviewMedian(gaps) : null };
}

/** One observation per silence, only when we saw the whole 48-hour window. A competing message,
 * paid offer, sender switch or bulk send makes the outcome ambiguous, so omit the observation. */
export function restarts(events: readonly PulseEvent[], now: number) {
  let fan = 0, prior = 0, tried = false;
  let trial: { sent: number; sender: string; mixed: boolean } | null = null;
  let total = 0, answered = 0;
  function finish(reply: boolean) {
    if (trial && !trial.mixed && trial.sent + 2 * DAY <= now) {
      total++;
      if (reply) answered++;
    }
    trial = null;
  }
  for (const [at, kind, author, , priced, pending, empty, linked] of events) {
    if (at > now) break;
    if (trial && at > trial.sent + 2 * DAY) finish(false);
    if (kind === "in") {
      if (trial && (pending || at <= trial.sent)) trial.mixed = true;
      finish(true);
      prior = fan = at;
      tried = false;
    } else if (kind === "out") {
      if (trial) {
        if (pending || priced || linked || author !== trial.sender || at - prior >= 6 * HOUR) trial.mixed = true;
      } else if (fan && !tried && at - prior >= 2 * DAY) {
        tried = true;
        if (author && !priced && !pending && !empty) trial = { sent: at, sender: author, mixed: linked };
      }
      prior = at;
    } else {
      if (trial) trial.mixed = true;
      if (kind === "tip") prior = at;
    }
  }
  finish(false);
  return { restarts: total, answered };
}

type Decision = Pick<FanPulseRow, "lane" | "reason">;
type Signal = FanPulseRow["signal"];
function signal(age: number, median: number | null, early: boolean, payDrop: boolean, fresh: boolean): Signal {
  if (median && age >= 3 && age > median && age <= 60) return age >= 14 ? "lost" : "fade";
  if (payDrop) return "pay";
  if (fresh && age >= 30) return "quiet";
  if (!median && age >= 5 && age < 30 && fresh) return "start";
  if (median && age >= 1 && age <= 21 && (age >= 3 || age >= Math.max(3, median) - 1 || early)) return "soon";
  if (age > 60) return Number.isFinite(age) ? "archive" : "never";
  return median ? "stable" : "few";
}

type Window = {
  blocked: boolean; behind: boolean; boundary: boolean; unknown: boolean; incoming: number; outgoing: number;
  age: number; median: number | null; task: number; tip: number; paid: number; attempts: number; questions: number;
  pressure: boolean; signal: Signal; early: boolean; now: number; gross: number; recentDays: number;
};

/** A reading priority, never an outreach instruction. Re-evaluate the guards even if an old assignment
 * or a new payment is present. A queue label alone is not evidence that a message reached the chat. */
function decision(a: PulseAccount, w: Window): Decision {
  const { incoming, outgoing, now, paid, tip, task, age, early } = w;
  const needsReply = incoming > outgoing && age <= 30;
  if (w.blocked) return { lane: "archive", reason: "access" };
  if (w.behind) return { lane: "check", reason: "history" };
  if (w.boundary) return { lane: "hold", reason: "boundary" };
  if (a.reversal) return { lane: "check", reason: "chargeback" };
  if (a.held || a.queue?.leased) return { lane: "hold", reason: "hold" };
  if (a.dispatched || task > now - 2 * DAY) {
    return { lane: needsReply || tip > outgoing || a.custom ? "check" : "hold", reason: "dispatch" };
  }
  if (a.custom) return { lane: "check", reason: "order" };
  if (a.elsewhere) return { lane: "check", reason: "elsewhere" };
  if (a.queue) return { lane: a.queue.mine || !a.queue.by ? "check" : "hold", reason: "queued" };
  if (tip > outgoing && tip > now - 30 * DAY) return { lane: "check", reason: "tip" };
  if (needsReply) return { lane: "answer", reason: "waiting" };
  if (!incoming || age > 60) return { lane: "archive", reason: "inactive" };
  if (w.attempts >= 2 || w.questions >= 2 || w.pressure) return { lane: "hold", reason: "repeat" };
  if (w.unknown) return { lane: "check", reason: "unknown" };
  if (outgoing > now - 2 * DAY || age < 2) return { lane: "wait", reason: "recent" };
  if (w.questions) return { lane: "hold", reason: "question" };
  if (paid > now - 2 * DAY) return { lane: "wait", reason: "paid" };
  // A separate personal check, even after a purchase. No sale, automatic template or draft.
  if (w.gross >= PERSONAL && w.median && w.recentDays >= 4 && age < 21 && early
    && ["fade", "lost", "soon", "pay"].includes(w.signal)) return { lane: "personal", reason: "rhythm" };
  if (paid > now - 7 * DAY) return { lane: "wait", reason: "paid" };
  if (early && age <= 30) return { lane: "return", reason: "early" };
  if (w.signal === "fade" || w.signal === "lost") return { lane: "return", reason: "rhythm" };
  if (w.signal === "pay" || w.signal === "start" || w.signal === "quiet") return { lane: "check", reason: "review" };
  return { lane: "wait", reason: w.median ? "recent" : "low" };
}

export function pulseRow(a: PulseAccount, talk: PulseTalk | undefined, now: number): FanPulseRow {
  const { member, ref, name, handle, queue, subscribed } = a;
  const events = (talk?.events ?? []).filter(([at]) => at <= now);
  const inputs = events.filter((e) => e[1] === "in").map((e) => e[0]);
  const incoming = inputs.at(-1) ?? 0;
  const last = events.findLast((e) => e[1] === "out");
  const outgoing = last?.[0] ?? 0;
  const age = incoming ? (now - incoming) / DAY : Infinity;
  const since = events.filter(([at, kind]) => kind === "out" && at > incoming);
  const attempts = since.filter(([at], i) => i === 0 || at - since[i - 1]![0] >= 6 * HOUR).length;
  const questions = since.filter((e) => e[3]);
  const tip = Math.max(ms(a.lastTip), events.findLast((e) => e[1] === "tip")?.[0] ?? 0);
  const paid = ms(a.lastPaid), task = ms(a.lastTask);
  const days = [...new Set(inputs.filter((t) => t >= incoming - 90 * DAY).map(dayIndex))];
  const { gaps, median } = cadence(days);
  const pay = cadence(a.paidDays.map(Number));
  const payAge = dayIndex(now) - Number(a.paidDays.at(-1));
  const payDrop = !a.reversal && !!pay.median && payAge > pay.median && payAge >= 3;
  const gross = millsToNumber(a.gross);
  const important = gross >= REVIEW;
  const state = fanAccountState(a);
  const account = a.legacy ? "legacy" : state?.state ?? "unknown";
  const hasChat = !!a.conversation;
  const blocked = account !== "seen" || !hasChat || a.visible !== true || a.unavailable
    || (a.platform === "onlyfans" && a.accountContactability !== "contactable");
  const historyBehind = a.incomplete || a.history !== "complete" || (!talk && !!a.head)
    || (!!talk?.partial && (!incoming || !outgoing || (events[0]?.[0] ?? now) > now - 21 * DAY))
    || (ms(a.head) > ms(talk?.last) && ms(a.head) > now - 152 * DAY)
    || events.some((e) => e[5] && e[0] >= Math.min(incoming, outgoing));
  const review = important && !blocked && median && age <= 60
    ? Math.max(incoming + Math.max(2, Math.ceil(median)) * DAY, outgoing + 2 * DAY) : 0;
  const early = !!review && review <= now;
  const group = blocked ? "missing" : signal(age, median, early, payDrop, paid > now - 30 * DAY || (age >= 30 && subscribed));
  const tail = (talk?.incoming ?? []).map((text) => ({ kind: "fan" as const, text, tipText: "" }));
  const boundary = contactBoundary(tail, tail) !== null;
  const active = days.filter((d) => d >= dayIndex(now) - 27).length;
  const daily = new Array<number>(14).fill(0);
  for (const t of inputs) {
    const index = 13 - (dayIndex(now) - dayIndex(t));
    if (index >= 0 && index < daily.length) daily[index]!++;
  }
  const recent = inputs.findIndex((t) => t >= now - 2 * DAY);
  const recentReturn = recent > 0 && inputs[recent]! - inputs[recent - 1]! >= 7 * DAY;
  const action = decision(a, {
    incoming, outgoing, now, age, median, gross, early, paid, tip, task, signal: group, attempts, blocked,
    behind: historyBehind, boundary, unknown: incoming === outgoing && incoming > 0 || since.some((e) => !e[2] || e[5] || e[6]), recentDays: active,
    pressure: since.some((e) => e[4] || e[7]) || since.length > 3 || !!since[0] && since[0][0] >= incoming + 2 * DAY,
    questions: questions.length,
  });
  const version = createHash("sha256").update(JSON.stringify([
    member, gross, account, incoming, outgoing, events.length, talk?.last, paid, tip, task, queue, group, action,
    last, gaps, questions.length, attempts, a.reversal, a.custom, a.held, a.elsewhere, a.dispatched, historyBehind, boundary,
  ])).digest("hex").slice(0, 20);
  return {
    member, ref, name, handle, version, queue, subscribed, account, seenAt: iso(ms(a.seen)), checkedAt: state?.checkedAt ?? null,
    rank: a.legacy ? null : a.rank, grossMills: gross, hasChat, partial: !!talk?.partial,
    lastIn: iso(incoming), lastOut: iso(outgoing), author: last?.[2] ?? null, lastPaid: iso(paid),
    lastTaskAt: iso(task), lastTip: iso(tip), lastQuestion: iso(questions.at(-1)?.[0] ?? 0),
    daily, gaps, median, payMedian: pay.median, recentReturn, attempts, ...restarts(events, now),
    signal: group, important, reviewAt: iso(review), ...action,
  };
}
