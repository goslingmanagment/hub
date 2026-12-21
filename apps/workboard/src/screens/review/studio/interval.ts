import type { Shift, Pulse, Range } from "./types.js";
import { bounds, middle, bucketOf, minute as min } from "./conversation.js";

const maxOf = (xs: number[]) => Math.max(0, ...xs);
export const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
export function windowStats(p: Pulse, s: Shift, range: Range) {
  const [a, b] = range ?? [0, p.points.length],
    values = p.points.slice(a, b),
    { from, to } = bounds(p, range);
  const raw = p.exact.slice(a, b).flat();
  const bins = [0, 0, 0, 0, 0, 0, 0];
  for (const n of raw) {
    const i = bucketOf(n);
    bins[i] = (bins[i] ?? 0) + 1;
  }
  const replies = sum(bins),
    sent = sum(values.map((x) => x[6])),
    hi = sum(values.map((x) => x[7])),
    incoming = sum(values.map((x) => x[8])),
    pace = (sent * 10) / Math.max(1, values.length);
  const median = middle(raw);
  const paused = p.pauses.reduce((acc, q) => acc + Math.max(0, Math.min(to, q.to) - Math.max(from, q.from)), 0) / min;
  const purchases = s.sales.filter(
    (v) => Date.parse(v.at) >= from && (Date.parse(v.at) < to || (to === p.end && Date.parse(v.at) === to)),
  );
  const sales = sum(purchases.map((x) => x.netMills));
  return {
    a,
    b,
    from,
    to,
    bins,
    replies,
    sent,
    hi,
    incoming,
    pace,
    median,
    paused,
    purchases,
    sales,
    peak: maxOf(values.map((q) => q[0])),
    maxQueue: maxOf(values.map((q) => q[3] + q[4])),
    within: sum(bins.slice(0, 5)),
  };
}
