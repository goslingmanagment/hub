import { countWbAudit, listOpsMetricSamplesSince, listWbKindSizes, listWbRowLags, readWbKinds, type WbQuantiles } from "@agency_hub_core/db";
import type { WbLane } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { WB_DAY_KIND } from "./days.ts";
import { workboardDays, workboardQueues } from "./health.ts";
import { WB_KINDS } from "./registry.ts";

const LANES: readonly WbLane[] = ["chat", "work"];

/**
 * `cli workboard:lag`: what waits now, how long the marks have waited (the golden signals take the oldest one's age every
 * minute), how long a row took from its mark, how much the rows weigh, what the journal took down. A row counts by its last
 * writing, and its time is taken when it is written: its transaction is committed some milliseconds later. A row made of
 * a day's sales counts from the day computed.
 */
export async function workboardLag(app: Pick<AppContext, "db">, hours: number, now: Date = new Date()): Promise<string> {
  const since = new Date(now.getTime() - hours * 3_600_000);
  const [queues, days, lags, sizes, kinds, journal, ...ages] = await Promise.all([
    workboardQueues(app.db, WB_KINDS, now), workboardDays(app.db, now), listWbRowLags(app.db, since), listWbKindSizes(app.db),
    readWbKinds(app.db), countWbAudit(app.db, since),
    ...LANES.map((lane) => listOpsMetricSamplesSince(app.db, { metric: `workboard_${lane}_mark_age`, quantile: "p95", since })),
  ]);
  const lagOf = (lane: WbLane, kind: string | null) => lags.find((lag) => lag.lane === lane && lag.kind === kind);
  return [
    `The last ${hours} h`,
    "",
    table(["lane", "marks", "asked", "put off", "oldest", "mark's age p50", "p95", "max", "mark to row p50", "p95", "max", "rows"], LANES.map((lane, index) => {
      const queue = queues[lane];
      return [
        lane, String(queue.marks), String(queue.asked), String(queue.putOff), ms(queue.oldestMs), ...spread(quantiles(ages[index]!.map((sample) => sample.valueMs))),
        ...spread(lagOf(lane, null)), String(lagOf(lane, null)?.count ?? 0),
      ];
    })),
    "",
    days.days === 0 ? "No day of sales waits to be computed" : `Days of sales to compute: ${days.days}, the oldest waits ${ms(days.oldestMs)}`,
    "",
    table(["kind", "lane", "mark to row p50", "p95", "max", "rows", "living", "gone", "bytes p50", "p95", "MB", "state"], [...kinds.values()]
      .filter((kind) => kind.kind !== WB_DAY_KIND).sort((left, right) => left.lane.localeCompare(right.lane) || left.kind.localeCompare(right.kind)).map((kind) => {
        const lag = lagOf(kind.lane, kind.kind);
        const size = sizes.find((one) => one.kind === kind.kind);
        return [
          kind.kind, kind.lane, ...spread(lag), String(lag?.count ?? 0), String(size?.rows ?? 0), String(size?.tombstones ?? 0),
          String(Math.round(size?.p50Bytes ?? 0)), String(Math.round(size?.p95Bytes ?? 0)), ((size?.totalBytes ?? 0) / 1_048_576).toFixed(1),
          kind.rebuilding || kind.filledFrom === null ? "computed anew" : `${kind.verified ? "verified" : "not verified"}, right for ${kind.verifiedAt?.toISOString() ?? "—"}`,
        ];
      })),
    "",
    journal.length === 0 ? "The journal took nothing down"
      : table(["kind", "journal", "times", "open"], journal.map((one) => [one.kind, one.what, String(one.count), String(one.open)])),
  ].join("\n");
}

export const ms = (value: number) => (value < 10_000 ? `${Math.round(value)} ms` : `${Math.round(value / 1_000)} s`);
const spread = (of: Omit<WbQuantiles, "count"> | undefined) => (of === undefined ? ["—", "—", "—"] : [ms(of.p50Ms), ms(of.p95Ms), ms(of.maxMs)]);

function quantiles(values: readonly number[]): Omit<WbQuantiles, "count"> | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((left, right) => left - right);
  const at = (share: number) => sorted[Math.min(sorted.length - 1, Math.floor(share * sorted.length))]!;
  return { p50Ms: at(0.5), p95Ms: at(0.95), maxMs: at(1) };
}

export function table(head: readonly string[], rows: readonly (readonly string[])[]): string {
  const lines = [head, ...rows];
  const widths = head.map((_, column) => Math.max(...lines.map((line) => line[column]!.length)));
  return lines.map((line) => line.map((cell, column) => cell.padEnd(widths[column]!)).join("  ").trimEnd()).join("\n");
}
