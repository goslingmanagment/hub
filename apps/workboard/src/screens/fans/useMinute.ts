import { useState } from "react";
import { useRowsTab } from "@/shared/rows/useBuilt";

const minuteOf = (at: string) => at.slice(0, 16);

/**
 * The moment a list says «2 ч назад» of. An answer of rows is of another moment with every change of any row: were each line
 * told of it, one message would draw the whole list again. So the moment moves on the minute, as the words do. An answer
 * of Hub is told as it came.
 */
export function useMinute(asOf: string): string {
  const ofRows = useRowsTab() !== null;
  const [held, hold] = useState(asOf);
  const moved = held !== asOf && (!ofRows || minuteOf(held) !== minuteOf(asOf));
  if (moved) hold(asOf);
  return moved ? asOf : held;
}
