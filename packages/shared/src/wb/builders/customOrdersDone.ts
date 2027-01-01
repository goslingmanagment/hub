import { moscowDay } from "../../custom-order-rules.ts";
import type { WbBuilder } from "../builder.ts";
import { byNewest, customBoardOf, customBoardOrderOf, customRowsSeen, customViewerOfRows, type WbCustomBoardOrder } from "../customs.ts";
import { WB_CUSTOM_LIVE_DAY } from "../kinds/custom.ts";
import { CUSTOM_BOARD_LIMIT } from "./customOrdersBoard.ts";

export interface WbCustomOrdersDone {
  given: WbCustomBoardOrder[];
  closed: WbCustomBoardOrder[];
  capped: boolean;
  serverNow: string;
}

/** «Отдано, ждём слово фана», whatever its age, and «Закрыто» of the last `days`. */
export const customOrdersDoneBuilder: WbBuilder<{ days: number }, WbCustomOrdersDone> = {
  operation: "customOrdersDone",
  build(rows, query, viewer, now) {
    const since = now.getTime() - query.days * 86_400_000;
    const listed = rows.of("custom", { days: { from: moscowDay(new Date(since)), to: WB_CUSTOM_LIVE_DAY } });
    const me = customViewerOfRows(viewer, customBoardOf(rows));
    const done = customRowsSeen(listed, me)
      .map((row) => customBoardOrderOf(row, me, now))
      .filter((order) => (order.state === "given" && !order.burning) || (order.state === "closed" && Date.parse(order.stateAt) >= since))
      .sort(byNewest((order) => order.stateAt));
    const shown = done.slice(0, CUSTOM_BOARD_LIMIT);
    return {
      given: shown.filter((order) => order.state === "given"),
      closed: shown.filter((order) => order.state === "closed"),
      capped: done.length > CUSTOM_BOARD_LIMIT,
      serverNow: now.toISOString(),
    };
  },
};
