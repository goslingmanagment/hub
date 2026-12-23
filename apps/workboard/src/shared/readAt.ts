import { useRef } from "react";

/**
 * When the answer on screen was read (`Freshness`). A read that keeps the period before (`stalePeriod.ts`) says no time
 * of the answer it keeps: that time stays with its numbers, else the header's line is a row shorter on a phone until the
 * next answer.
 */
export function useReadAt(read: { dataUpdatedAt: number; isPlaceholderData: boolean }): number {
  const last = useRef(0);
  if (!read.isPlaceholderData) last.current = read.dataUpdatedAt;
  return last.current;
}
