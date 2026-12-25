import { useQuery } from "@tanstack/react-query";
import { kernel } from "@/api/sdk";
import { enginePageStatus } from "@/pages/settings/engine/enginePageSummary";
import { engineStatusState } from "@/pages/settings/engine/engineDisplay";
import { collectionWord, COLLECTION_STATUS, type StatusWord } from "@agency_hub_core/ui/statusWords";

const reread = { refetchInterval: 60_000, meta: { suppressGlobalError: true } };

/**
 * How a Fansly page is collected: a word (null while it is read) and why, by the same function that counts
 * «Нужен вход» on Главная, so the two never disagree. Re-read once a minute while visible.
 */
export function usePageCollection(pageLabel: string): { word: StatusWord | null; reason: string | null } {
  const blocks = useQuery({
    queryKey: ["syncBlocks", "page", pageLabel],
    queryFn: () => kernel.pageSyncBlocks({ params: { pageLabel } }),
    ...reread,
  });
  const engine = useQuery({ queryKey: ["syncEngine", "pages"], queryFn: () => kernel.syncPages(), ...reread });
  if (!blocks.data) return { word: blocks.isError ? COLLECTION_STATUS.unknown : null, reason: null };
  const state = engine.isError
    ? { kind: "error" as const }
    : engine.data === undefined
      ? { kind: "loading" as const }
      : engineStatusState(engine.data.pages.find((item) => item?.pageLabel === pageLabel));
  const { kind, reason } = enginePageStatus(blocks.data.page, state);
  return { word: collectionWord({ platform: "fansly", kind }), reason };
}
