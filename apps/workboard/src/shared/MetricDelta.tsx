import { Delta } from "@agency_hub_core/ui";
import { display, metrics, type Definition, type Metric } from "./personalMetrics";

/** A metric against the period before. Nothing where it stands still, or had nothing to grow from. */
export function MetricDelta({ id, now, before }: { id: Metric; now: number | null; before: number | null }) {
  const { better, points }: Definition = metrics[id];
  if (now === null || before === null || now === before || (!points && before <= 0)) return null;
  const change = points ? { points: now - before } : { pct: (100 * (now - before)) / before };
  return (
    <span className="text-13 font-medium" title={"Было " + display(id, before)}>
      <Delta better={better} {...change} />
    </span>
  );
}
