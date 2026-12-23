import {
  shiftPpvWithoutFollowUp,
  SHIFT_ABANDONED_PPV_MIN_AGE_SECONDS,
  shiftReviewReplyTail,
  silentTailAnswerKeys,
  shiftReviewSeen,
  shiftReviewMedian,
  type ShiftReviewMessage,
  type TeamShiftReviewResponse,
} from "@agency_hub_core/contracts";
import { aiUnedited, countedSaleMills, isHi } from "@agency_hub_core/ui/shiftReview";
import { shiftWhen } from "@agency_hub_core/ui/shiftWhen";
import type { ReviewIndex, ReviewShift, ReviewTranscript, ReviewWait } from "../contract.js";
import { ordered } from "../look.js";
import { minuteOf, isReply, isSend, type Thread, type Utterance, type Conversations } from "./conversation.js";
import type { Minute, Pulse, Shift } from "./types.js";

type PpvWithoutFollowUp = ReturnType<typeof shiftPpvWithoutFollowUp>[number];

/** A message as the desk shows it. `beside`: what is known of it only from the rest of the shift. */
export function utteranceOf(m: ShiftReviewMessage, beside: { missed?: PpvWithoutFollowUp | undefined; tail?: boolean } = {}): Utterance {
  const a = m.mine;
  const at = Date.parse(m.at);
  return {
    ref: m.ref,
    at,
    side: m.side === "fan" ? "fan" : (m.by ?? "none"),
    text: m.text,
    media: m.media,
    mass: m.mass,
    before: !m.inShift,
    unseen: !shiftReviewSeen(m),
    deleted: !!m.deletedAt,
    hi: !!m.hi || !!(a && isHi(a)),
    unarchived: m.unarchived,
    mine: !!a,
    ...(m.tipMills && { tip: Number(m.tipMills) }),
    ...((m.priceMills !== null || m.pricedHint) && {
      price: m.priceMills === null ? null : Number(m.priceMills),
      bought: !!m.bought,
    }),
    ...(beside.missed && { abandoned: true, twice: beside.missed.twoInRow, after: beside.missed.fanWrote }),
    ...(a && {
      origin: a.origin,
      edited: a.edited,
      raw: aiUnedited(a),
      marks: a.marks,
      repeats: a.repeats,
      part: a.part,
      ping: a.composedWith === "ping",
      copied: a.composedWith === "hand" && a.origin === "ai",
      expanded: a.fixExpanded,
      button: ["hand", "reply", "fix", "hi", "ping", "coach"].indexOf(a.composedWith ?? ""),
      ...(a.aiShare != null && { share: Math.round(a.aiShare * 100) }),
      ...(a.replySeconds != null &&
        !m.mass &&
        shiftReviewSeen(m) && {
          reply: a.replySeconds,
          tail: beside.tail,
        }),
    }),
  };
}

const credited = (sale: { verdict: string }) => sale.verdict === "mine" || sale.verdict === "both";

/** The shift's name, time, pages and sales: the same of the whole review and of its summary. */
export function figuresOf(data: Pick<TeamShiftReviewResponse, "sales">, shift: ReviewShift, personName: string): Shift {
  const sales = data.sales.filter(credited).map((x) => ({
    ref: x.saleRef,
    at: x.at,
    kind: x.kind,
    chatKey: x.chatKey,
    pageLabel: x.pageLabel,
    netMills: countedSaleMills(x),
    ...(x.shareMills != null && { grossShare: Number(x.netMills) }),
  }));
  return {
    id: shift.start,
    personName,
    reportDate: shiftWhen(shift).payDay,
    startedAt: shift.startedAt,
    endedAt: shift.endedAt,
    ongoing: shift.ongoing,
    workedMinutes: shift.workedMinutes,
    salesNetMills: shift.salesNetMills,
    sales,
    pages: shift.pages.map((q) => q.pageLabel),
  };
}

/** Keep the shift, messages, waits and sales on one clock and one authorized response. */
export function project(
  data: TeamShiftReviewResponse,
  model: { index: ReviewIndex; waits: ReviewWait[]; transcript: (key: string) => ReviewTranscript | null },
  personName: string,
) {
  const { shift, totals, minutes, chats, silences } = model.index;
  const { start, end } = shift;
  const id = start;
  const tails = silentTailAnswerKeys(model.waits);
  const missed = shiftPpvWithoutFollowUp(data, {
    from: start,
    until: end,
    minAgeSeconds: SHIFT_ABANDONED_PPV_MIN_AGE_SECONDS,
  });
  const followUps = new Map(missed.map((item) => [item.chat + "|" + item.at, item]));
  const order = new Map(
    ordered(
      chats.filter((r) => r.in.look),
      "look",
    ).map((r, i) => [r.key, i + 1]),
  );
  const credits = data.sales.filter(credited);
  const s = figuresOf(data, shift, personName);
  const points: Minute[] = minutes.map((m) => [
    m.pace - m.paceHi,
    m.replyMedianSeconds,
    m.replies,
    m.waiting,
    m.waitingOpen,
    m.waitingLong,
    m.sent - m.sentHi,
    m.sentHi,
    m.fanMessages,
    m.activity === "input" ? 2 : m.activity === "open" ? 1 : 0,
    m.tailReplies,
    m.waitingInherited,
    m.waitingTail,
    m.paceHi,
  ]);
  const exact = points.map(() => [] as number[]);
  const p: Pulse = {
    id,
    start,
    end,
    asOf: shift.serverNow,
    ongoing: shift.ongoing,
    workedMinutes: shift.workedMinutes,
    salesNetMills: shift.salesNetMills,
    pauses: shift.pauses,
    pages: shift.pages,
    silences,
    totals,
    points,
    exact,
    unarchived: shift.unarchived,
    deleted: shift.deleted,
  };
  const pages = new Map(shift.pages.map((v) => [v.pageLabel, { sent: 0, hi: 0, replies: [] as number[] }]));
  const threads: Thread[] = chats.map((row, i) => {
    const { chat, waits } = model.transcript(row.key)!;
    const page = pages.get(row.pageLabel);
    const messages: Utterance[] = chat.messages
      .filter((m) => m.inShift || Date.parse(m.at) < start)
      .map((m) => {
        const at = Date.parse(m.at);
        const entry = utteranceOf(m, { missed: followUps.get(row.key + "|" + at), tail: shiftReviewReplyTail(m, chat.key, tails) });
        if (page && isSend(entry)) page.sent++;
        if (page && entry.hi && !entry.before && !entry.unseen && !entry.mass && entry.mine) page.hi++;
        if (isReply(entry) && points.length) {
          const minute = minuteOf(p, at);
          page?.replies.push(entry.reply);
          exact[minute]!.push(entry.reply);
        }
        return entry;
      });
    return {
      id: i + 1,
      key: row.key,
      name: row.fanDisplayName,
      username: row.fanUsername,
      page: row.pageLabel,
      platform: row.platform,
      kind: row.kind,
      look: order.get(row.key) ?? 0,
      unanswered: row.in.unanswered,
      late: !!row.lastTenMinutes,
      noNeed: !!row.needsNoAnswer,
      silent: !!row.silentFromPrevious,
      waited: row.in.waited,
      paid: row.in.paid,
      net: row.shiftNetMills,
      messages,
      waits: waits.map((w) => ({ ...w, back: w.fanBack?.at })),
      reasons: row.reasons.flatMap((a) => {
        const focus = messages.findIndex((m) => m.ref === a.focus);
        return a.kind === "note" ? [] : [{ kind: a.kind, focus: focus < 0 ? null : focus, strong: a.look }];
      }),
      payments: credits
        .filter((x) => x.chatKey === row.key && Date.parse(x.at) >= start && Date.parse(x.at) <= end)
        .map((x) => ({
          at: Date.parse(x.at),
          kind: x.kind,
          net: countedSaleMills(x),
          source: x.origin,
          sentAt: x.ppvSentAt ? Date.parse(x.ppvSentAt) : null,
        })),
    };
  });
  p.pageSummaries = Array.from(pages, ([pageLabel, v]) => ({
    pageLabel,
    sent: v.sent,
    hi: v.hi,
    replies: v.replies.length,
    median: shiftReviewMedian(v.replies),
  }));
  const c: Conversations = {
    id,
    start,
    end,
    threads,
    policy: shift.pausePolicy,
    lastBeat: Date.parse(shift.lastBeatAt),
    lastInput: Date.parse(shift.lastInputAt),
    pages: shift.pages.map((x) => ({
      label: x.pageLabel,
      all: x.allFans ?? x.worked,
      from: x.watchFrom ? Date.parse(x.watchFrom) : null,
      to: x.watchTo ? Date.parse(x.watchTo) : null,
    })),
  };
  return { s, p, c };
}
