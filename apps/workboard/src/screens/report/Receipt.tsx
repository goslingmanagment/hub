import { Link } from "react-router";
import { shiftPath } from "@/shared/links";
import { Ico } from "./icons";
import { byModel, moment, offShiftOf, salesCount, usd } from "./model";
import type { BoardApi } from "./useBoard";

/**
 * «Отчёт учтён»: the rail as the receipt of the counted report — a paid day's straight ink seal «Выплачено» under the
 * date, each page's sum (under its model's name when the shift has two models), the pages not in the shift, how a sale
 * of it may still change, «Итого, N продаж» with Hub's total; in a tab the way to the shift's page.
 */
export function Receipt({ api }: { api: BoardApi }) {
  const { board, report, host, own, preview } = api;
  const version = report.latest?.version ?? 1;
  const off = offShiftOf(board);
  // The paid seal is Hub's word on this report alone (never a row's refusal of someone else's paid day).
  const paid = board.dayPaid === true;
  const hint = !own || preview ? null
    : paid ? "День выплачен: доли закрыты. Чтобы оспорить, откройте метку у продажи или нажмите Enter."
      : "Продажу можно изменить и после учёта: откройте метку у суммы или нажмите Enter.";
  return (
    <div className="rc">
      <div className="rc-ic"><Ico name="check" size={24} /></div>
      <div className="rc-t">Отчёт учтён</div>
      {board.countedAt !== null && <div className="rc-s">{moment(board.countedAt)}{version > 1 ? `, версия ${version}` : ""}</div>}
      {paid && <div className="stamp-w"><span className="stamp"><Ico name="lock" size={12} />Выплачено</span></div>}
      <div className="perf" />
      {byModel(board.columns).map((group) => (
        <div key={group.model ?? ""}>
          {group.model !== null && <div className="rl is-model"><span>{group.model}</span></div>}
          {group.columns.map((column) => (
            <div className="rl" key={column.pageLabel}><span>{column.pageLabel}</span><i /><b>{usd(column.sumMills)}</b></div>
          ))}
        </div>
      ))}
      {off !== "" && <div className="rc-off">{off}</div>}
      {board.movedShares?.map((share) => (
        <div className="rc-off" key={share.transactionId}>
          <b>{share.fan} · ваша доля {usd(share.mills)}</b> · {share.landedShiftId === null
            ? <>ждёт следующей смены {share.model}</>
            : <Link className="lk" to={`/report/${share.landedShiftId}`}>учтена в №{share.landedShiftId}</Link>}
          {" · "}в №{report.shift.id} не включена
        </div>
      ))}
      {hint !== null && <div className="rc-off">{hint}</div>}
      <div className="perf" />
      <div className="rl is-tot"><span>Итого, {salesCount(board.totals.count)}</span><i /><b>{usd(board.totals.nowMills)}</b></div>
      {host === "tab" && <Link to={shiftPath(report.shift.userId, report.shift.startedAt)} className="lk rc-l">Итог смены</Link>}
    </div>
  );
}

/**
 * Shares given to the person that wait for a shift of theirs (Hub's `arriving`, the person's own, only while no shift of
 * theirs is open): a dashed coupon under the receipt, never a line of it (it is no part of this report).
 */
export function Coupon({ api }: { api: BoardApi }) {
  const arriving = api.board.arriving ?? null;
  if (arriving === null) return null;
  return (
    <div className="cpn">
      <Ico name="clock" size={16} />
      <span className="cpn-t"><b>Ждут вашу следующую смену</b>{salesCount(arriving.count)}</span>
      <span className="cpn-v">{usd(arriving.mills)}</span>
    </div>
  );
}
