import { mayResolveCustomFinding, type CustomViewer } from "../../custom-order-rules.ts";
import type { WbBuilder } from "../builder.ts";
import { byNewest, customBoardOf, customViewerOfRows } from "../customs.ts";
import type { WbCustomBoardDoc } from "../kinds/custom.ts";
import type { WbFindingDoc } from "../kinds/finding.ts";
import type { WireRow } from "../types.ts";

/** How long a custom an agent dismissed may be brought back by a person. */
export const CUSTOM_FINDING_DISMISSED_DAYS = 14;
const LIMIT = 500;

export type WbCustomFinding = Omit<WbFindingDoc, "resolvedByKeyId"> & { id: number; resolvedByAgent: string | null };

export interface WbCustomFindingsList {
  findings: WbCustomFinding[];
  dismissedByAgent: WbCustomFinding[];
  serverNow: string;
}

/** The findings the reader may resolve: the open ones, and those an agent dismissed lately; the newest first. */
export function customFindingsShown(rows: readonly WireRow<"finding">[], viewer: CustomViewer, board: WbCustomBoardDoc, now: Date) {
  const since = now.getTime() - CUSTOM_FINDING_DISMISSED_DAYS * 86_400_000;
  const mine = rows.filter((row) => mayResolveCustomFinding(viewer, { pageId: row.p ?? null })).map(({ i, x }): WbCustomFinding => {
    const { resolvedByKeyId, ...finding } = x;
    return { ...finding, id: Number(i), resolvedByAgent: resolvedByKeyId === null ? null : board.agents[resolvedByKeyId] ?? "агент" };
  });
  return {
    open: mine.filter((finding) => finding.status === "open").sort(byNewest((finding) => finding.happenedAt)).slice(0, LIMIT),
    dismissed: mine.filter((finding) => finding.status === "dismissed" && Date.parse(finding.resolvedAt ?? "") >= since)
      .sort(byNewest((finding) => finding.resolvedAt)).slice(0, LIMIT),
  };
}

export const customFindingsListBuilder: WbBuilder<Record<never, never>, WbCustomFindingsList> = {
  operation: "customFindingsList",
  build(rows, _query, viewer, now) {
    const found = rows.of("finding");
    const board = customBoardOf(rows);
    const { open, dismissed } = customFindingsShown(found, customViewerOfRows(viewer, board), board, now);
    return { findings: open, dismissedByAgent: dismissed, serverNow: now.toISOString() };
  },
};
