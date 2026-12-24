import { useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { isHubBeta } from "@/lib/hubEdition";
import { DayLine } from "./DayLine.js";
import type { DaySlot } from "./trafficDays.js";

export interface WeeksChartWeek {
  /** «3–9 нояб.». */
  label: string;
  /** «12 фанов». */
  text: string;
  /** «2 дня без чтения», quiet under the dates. */
  note?: string | null;
  running: boolean;
}

/**
 * Several weeks of a day line with each week's sum under it: the page of one source (the page of one link draws
 * the same parts in its own file). The plot draws the weeks and today's band; a narrow sheet scrolls it sideways,
 * opening on the latest weeks.
 */
export function WeeksChart({ slots, values, hints, max, weeks, title, format }: {
  slots: readonly DaySlot[];
  values: ReadonlyArray<number | null>;
  hints: ReadonlyArray<string | null>;
  max: number;
  weeks: readonly WeeksChartWeek[];
  title: string;
  format?: (value: number) => string;
}) {
  const todayIndex = slots.findIndex((slot) => slot.when === "today");
  const style = { "--ts-slots": slots.length, "--ts-today": todayIndex } as CSSProperties;
  const scroller = useRef<HTMLDivElement>(null);
  const count = weeks.length;
  const [visible, setVisible] = useState(count);
  const [first, setFirst] = useState(0);
  const scrollable = isHubBeta && visible > 0 && visible < count;

  // Fit whole weeks, including their captions. Keep native touch scrolling
  // and give keyboard and mouse users the same one-week step.
  useLayoutEffect(() => {
    const box = scroller.current;
    if (!isHubBeta || !box) return;
    const measure = () => setVisible(Math.min(count, Math.max(1, Math.floor(box.clientWidth / 119))));
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    measure();
    return () => observer.disconnect();
  }, [count]);
  useLayoutEffect(() => {
    const box = scroller.current;
    if (!box) return;
    box.scrollLeft = box.scrollWidth;
    setFirst(Math.max(0, count - visible));
  }, [count, visible]);

  function move(index: number) {
    const box = scroller.current;
    if (box) box.scrollLeft = index * box.clientWidth / visible;
  }
  if (scrollable) style.width = `${100 * count / visible}%`;
  return (
    <>
      {scrollable && (
        <div className="tl-week-controls" role="group" aria-label="Недели на графике">
          <button type="button" className="btn btn-icon" aria-label="На неделю раньше" disabled={first === 0} onClick={() => move(first - 1)}>
            <ChevronLeft size={17} aria-hidden />
          </button>
          <span aria-live="polite" aria-atomic="true">Недели {first + 1}{visible > 1 && `–${first + visible}`} из {count}</span>
          <button type="button" className="btn btn-icon" aria-label="На неделю позже" disabled={first + visible >= count} onClick={() => move(first + 1)}>
            <ChevronRight size={17} aria-hidden />
          </button>
        </div>
      )}
      <div className="tl-chart-scroll" ref={scroller} onScroll={scrollable ? (event) => {
        const box = event.currentTarget;
        if (box.clientWidth) setFirst(Math.max(0, Math.min(count - visible, Math.round(box.scrollLeft * visible / box.clientWidth))));
      } : undefined}>
        <div className="tl-chart" style={style}>
          <div className="ts-plot">
            <DayLine values={values} slots={slots} max={max} size="page" labels="weekPeak" area hints={hints} title={title} {...(format ? { format } : {})} />
          </div>
          <div className="ts-plot tl-weeks">
            {weeks.map((week) => (
              <div key={week.label} className={week.running ? "tl-week tl-week-running" : "tl-week"}>
                <span className="tl-week-sum">{week.text}</span>
                <span className="tl-week-dates">{week.label}{week.running ? ", идёт" : ""}</span>
                {week.note && <span className="tl-week-note">{week.note}</span>}
              </div>
            ))}
          </div>
        </div>
      </div>
    </>
  );
}
