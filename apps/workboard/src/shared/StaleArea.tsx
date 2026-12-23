import type { ReactNode } from "react";
import { cx } from "@agency_hub_core/ui";
import { formatDayRange } from "@agency_hub_core/ui/format";
import type { PeriodDays } from "./stalePeriod";
import "./stale-area.css";

/**
 * Numbers of the period before, while the one just picked loads (`stalePeriod.ts`): they stay in place, pale and
 * `inert`, and a line over them says which days they are of. The period's control stands outside, so another period can
 * be picked at once. `stale: null` — the area is its children, nothing more.
 */
export function StaleArea({ stale, next, quiet = false, layout = "block", children }: {
  /** The dates of what is shown, from the answer itself. */
  stale: PeriodDays | null;
  /** The period being loaded, in words. */
  next?: string;
  /** A second area of the same screen: the line is said once, in the first. */
  quiet?: boolean;
  /** How its children stand: as in a plain block, in the parent's column with its gap, or on the parent's grid. */
  layout?: "block" | "stack" | "grid";
  children: ReactNode;
}) {
  return (
    <div className={cx("wb-stale", layout !== "block" && `wb-stale--${layout}`)}>
      {stale !== null && !quiet && (
        <div className="wb-stale__rail">
          <p role="status" className="wb-stale__line">
            <b>Пока показаны {formatDayRange(stale.from, stale.to)}</b>
            {next !== undefined && <span>Загружаем {next}</span>}
          </p>
        </div>
      )}
      <div className="wb-stale__body" inert={stale !== null} aria-busy={stale !== null}>{children}</div>
    </div>
  );
}
