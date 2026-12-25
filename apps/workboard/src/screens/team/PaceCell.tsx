import type { PaceCounts } from "@agency_hub_core/shared";
import { Tooltip } from "@agency_hub_core/ui";
import { formatCount, formatDuration } from "@agency_hub_core/look/format";
import { ruPlural } from "@agency_hub_core/look/plural";
import { formatPace, shiftPace } from "@/shared/metrics";

/** The same rate and its underlying counts for one shift or the whole period. */
export function PaceCell({ numbers, missing }: { numbers: PaceCounts | undefined; missing: string }) {
  const { paceMessages, paceMinutes } = numbers ?? {};
  const hint = paceMessages === undefined || !paceMinutes
    ? missing
    : `${formatCount(paceMessages)} ${ruPlural(paceMessages, "личное сообщение", "личных сообщения", "личных сообщений")} за ${formatDuration(paceMinutes)} с учётом пауз. Без рассылок и Hi.`;
  return <Tooltip content={hint} align="end"><span>{formatPace(shiftPace(numbers))}</span></Tooltip>;
}
