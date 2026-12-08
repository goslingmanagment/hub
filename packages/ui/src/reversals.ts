import type { SaleReversalStatus } from "@agency_hub_core/contracts";

/**
 * Shared presentation helper for a sale's chargeback/refund reversal badge
 * (Workboard shift report rows and SaleChain). Pure, no React.
 */

export interface SaleReversalBadge {
  text: string;
  tone: "warning" | "danger" | "neutral";
}

const STATUS_WORDS: Readonly<Record<SaleReversalStatus["status"], string>> = {
  pending: "ждёт решения",
  deducted: "вычтен",
  agency: "на агентстве",
};

const STATUS_TONE: Readonly<Record<SaleReversalStatus["status"], SaleReversalBadge["tone"]>> = {
  pending: "warning",
  deducted: "danger",
  agency: "neutral",
};

/** «Чарджбэк · вычтен · FanName» / «Возврат · ждёт решения». */
export function saleReversalBadge(reversal: SaleReversalStatus): SaleReversalBadge {
  const kind = reversal.kind === "refund" ? "Возврат" : "Чарджбэк";
  const status = STATUS_WORDS[reversal.status];
  const fan = reversal.fanName?.trim() ? ` · ${reversal.fanName.trim()}` : "";
  return {
    text: `${kind} · ${status}${fan}`,
    tone: STATUS_TONE[reversal.status],
  };
}
