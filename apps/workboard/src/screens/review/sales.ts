import { shiftReviewMinePpv, type ShiftReviewChat } from "@agency_hub_core/contracts";
import type { ReviewSale } from "./contract.js";

/**
 * The shift's money events on its pulse: the chatter's own PPVs bought (`shiftReviewMinePpv`, as the totals and the
 * chats count them: a mailing's is no one's) whose price is known, and the fans' tips. Oldest first in each chat. Pure.
 */
export function pulseSalesOf(chats: readonly ShiftReviewChat[]): ReviewSale[] {
  const sales: ReviewSale[] = [];
  for (const chat of chats) {
    for (const message of chat.messages) {
      if (!message.inShift) continue;
      if (shiftReviewMinePpv(message) && message.bought === true && message.priceMills !== null) {
        sales.push({ at: Date.parse(message.at), chat: chat.key, mills: Number(message.priceMills), kind: "bought" });
      }
      if (message.side === "fan" && message.tipMills !== null && Number(message.tipMills) > 0) {
        sales.push({ at: Date.parse(message.at), chat: chat.key, mills: Number(message.tipMills), kind: "tip" });
      }
    }
  }
  return sales;
}
