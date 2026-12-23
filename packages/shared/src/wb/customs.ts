import {
  CUSTOM_STATE_WORDS, customOrderCode, customOrderUrgencyOf, dueLeftDaysOf, overdueDaysOf, quickStepsFor, seesOrder,
  type CUSTOM_QUICK_ACTIONS, type CustomRightsOrder, type CustomViewer,
} from "../custom-order-rules.ts";
import type { WbRowSource } from "./rows.ts";
import type { WbViewer, WireRow } from "./types.ts";
import { WB_CUSTOM_BOARD_KEY, type WbCustomBoardDoc, type WbCustomOrder, type WbCustomPage } from "./kinds/custom.ts";

/** What the answers about customs share: an order at a moment, who looks at it, who leads whose customs. */

/** An order as every session door reads it (`customOrderSchema`), but for its card: what holds still, and what the moment adds. */
export function customOrderAt(id: number, held: WbCustomOrder, now: Date) {
  const { firstPaidAt: _first, ...order } = held;
  return {
    ...order,
    id,
    code: customOrderCode(id),
    stateWord: CUSTOM_STATE_WORDS[held.state],
    overdueDays: overdueDaysOf(held, now),
    dueLeftDays: dueLeftDaysOf(held, now),
    ...customOrderUrgencyOf(held, now),
  };
}

/** The board's own row. It is always there once the kind is computed. */
export function customBoardOf(rows: WbRowSource): WbCustomBoardDoc {
  const row = rows.one("customBoard", WB_CUSTOM_BOARD_KEY);
  if (row === null) throw new Error("The row of the customs' board is not there");
  return row.x;
}

/** The reader as the rules of customs ask about them (services/custom-orders `customViewerOf`). */
export function customViewerOfRows(viewer: WbViewer, board: WbCustomBoardDoc): CustomViewer {
  const pages = viewer.pages === null ? board.pages.map((page) => page.id) : [...viewer.pages];
  return {
    userId: viewer.userId,
    role: viewer.owner ? "owner" : viewer.role === "team_lead" ? "team_lead" : "chatter",
    pageIds: pages,
    workPageIds: viewer.assignedPages === null ? pages : [...viewer.assignedPages],
    lead: viewer.customsPages === null && !viewer.owner,
    leads: board.leads,
  };
}

export const customRightsOf = ({ p, x }: WireRow<"custom">): CustomRightsOrder => ({
  pageId: p ?? null, state: x.state, acceptedByUserId: x.acceptedByUserId, holdReason: x.holdReason, issue: x.issue, fanAskedAt: x.fanAskedAt,
});

/** The orders of these days the reader sees; `days` ends with `WB_CUSTOM_LIVE_DAY` to have the ones not ended. */
export const customRowsSeen = (rows: WbRowSource, viewer: CustomViewer, days: { from: string; to: string }): WireRow<"custom">[] =>
  rows.of("custom", { days }).filter((row) => seesOrder(viewer, { pageId: row.p ?? null }));

/** An order on the board's lists: without its card, with the steps the reader may take from the list. */
export function customBoardOrderOf(row: WireRow<"custom">, viewer: CustomViewer, now: Date): WbCustomBoardOrder {
  const { volume, fanName: _name, changes: _changes, ...held } = row.x;
  return { ...customOrderAt(Number(row.i), held, now), quickActions: quickStepsFor(viewer, customRightsOf(row)), volume };
}
export type WbCustomBoardOrder = ReturnType<typeof customOrderAt> & { quickActions?: (typeof CUSTOM_QUICK_ACTIONS)[number][] | undefined; volume: string | null };

/**
 * The board's header «Ведёт кастомы»: per model of the given pages (null — of all) who leads its check and its shooting; a
 * name null — the owner. The pages come in the order of their numbers.
 */
export function customTeamLeadsOf(pages: readonly Omit<WbCustomPage, "active">[], only: ReadonlySet<number> | null): { model: string; check: string | null; shoot: string | null }[] {
  const models = new Map<number, Omit<WbCustomPage, "active">[]>();
  for (const page of pages) if (only === null || only.has(page.id)) models.set(page.modelId, [...models.get(page.modelId) ?? [], page]);
  return [...models.values()]
    .map((own) => ({ model: own[0]!.model, check: own[0]!.check, shoot: shootByPage(own) }))
    .sort((left, right) => left.model.localeCompare(right.model));
}

/**
 * The shooting's leaders of a model's pages in one line: one name when every page has the same; else by page —
 * «Аня (lora-1), Вера (lora-2)». Null — the owner of every page.
 */
function shootByPage(pages: readonly Omit<WbCustomPage, "active">[]): string | null {
  const labels = new Map<string | null, string[]>();
  for (const page of pages) labels.set(page.shoot, [...labels.get(page.shoot) ?? [], page.label]);
  if (labels.size === 1) return pages[0]!.shoot;
  return [...labels].map(([leader, own]) => `${leader ?? "владелец"} (${own.join(", ")})`).join(", ");
}

/** The newest first; `at` of two of one moment — the greater number first. */
export const byNewest = <T extends { id: number }>(at: (one: T) => string | null) => (left: T, right: T): number =>
  Date.parse(at(right) ?? "") - Date.parse(at(left) ?? "") || right.id - left.id;
