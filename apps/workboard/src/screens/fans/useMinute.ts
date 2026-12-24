import { useState } from "react";

const minuteOf = (at: string) => at.slice(0, 16);

/**
 * The moment a list says «2 ч назад» of. An answer is of another moment with every change of any row: were each line told of
 * it, one message would draw the whole list again. So the moment moves on the minute, as the words do.
 */
export function useMinute(asOf: string): string {
  const [held, hold] = useState(asOf);
  const moved = minuteOf(held) !== minuteOf(asOf);
  if (moved) hold(asOf);
  return moved ? asOf : held;
}
