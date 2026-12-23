import { useContext, useEffect, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { ShiftReportGone } from "@agency_hub_core/contracts";
import { KernelApiError } from "@agency_hub_core/ui/hubClient";
import { useMoneyOff } from "@/shared/rows/useBuilt";
import { BoardKernel } from "./data";
import { reportKey } from "./reread";
import { Ico } from "./icons";
import { salesCount } from "./model";

/**
 * The owner's word on a counted report whose shift is gone (dropped, or merged into a shift with its own report): it is
 * never made to count nothing by itself. «Оставить отчёт в силе» (refused while a merge counts the same sales in both
 * reports) or «Отменить отчёт» (refused on a paid day; asked once more, it moves money). Loaded behind the lead boundary
 * (Header.tsx, `leadOnly`): only the owner's full session reads `gone.canDecide`.
 */
export default function GoneDecisionBar({ shiftId, gone }: { shiftId: number; gone: ShiftReportGone }) {
  const kernel = useContext(BoardKernel);
  const queryClient = useQueryClient();
  // «Отменить отчёт» asks once more, for the version the board showed at the first press: a newer version, or a cancel
  // no longer possible, drops the question (never a cancel of a report the owner has not seen).
  const [askingVersion, setAskingVersion] = useState<number | null>(null);
  const canCancel = gone.canDecide && gone.counts && !gone.kept && gone.dayPaid !== true;
  useEffect(() => {
    if (askingVersion !== null && (askingVersion !== gone.version || !canCancel)) setAskingVersion(null);
  }, [askingVersion, gone.version, canCancel]);
  const asking = askingVersion !== null;
  const decide = useMutation({
    meta: { suppressGlobalError: true },
    mutationFn: ({ decision, version }: { decision: "keep" | "cancel"; version: number }) => {
      if (kernel === null) throw new Error("The board has no API client");
      return kernel.shiftReportGoneDecide({ params: { shiftId }, body: { decision, version } });
    },
    onSuccess: (report) => {
      setAskingVersion(null);
      queryClient.setQueryData(reportKey(shiftId), report);
      // «Ждут вас» and its count: the owner's matter closed with this word.
      void queryClient.invalidateQueries({ queryKey: ["matters"] });
    },
    onError: () => {
      setAskingVersion(null);
      void queryClient.invalidateQueries({ queryKey: reportKey(shiftId), exact: true });
    },
  });
  const off = useMoneyOff() || decide.isPending;
  const what = gone.state === "merged" ? "Смена слита с другой, у которой свой отчёт" : "Смена отменена";
  const error = decide.error instanceof KernelApiError
    ? String((decide.error.body as { message?: unknown } | null)?.message ?? "Не получилось: попробуйте ещё раз")
    : decide.error === null ? null : "Не получилось: попробуйте ещё раз";

  if (!gone.counts || gone.kept) {
    return (
      <div className="top-bar" role="status">
        <div className="top-bar-in">
          <Ico name={gone.kept ? "check" : "lock"} size={18} />
          <span className="t">{gone.kept ? `${what}. Вы оставили её отчёт в силе.` : `${what}. Её отчёт отменён и ничего не считает.`}</span>
        </div>
      </div>
    );
  }

  const keepBlocked = gone.overlapSales > 0;
  const cancelBlocked = gone.dayPaid === true;
  // Why a press is closed, in one line: both closed is said once, never «отмените этот» beside «отменить нельзя».
  const blockedWords = keepBlocked && cancelBlocked
    ? `${salesCount(gone.overlapSales)} уже в отчёте той смены, а день выплачен: ни оставить, ни отменить этот отчёт нельзя.`
    : keepBlocked ? `${salesCount(gone.overlapSales)} уже в отчёте той смены: оставить оба нельзя, отмените этот.`
      : cancelBlocked ? "День уже выплачен: отменить отчёт нельзя." : null;
  return (
    <div className="top-bar" role="region" aria-label="Решение по отчёту исчезнувшей смены">
      <div className="top-bar-in">
        <Ico name="report" size={18} />
        <span className="t">
          {asking ? "Отменить отчёт? Он перестанет считаться, его продажи вернутся в ожидание." : `${what}, а её отчёт учтён. Оставить его в силе или отменить?`}
          {blockedWords !== null && !asking && <span className="t-s">{blockedWords}</span>}
          {error !== null && <span className="t-s">{error}</span>}
        </span>
        <div className="acts">
          {asking ? (
            <>
              <button type="button" className="btn btn--main btn--sm" disabled={off}
                onClick={() => decide.mutate({ decision: "cancel", version: askingVersion })}>Да, отменить</button>
              <button type="button" className="btn btn--sec btn--sm" disabled={decide.isPending} onClick={() => setAskingVersion(null)}>Нет</button>
            </>
          ) : (
            <>
              <button type="button" className="btn btn--main btn--sm" disabled={keepBlocked || off}
                onClick={() => decide.mutate({ decision: "keep", version: gone.version })}
                title={keepBlocked ? "Продажи этого отчёта уже учтены в отчёте той смены" : undefined}>Оставить отчёт в силе</button>
              <button type="button" className="btn btn--sec btn--sm" disabled={!canCancel || off} onClick={() => setAskingVersion(gone.version)}
                title={cancelBlocked ? "День уже выплачен" : undefined}>Отменить отчёт</button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
