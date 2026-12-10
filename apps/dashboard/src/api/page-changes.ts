import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { PageChangeApproveBody, PageChangePrepareBody } from "@agency_hub_core/contracts";

import { kernel } from "./sdk.js";

/**
 * Page management (`/admin/pages/:label/page-changes`, the owner's): what Hub knows of a Fansly page's face, its
 * switches, and the change sets — prepared, approved, written step by step by the page's browser. Every write
 * refreshes the page's state and its sets: an approval changes the switches' numbers, an undo adds a set.
 */

const keyOf = (pageLabel: string) => ["pageManage", pageLabel] as const;

export function usePageManageState(pageLabel: string) {
  return useQuery({
    meta: { suppressGlobalError: true },
    queryKey: [...keyOf(pageLabel), "state"],
    queryFn: () => kernel.adminPageManageState({ params: { pageLabel } }),
    enabled: pageLabel.length > 0,
  });
}

/** Every set of the page, newest first (the screen picks the open ones itself: a stopped set may wait for the owner). */
export function usePageChangeSets(pageLabel: string) {
  return useQuery({
    meta: { suppressGlobalError: true },
    queryKey: [...keyOf(pageLabel), "sets"],
    queryFn: () => kernel.adminPageChangeList({ params: { pageLabel }, query: { status: "all", limit: 50 } }),
    enabled: pageLabel.length > 0,
    // A running set moves on its own: its steps are read again while the screen is open.
    refetchInterval: (query) => (query.state.data?.sets.some((set) => set.status === "approved" || set.status === "running") ? 15_000 : false),
  });
}

function useWrite<T, R>(pageLabel: string, write: (input: T) => Promise<R>) {
  const qc = useQueryClient();
  return useMutation({
    meta: { suppressGlobalError: true },
    mutationFn: write,
    onSettled: () => qc.invalidateQueries({ queryKey: keyOf(pageLabel) }),
  });
}

export function usePageManageSwitch(pageLabel: string) {
  return useWrite(pageLabel, (body: { enabled: boolean; clearAutostop?: boolean }) => kernel.adminPageManageSwitch({ params: { pageLabel }, body }));
}

export function usePreparePageChange(pageLabel: string) {
  return useWrite(pageLabel, (body: PageChangePrepareBody) => kernel.adminPageChangePrepare({ params: { pageLabel }, body }));
}

export function useApprovePageChange(pageLabel: string) {
  return useWrite(pageLabel, ({ id, body }: { id: number; body: PageChangeApproveBody }) => kernel.adminPageChangeApprove({ params: { pageLabel, id }, body }));
}

export function useDiscardPageChange(pageLabel: string) {
  return useWrite(pageLabel, ({ id, reason }: { id: number; reason: string }) => kernel.adminPageChangeDiscard({ params: { pageLabel, id }, body: { reason } }));
}

export function useResolvePageChange(pageLabel: string) {
  return useWrite(pageLabel, ({ id, body }: { id: number; body: { changeId: number; outcome: "applied" | "not_applied"; reason: string } }) => kernel.adminPageChangeResolve({ params: { pageLabel, id }, body }));
}

export function useUndoPageChange(pageLabel: string) {
  return useWrite(pageLabel, ({ id, body }: { id: number; body: { reason: string; idempotencyKey: string } }) => kernel.adminPageChangeUndo({ params: { pageLabel, id }, body }));
}
