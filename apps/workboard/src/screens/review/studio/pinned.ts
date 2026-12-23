import { useLayoutEffect, type RefObject } from "react";

/**
 * The desk under its small chart («Переписки», chosen time, the overview scrolled past the large chart): what the whole
 * review and its summary do alike, so that one takes the other's place without a jump.
 */

type Box = RefObject<HTMLElement | null>;

/** The small chart's height stands in `--plot-height`: the desk's first row sticks right below it, however tall it grows. */
export function usePlotHeight(studio: Box, plot: Box, on: boolean, measured?: RefObject<number>) {
  useLayoutEffect(() => {
    const root = studio.current;
    const chart = plot.current;
    if (!on || !root || !chart) return;
    const size = () => {
      const { height } = chart.getBoundingClientRect();
      root.style.setProperty("--plot-height", height + "px");
      if (measured) measured.current = height;
    };
    size();
    const observer = new ResizeObserver(size);
    observer.observe(chart);
    return () => observer.disconnect();
  }, [studio, plot, on, measured]);
}

/** Brings the desk to the window's top, once per `request` (0 asks for nothing). */
export function useAlign(studio: Box, request: number) {
  useLayoutEffect(() => {
    if (!request) return;
    const handle = requestAnimationFrame(() => {
      if (!studio.current) return;
      const delta = studio.current.getBoundingClientRect().top;
      if (Math.abs(delta) > 3) window.scrollTo({ top: Math.max(0, window.scrollY + delta), behavior: "instant" });
    });
    return () => cancelAnimationFrame(handle);
  }, [studio, request]);
}
