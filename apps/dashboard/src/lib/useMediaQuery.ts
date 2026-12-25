import { useMemo, useSyncExternalStore } from "react";

/** Match CSS when the amount of data or navigation changes with the viewport. */
export function useMediaQuery(query: string) {
  const media = useMemo(() => {
    const list = typeof window.matchMedia === "function" ? window.matchMedia(query) : null;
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
