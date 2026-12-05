import type { ChargebackRiskSummary } from "@agency_hub_core/contracts";
import { StatusBadge } from "@agency_hub_core/ui/console/StatusBadge";

const DAY = new Intl.DateTimeFormat("ru-RU", { timeZone: "Europe/Moscow", day: "2-digit", month: "2-digit", year: "numeric" });

/** «Был чарджбэк» (OnlyFans, or both) / «Был возврат» (Fansly), with the count when more than one. Pure. */
export function chargebackRiskWord(risk: ChargebackRiskSummary): string {
  const word = risk.kind === "chargeback" ? "Был чарджбэк" : "Был возврат";
  return risk.count > 1 ? `${word} ×${risk.count}` : word;
}

/** The badge's tooltip: the latest one's day (Moscow), how many on this page, whether there are others. Pure. */
export function chargebackRiskHint(risk: ChargebackRiskSummary): string {
  return [
    risk.lastAt === null ? null : `Последний: ${DAY.format(new Date(risk.lastAt))}`,
    `на этой странице: ${risk.onThisPageCount}`,
    risk.onOtherPages ? "есть на другой странице" : null,
  ].filter((part): part is string => part !== null).join(" · ");
}

/**
 * The fan (any account of the person) took money back before (0454): a red mark beside the name, never a sum, never
 * another page's name. Nothing when there is nothing to warn of.
 */
export function ChargebackRiskBadge({ risk }: { risk: ChargebackRiskSummary | null | undefined }) {
  if (!risk) return null;
  return <StatusBadge tone="broken" title={chargebackRiskHint(risk)}>{chargebackRiskWord(risk)}</StatusBadge>;
}
