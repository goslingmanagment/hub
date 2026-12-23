import type { WbCustomFan } from "./custom.ts";

/**
 * A custom with no order, while the board shows it: open, or dismissed by an agent in the last two weeks. The key is its
 * number, the page is the row's own.
 */
export interface WbFindingDoc {
  review?: {
    verdict: "waiting" | "reply" | "delivery" | "order" | "lead" | "unclear";
    at: string;
    proofAt: string | null;
    proof: string | null;
    code: string | null;
    file?: { at: string; caption: string | null } | undefined;
  } | undefined;
  source: "sale" | "fan_chat" | "work_chat" | "model_group" | "shift_report";
  ref: string;
  pageLabel: string | null;
  fan: WbCustomFan | null;
  amountMills: number | null;
  quote: string | null;
  happenedAt: string;
  status: "open" | "recorded" | "linked" | "dismissed";
  orderCode: string | null;
  dismissReason: "not_custom" | "sexting" | "unused" | "duplicate" | "test" | "not_asked" | "delivered" | "not_agreed" | null;
  resolvedAt: string | null;
  /** The agent key that resolved it, named by the board's row; null — a person, the system, or open. */
  resolvedByKeyId: number | null;
  createdAt: string;
}
