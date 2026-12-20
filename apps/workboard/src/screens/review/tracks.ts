import { PACE_WINDOW_MINUTES, REPLY_WINDOW_MINUTES } from "@agency_hub_core/ui/shiftReview";
import type { ReviewIndex } from "./data.js";
import { MIN, clip, type Span } from "./interval.js";

export function tracks({ minutes }: ReviewIndex, width: number) {
  let total = 0;
  const counts = minutes.map((m) => m.sent - m.sentHi);
  const pace = counts.map((n, i) => {
    total += n - (counts[i - width] ?? 0);
    return width === PACE_WINDOW_MINUTES ? minutes[i]!.pace - minutes[i]!.paceHi : total;
  });
  const reply = minutes.map((m) => m.replyMedian !== null ? m.replyMedianSeconds : null);
  const waiting = minutes.map((m) => m.waiting + m.waitingOpen);
  const open = minutes.map((m) => m.waitingOpen);
  const sent = counts.reduce((sum, n) => sum + n, 0);
  const average = sent * width / minutes.length;
  const scale = (values: (number | null)[], floor: number) => values.reduce<number>((max, n) => Math.max(max, n ?? 0), floor);
  const top = { pace: scale(pace, 4), reply: scale(reply, 600), waiting: scale(waiting, 4) };
  function peak(values: readonly (number | null)[], size: number): Span | null {
    let pos = -1;
    for (const [i, n] of values.entries()) if (n !== null && n > (values[pos] ?? 0)) pos = i;
    return pos < 0 ? null : { from: Math.max(0, pos + 1 - size), to: pos + 1 };
  }
  let drop: Span | null = null;
  let largest = 0;
  for (let i = width * 2 - 1; i < pace.length; i++) {
    const diff = pace[i - width]! - pace[i]!;
    if (diff <= largest) continue;
    largest = diff;
    drop = { from: i - width + 1, to: i + 1 };
  }
  const landmarks = { drop, peak: peak(pace, width), median: peak(reply, REPLY_WINDOW_MINUTES), queue: peak(waiting, 10) };
  return { pace, reply, waiting, open, top, average, sent, landmarks };
}

export type Tracks = ReturnType<typeof tracks>;
export function path(values: readonly (number | null)[], max: number, area = false) {
  let start = -1;
  let d = "";
  for (let i = 0; i <= values.length; i++) {
    const n = values[i];
    if (n != null) {
      const y = 94 - n * 85 / max;
      d += (start < 0 ? "M" : "L") + (i + 0.5) + " " + y.toFixed(2);
      if (start < 0) start = i;
    } else if (start >= 0) {
      if (i - start === 1) d += "h0.5";
      if (area) d += "V94H" + (start + 0.5) + "Z";
      start = -1;
    }
  }
  return d;
}

export function asMinutes({ minutes }: ReviewIndex, from: number, to: number) {
  const zero = minutes[0]!.at;
  return clip({ from: Math.floor((from - zero) / MIN), to: Math.ceil((to - zero) / MIN) }, minutes.length);
}

export function marks(index: ReviewIndex) {
  const { minutes, shift, sales } = index;
  const zero = minutes[0]!.at;
  const point = (at: number) => Math.max(0, Math.min(minutes.length - 1, Math.floor((at - zero) / MIN)));
  const pauses = shift.pauses.map((p) => asMinutes(index, p.from, p.to));
  const breaks = (shift.pausePolicy?.breaks ?? []).map((p) => ({ ...asMinutes(index, p.from, p.to), kind: p.kind }));
  const dots = new Map<number, number>();
  for (const sale of sales) {
    const i = point(sale.at);
    dots.set(i, (dots.get(i) ?? 0) + 1);
  }
  const ticks = [0];
  const stride = [5, 10, 15, 30, 60, 120, 180, 240, 360].find((n) => minutes.length <= n * 9) ?? 720;
  for (let i = 1; i < minutes.length; i++) {
    if (i >= stride / 2 && minutes.length - i >= stride / 2 && (zero / MIN + 180 + i) % stride === 0) ticks.push(i);
  }
  if (minutes.length > 1) ticks.push(minutes.length);
  return { pauses, breaks, dots, ticks };
}
