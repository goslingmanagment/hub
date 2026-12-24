import { useEffect, useLayoutEffect, useRef } from "react";
import { useLocation } from "react-router";
import { restoreTraffic } from "@/lib/trafficNavigation";

/** A short loading skeleton can prevent the last account from reaching
 * the top of the viewport. Anchor it once its report has a real height.
 * Keep the scroll position for sorts, filters and chart interactions. */
export function useRestore(view: string, ready: boolean) {
  const { search } = useLocation();
  const prior = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!ready || prior.current === view) return;
    prior.current = view;
    const report = document.getElementById("tc-report");
    const entry = report?.querySelector(".tf-disclose[aria-expanded=true]");
    (entry ?? report?.closest(".tc-choice"))?.scrollIntoView({ block: "start" });
  }, [ready, view]);
  useEffect(() => {
    if (!ready) return;
    const frame = requestAnimationFrame(() => restoreTraffic(search));
    return () => cancelAnimationFrame(frame);
  }, [ready, search]);
}
