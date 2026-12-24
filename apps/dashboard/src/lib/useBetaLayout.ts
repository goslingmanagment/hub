import { useMemo, useSyncExternalStore } from "react";
import { isHubBeta } from "./hubEdition";

/** Match CSS when the amount of data or navigation changes with the viewport. */
export function useBetaLayout(query: string) {
  const media = useMemo(() => {
    const list = isHubBeta && typeof window.matchMedia === "function" ? window.matchMedia(query) : null;
    return {
      subscribe(notify: () => void) {
        list?.addEventListener("change", notify);
        return () => list?.removeEventListener("change", notify);
      },
      matches: () => list?.matches ?? false,
    };
  }, [query]);
  return useSyncExternalStore(media.subscribe, media.matches, () => false);
}
