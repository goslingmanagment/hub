import { useContext, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { ShiftReportGone } from "@agency_hub_core/contracts";
import { KernelApiError } from "@agency_hub_core/ui/hubClient";
import { BoardKernel, reportKey } from "./data";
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
  const [asking, setAsking] = useState(false);
  const decide = useMutation({
    meta: { suppressGlobalError: true },
    mutationFn: (decision: "keep" | "cancel") => {
      if (kernel === null) throw new Error("The board has no API client");
      return kernel.shiftReportGoneDecide({ params: { shiftId }, body: { decision, version: gone.version } });
    },
    onSuccess: (report) => {
      setAsking(false);
      queryClient.setQueryData(reportKey(shiftId), report);
    },
    onError: () => {
      setAsking(false);
      void queryClient.invalidateQueries({ queryKey: reportKey(shiftId), exact: true });
    },
  });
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
  return (
    <div className="top-bar" role="region" aria-label="Решение по отчёту исчезнувшей смены">
      <div className="top-bar-in">
        <Ico name="report" size={18} />
        <span className="t">
          {asking ? "Отменить отчёт? Он перестанет считаться, его продажи вернутся в ожидание." : `${what}, а её отчёт учтён. Оставить его в силе или отменить?`}
          {keepBlocked && !asking && (
            <span className="t-s">{salesCount(gone.overlapSales)} уже в отчёте той смены: оставить оба нельзя, отмените этот.</span>
          )}
          {cancelBlocked && !asking && <span className="t-s">День уже выплачен: отменить отчёт нельзя.</span>}
          {error !== null && <span className="t-s">{error}</span>}
        </span>
        <div className="acts">
          {asking ? (
            <>
              <button type="button" className="btn btn--main btn--sm" disabled={decide.isPending} onClick={() => decide.mutate("cancel")}>Да, отменить</button>
              <button type="button" className="btn btn--sec btn--sm" disabled={decide.isPending} onClick={() => setAsking(false)}>Нет</button>
            </>
          ) : (
            <>
              <button type="button" className="btn btn--main btn--sm" disabled={keepBlocked || decide.isPending} onClick={() => decide.mutate("keep")}
                title={keepBlocked ? "Продажи этого отчёта уже учтены в отчёте той смены" : undefined}>Оставить отчёт в силе</button>
              <button type="button" className="btn btn--sec btn--sm" disabled={cancelBlocked || decide.isPending} onClick={() => setAsking(true)}
                title={cancelBlocked ? "День уже выплачен" : undefined}>Отменить отчёт</button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
