import { parseCustomOrderCode, seesOrder, stepsFor, type CustomOrderAction } from "../../custom-order-rules.ts";
import type { WbBuilder } from "../builder.ts";
import { customBoardOf, customOrderAt, customRightsOf, customViewerOfRows } from "../customs.ts";
import type { WbCustomDetailDoc } from "../kinds/custom.ts";

type Detail = Omit<WbCustomDetailDoc, "card" | "history">;
type HistoryItem = Omit<WbCustomDetailDoc["history"][number], "agentKeyId">;

export interface WbCustomOrderDetail extends Detail {
  order: ReturnType<typeof customOrderAt> & { card: WbCustomDetailDoc["card"] };
  history: HistoryItem[];
  actions: CustomOrderAction[];
  serverNow: string;
}

/** An order with everything of it. Null — there is none of this code, or none the reader sees. */
export const customOrderBuilder: WbBuilder<{ code: string }, WbCustomOrderDetail | null> = {
  operation: "customOrder",
  build(rows, query, viewer, now) {
    const id = parseCustomOrderCode(query.code);
    if (id === null) return null;
    const board = customBoardOf(rows);
    const [row, detail] = [rows.one("custom", String(id)), rows.one("customDetail", String(id))];
    if (row === null || detail === null) return null;
    const me = customViewerOfRows(viewer, board);
    if (!seesOrder(me, { pageId: row.p ?? null })) return null;
    const { volume: _volume, fanName: _name, changes: _changes, ...held } = row.x;
    const { card, history, ...rest } = detail.x;
    return {
      ...rest,
      order: { ...customOrderAt(id, held, now), card },
      history: history.map(({ agentKeyId, ...item }) => ({ ...item, actor: agentKeyId === null ? item.actor : board.agents[agentKeyId] ?? null })),
      actions: stepsFor(me, customRightsOf(row)),
      serverNow: now.toISOString(),
    };
  },
};
