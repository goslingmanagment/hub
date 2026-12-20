import { shiftReviewReplyTail, silentTailAnswerKeys, shiftReviewMedian, shiftReviewMine, shiftReviewFansMessage, shiftReviewHi } from "@agency_hub_core/contracts";
import { REPLY_NORM_SECONDS, waitText } from "@agency_hub_core/ui/shiftReview";
import type { ReviewIndex, ReviewTranscript } from "./contract.js";

export const MIN = 60_000;
export type Span = { from: number; to: number };
export const lengthOf = (s: Span) => s.to - s.from;

export function clip(s: Span, length: number): Span {
  const size = Math.min(length, Math.max(1, lengthOf(s)));
  const from = Math.max(0, Math.min(length - size, s.from));
  return { from, to: from + size };
}
export function centered(minute: number, size: number, length: number) {
  const from = minute - Math.floor(size / 2);
  return clip({ from, to: from + size }, length);
}

export function absoluteSpan({ minutes, shift }: ReviewIndex, span: Span): Span {
  const zero = minutes[0]!.at;
  return { from: Math.max(shift.start, zero + span.from * MIN), to: Math.min(shift.end, zero + span.to * MIN) };
}

type Activity = { key: string; at: number; mine: boolean; fan: boolean; ref: string; delay: number | null };
type Wait = { key: string; from: number; to: number; his: boolean; answered: boolean; focus: string | null };
type Minute = { actions: Activity[]; waits: Wait[] };
export type IntervalChat = { priority: number; note: string; at: number; focus: string | null };

/** No text, parsing or fetching in pointermove. A wait crossing the left edge counts even in a quiet chat. */
export function buildMinutes(model: {
  index: { minutes: ReviewIndex["minutes"]; chats: readonly { key: string; pageLabel: string }[] };
  transcript: (key: string) => ReviewTranscript | null;
}) {
  const { minutes, chats } = model.index;
  const zero = minutes[0]!.at;
  const bucket = (at: number) => Math.min(minutes.length - 1, Math.max(0, Math.floor((at - zero) / MIN)));
  const index: Minute[] = minutes.map(() => ({ actions: [], waits: [] }));
  const pages = new Map<string, { sent: number; received: number; delays: number[]; chats: number }>();
  for (const { key, pageLabel } of chats) {
    const thread = model.transcript(key);
    if (!thread) continue;
    const { chat, waits } = thread;
    const page = pages.get(pageLabel) ?? { sent: 0, received: 0, delays: [], chats: 0 };
    const tails = silentTailAnswerKeys(waits);
    let active = false;
    for (const message of chat.messages) {
      if (!message.inShift) continue;
      const at = Date.parse(message.at);
      const personal = shiftReviewMine(message) && !message.mass;
      const mine = personal && !shiftReviewHi(message.mine!);
      const delay = personal && !shiftReviewReplyTail(message, key, tails) ? message.mine!.replySeconds : null;
      if (delay !== null) page.delays.push(delay);
      const fan = shiftReviewFansMessage(message);
      if (mine) page.sent++;
      if (fan) page.received++;
      active = true;
      index[bucket(at)]!.actions.push({ key, at, mine, fan, ref: message.ref, delay });
    }
    const fanRefs = new Map(chat.messages.filter(shiftReviewFansMessage).map((m) => [Date.parse(m.at), m.ref]));
    for (const w of waits) {
      if (w.inherited && !w.fanWrote) continue;
      if (w.to <= w.from) continue;
      const wait = { key, from: w.from, his: w.his, to: w.to, answered: w.by !== null, focus: fanRefs.get(w.since) ?? null };
      for (let i = bucket(w.from); i <= bucket(w.to - 1); i++) index[i]!.waits.push(wait);
    }
    if (active) page.chats++;
    pages.set(pageLabel, page);
  }
  return { index, pages };
}

export function intervalOf(index: Minute[], span: Span, times: Span) {
  type Chat = { sent: number; incoming: number; first: Activity | null; slow: Activity | null; wait: Wait | null };
  const chats = new Map<string, Chat>();
  function context(key: string) {
    const prior = chats.get(key);
    if (prior) return prior;
    const item: Chat = { sent: 0, incoming: 0, first: null, slow: null, wait: null };
    chats.set(key, item);
    return item;
  }
  const stillWaiting = (w: Wait) => w.to > times.to || (w.to === times.to && (!w.answered || span.to < index.length));
  const delays: number[] = [];
  let sent = 0, incoming = 0, long = 0, open = 0;
  for (let minute = span.from; minute < span.to; minute++) {
    for (const e of index[minute]!.actions) {
      const row = context(e.key);
      row.first ??= e;
      if (e.mine) { sent++; row.sent++; }
      if (e.fan) { incoming++; row.incoming++; }
      if (e.delay !== null) {
        delays.push(e.delay);
        if (!row.slow || e.delay > row.slow.delay!) row.slow = e;
        if (e.delay > REPLY_NORM_SECONDS) long++;
      }
    }
    for (const w of index[minute]!.waits) {
      if (w.from >= times.to || w.to <= times.from) continue;
      const row = context(w.key);
      // A long wait that ended earlier must not hide a second, still unanswered turn.
      if (!row.wait || (stillWaiting(w) !== stillWaiting(row.wait)
        ? stillWaiting(w) : Math.min(w.to, times.to) - w.from > Math.min(row.wait.to, times.to) - row.wait.from)) row.wait = w;
    }
  }
  const rows = new Map<string, IntervalChat>();
  for (const [key, row] of chats) {
    const w = row.wait;
    const held = !!w && stillWaiting(w);
    if (held && w.his) open++;
    const wait = w ? Math.round((Math.min(w.to, times.to) - w.from) / 1000) : 0;
    const delay = row.slow?.delay ?? 0;
    const summary = row.incoming + " вх. · " + row.sent + " исх.";
    const note = held ? "Ждёт " + waitText(wait) + (w.his ? "" : " · у коллеги") : row.slow ? "Ответ за " + waitText(delay)
      : w ? "Ждал " + waitText(wait) : summary;
    rows.set(key, {
      priority: Math.max(delay, wait) + Math.min(row.incoming + row.sent, 30) / 60,
      note: note === summary || !row.first ? note : note + " · " + summary,
      at: held && w ? w.from : row.slow?.at ?? row.first?.at ?? w!.from,
      focus: held ? w.focus : row.slow?.ref ?? row.first?.ref ?? w?.focus ?? null,
    });
  }
  return { rows, sent, incoming, replies: delays.length, median: shiftReviewMedian(delays), long, open,
    pace: sent * 10 / lengthOf(span) };
}
export type Interval = ReturnType<typeof intervalOf>;
