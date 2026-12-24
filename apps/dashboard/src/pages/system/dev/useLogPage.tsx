import { useRef, useState } from "react";
import { Pagination } from "@/components/shared/Pagination";
import { isHubBeta } from "@/lib/hubEdition";

/** Slice the fetched history only after searching the full response. */
export function useLogPage(scope: string, total: number) {
  const top = useRef<HTMLDivElement>(null);
  const [cursor, setCursor] = useState({ scope, offset: 0 });
  const limit = 15;
  const offset = cursor.scope === scope && cursor.offset < total ? cursor.offset : 0;
  if (cursor.scope !== scope || cursor.offset !== offset) setCursor({ scope, offset });
  const paged = isHubBeta && total > limit;
  return {
    top,
    start: paged ? offset : 0,
    end: paged ? offset + limit : total,
    footer: paged && (
      <Pagination offset={offset} total={total} limit={limit} onPageChange={(next) => {
        setCursor({ scope, offset: next });
        top.current?.scrollIntoView({ block: "start" });
        top.current?.focus({ preventScroll: true });
      }} />
    ),
  };
}
