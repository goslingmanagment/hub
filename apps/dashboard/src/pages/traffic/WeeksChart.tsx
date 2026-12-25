import { useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { IconButton } from "@agency_hub_core/ui";
import { DayLine } from "./DayLine.js";
import type { ChartView } from "./trafficDays.js";

/**
 * Several weeks of a day line with each week's sum under it: the page of one source and of one link. The plot
 * draws the weeks and today's band; a narrow sheet scrolls it sideways, opening on the latest weeks.
 */
export function WeeksChart({ chart, title, format }: { chart: ChartView; title: string; format?: ((value: number) => string) | undefined }) {
  const { slots, values, hints, max, weeks } = chart;
  const todayIndex = slots.findIndex((slot) => slot.when === "today");
  const style = { "--ts-slots": slots.length, "--ts-today": todayIndex } as CSSProperties;
  const scroller = useRef<HTMLDivElement>(null);
  const count = weeks.length;
  const [visible, setVisible] = useState(count);
  const [first, setFirst] = useState(0);
  const scrollable = visible > 0 && visible < count;

  // Fit whole weeks, including their captions. Keep native touch scrolling
  // and give keyboard and mouse users the same one-week step.
  useLayoutEffect(() => {
    const box = scroller.current;
    if (!box) return;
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
        <div className="mb-3 flex items-center justify-between gap-2 text-13 text-ink-2" role="group" aria-label="Недели на графике">
          <IconButton icon={ChevronLeft} label="На неделю раньше" variant="secondary" disabled={first === 0} onClick={() => move(first - 1)} />
          <span aria-live="polite" aria-atomic="true">Недели {first + 1}{visible > 1 && `–${first + visible}`} из {count}</span>
          <IconButton
            icon={ChevronRight}
            label="На неделю позже"
            variant="secondary"
            disabled={first + visible >= count}
            onClick={() => move(first + 1)}
          />
        </div>
      )}
      <div className="tl-chart-scroll" ref={scroller} onScroll={scrollable ? (event) => {
        const box = event.currentTarget;
        if (box.clientWidth) setFirst(Math.max(0, Math.min(count - visible, Math.round(box.scrollLeft * visible / box.clientWidth))));
      } : undefined}>
        <div className="tl-chart" style={style}>
          <div className="ts-plot">
            <DayLine values={values} slots={slots} max={max} size="page" labels="weekPeak" area hints={hints} title={title} format={format} />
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
