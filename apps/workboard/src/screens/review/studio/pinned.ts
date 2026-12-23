import { useLayoutEffect, type RefObject } from "react";

/**
 * The desk under its small chart («Переписки», chosen time, the overview scrolled past the large chart): what the whole
 * review and its summary do alike, so that one takes the other's place without a jump.
 */

type Box = RefObject<HTMLElement | null>;

/** Where a reader is in the summary's conversations: the whole review takes them over from there. */
export interface Reading {
  /** The list's scroll. */
  list: number;
  /** Where the chosen row stands on the screen; null when none is chosen or it is out of sight. */
  row: number | null;
  /** The first message in sight, and where it stands. */
  message: { ref: string; top: number } | null;
  /** What held the keyboard's focus. */
  focus: "search" | "list" | "dialog" | null;
}

export function readingIn(desk: HTMLElement): Reading | null {
  const list = desk.querySelector<HTMLElement>(".cThreadList");
  if (!list) return null;
  const frame = list.getBoundingClientRect();
  const row = list.querySelector("[aria-current]")?.getBoundingClientRect();
  const dialog = desk.querySelector(".cMessages");
  const edge = dialog?.getBoundingClientRect().top ?? 0;
  const focused = document.activeElement;
  const first = [...(dialog?.querySelectorAll<HTMLElement>("[data-ref]") ?? [])].find((one) => one.getBoundingClientRect().bottom > edge + 8);
  return {
    list: list.scrollTop,
    row: row && row.bottom > frame.top && row.top < frame.bottom ? row.top : null,
    message: first ? { ref: first.dataset.ref!, top: first.getBoundingClientRect().top } : null,
    focus: !focused || !desk.contains(focused) ? null
      : list.contains(focused) ? "list" : dialog?.contains(focused) ? "dialog" : focused.matches("input") ? "search" : null,
  };
}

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

/** Brings the desk to the window's top, once per `request` (0 asks for nothing). A reader taken over (`reading`) is left where they are. */
export function useAlign(studio: Box, request: number, reading?: RefObject<Reading | null>) {
  useLayoutEffect(() => {
    if (!request || reading?.current) return;
    const handle = requestAnimationFrame(() => {
      if (!studio.current) return;
      const delta = studio.current.getBoundingClientRect().top;
      if (Math.abs(delta) > 3) window.scrollTo({ top: Math.max(0, window.scrollY + delta), behavior: "instant" });
    });
    return () => cancelAnimationFrame(handle);
  }, [studio, request, reading]);
}
