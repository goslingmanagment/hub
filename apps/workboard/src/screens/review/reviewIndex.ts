import type { TeamShiftReviewResponse } from "@agency_hub_core/contracts";
import {
  myMessages,
  pulseOf,
  reviewWaits,
  salesByOrigin,
  salesSplit,
  silences,
  summariesOf,
  totalsOf,
  type ReviewWait,
} from "@agency_hub_core/ui/shiftReview";
import type { ReviewIndex, ReviewMoney, ReviewShift, ReviewTranscript } from "./contract.js";
import { rowOf, selectLook } from "./look.js";

/** The one rule's line of a sale no person's shift has (`home.kind`). */
const HOME_LINES: Partial<Record<string, string>> = {
  pot: "общак",
  waiting: "ждёт смены отправителя",
  decide: "ждёт решения",
  nobody: "ничья",
};

// ------------------------------------------------------------------- The adapter

const MINUTE_MS = 60_000;
/** A stretch without one message this long, pauses aside, is offered over the pulse. */
const SILENCE_MINUTES = 20;
/** The shift itself, of the whole review or of its summary: nothing of its chats is needed. */
export function shiftOf(data: Omit<TeamShiftReviewResponse, "chats">): ReviewShift {
  const start = Date.parse(data.shift.startedAt);
  const end = Date.parse(data.shift.endedAt);
  const pauses = data.shift.pauses.map((pause) => ({ from: Date.parse(pause.from), to: Date.parse(pause.to) }));
  return {
    userId: data.shift.userId,
    username: data.shift.username,
    kind: data.shift.kind,
    startedAt: data.shift.startedAt,
    endedAt: data.shift.endedAt,
    start,
    end,
    ongoing: data.shift.ongoing,
    workedMinutes: data.shift.workedMinutes,
    lastInputAt: data.shift.lastInputAt,
    lastBeatAt: data.shift.lastBeatAt,
    pauses,
    pauseMinutes: pauses.reduce((sum, pause) => sum + Math.round((pause.to - pause.from) / MINUTE_MS), 0),
    pausePolicy:
      data.shift.pausePolicy === undefined
        ? null
        : {
            ...data.shift.pausePolicy,
            breaks: data.shift.pausePolicy.breaks.map((one) => ({
              from: Date.parse(one.from),
              to: Date.parse(one.to),
              minutes: one.minutes,
              kind: one.kind,
              overrunMinutes: one.overrunMinutes,
              awayIndex: one.awayIndex,
            })),
          },
    pages: data.shift.pages,
    salesNetMills: Number(data.shift.salesNetMills),
    previousAt: data.previousAt,
    nextAt: data.nextAt,
    nextOngoing: data.nextOngoing ?? false,
    unarchived: data.unarchived,
    deleted: data.deleted,
    serverNow: data.serverNow,
  };
}

/** The whole index of one shift, from today's one answer. */
function indexOf(data: TeamShiftReviewResponse, waits: readonly ReviewWait[]): ReviewIndex {
  const shift = shiftOf(data);
  const { pauses } = shift;
  const mine = myMessages(data);
  const minutes = pulseOf(data, waits);
  const summaries = summariesOf(data, waits);
  const totals = totalsOf(data, mine, summaries, waits);
  const waitsByChat = new Map<string, ReviewWait[]>();
  for (const wait of waits) waitsByChat.set(wait.chat, [...(waitsByChat.get(wait.chat) ?? []), wait]);
  const rows = summaries.map((summary) => rowOf(summary, shift, waitsByChat.get(summary.chat.key) ?? []));
  selectLook(rows, data.shift.startedAt);
  const silent = silences(minutes, pauses, SILENCE_MINUTES)
    .sort((a, b) => b.minutes - b.pauseMinutes - (a.minutes - a.pauseMinutes))
    .slice(0, 3)
    .sort((a, b) => a.from - b.from);
  const later = new Map<string, { holder: string | null; tail?: string; netMills: number }>();
  for (const sale of data.laterSales) {
    const tail = sale.holderName === null && sale.home !== undefined ? HOME_LINES[sale.home.kind] : undefined;
    const key = tail ?? `holder:${sale.holderName ?? ""}`;
    const known = later.get(key) ?? { holder: sale.holderName, ...(tail === undefined ? {} : { tail }), netMills: 0 };
    known.netMills += Number(sale.netMills);
    later.set(key, known);
  }
  const notCounted = new Map<string, number>();
  for (const sale of data.sales) {
    const label = sale.verdict === "none" && sale.home !== undefined ? HOME_LINES[sale.home.kind] : undefined;
    if (label !== undefined) notCounted.set(label, (notCounted.get(label) ?? 0) + Number(sale.netMills));
  }
  const money: ReviewMoney = {
    origins: salesByOrigin(data),
    split: salesSplit(data),
    beforeNetMills: data.beforeSales.reduce((sum, sale) => sum + Number(sale.netMills), 0),
    withoutShiftNetMills: (data.withoutShiftSales ?? []).reduce((sum, sale) => sum + Number(sale.netMills), 0),
    later: [...later.values()],
    notCounted: [...notCounted].map(([label, netMills]) => ({ label, netMills })),
  };
  return { shift, totals, money, minutes, silences: silent, chats: rows };
}

export interface ReviewModel {
  index: ReviewIndex;
  /** Every wait of the shift with its owner: the transcript's and the span's. */
  waits: ReviewWait[];
  transcript: (key: string) => ReviewTranscript | null;
}

/** What the screen draws of the whole answer. */
export function modelOf(data: TeamShiftReviewResponse): ReviewModel {
  const waits = reviewWaits(data);
  const transcripts = new Map<string, ReviewTranscript>(data.chats.map((chat) => [chat.key, { chat, waits: [] }]));
  for (const wait of waits) transcripts.get(wait.chat)?.waits.push(wait);
  return { index: indexOf(data, waits), waits, transcript: (key) => transcripts.get(key) ?? null };
}
