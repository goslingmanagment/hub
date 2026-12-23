import { useEffect, useState } from "react";
import { previewId } from "@/app/document";

/**
 * How a block of the home stood last time, on the visit before too, while its answer is on its way (`now` null): a block
 * that had nothing to say takes no place to give it back, and the row does not regroup. Null on a first visit.
 */
export function useLastSeen<Look extends string>(name: string, now: Look | null): Look | null {
  const key = `workboard:home-${name}`;
  const [last, setLast] = useState(() => {
    try {
      return localStorage.getItem(key) as Look | null;
    } catch {
      return null;
    }
  });
  if (now !== null && now !== last) setLast(now);
  useEffect(() => {
    if (now === null || previewId !== null) return;
    try {
      localStorage.setItem(key, now);
    } catch {
      // The next visit starts as a first one.
    }
  }, [key, now]);
  return now ?? last;
}
