import { Notice } from "@agency_hub_core/ui";
import { formatDayRange } from "@agency_hub_core/look/format";
import { PeriodSales } from "@/shared/sales/PeriodSales";
import { usePeriodSales } from "@/shared/sales/usePeriodSales";
import { SHIFT_READS_MAX_DAYS } from "@/shared/shiftsWindow";

/** The sales of the teams the viewer leads, first on their «Сегодня». */
export default function TeamSales() {
  const read = usePeriodSales({ home: true });
  const { window, cutBeforeCounting } = read;
  return (
    <>
      {window.clipped && !cutBeforeCounting && (
        <Notice title={`Продажи и смены за последние ${SHIFT_READS_MAX_DAYS} дн. периода`}>{formatDayRange(window.from, window.to)}</Notice>
      )}
      <PeriodSales read={read} />
    </>
  );
}
