import { useLayoutEffect, useRef } from "react";
import { Ico } from "./icons";
import { salesCount, signed, usd } from "./model";
import { pressOf } from "./Rail";
import type { BoardApi } from "./useBoard";
import { pressLineOf, sumLabelOf } from "./words";

/**
 * The rail's summary on a narrow board (under 1000 px: the extension's frame, a phone): sticky over the list, the first
 * child of `.main` and never inside the rail (whose `overflow: hidden` would hold it). The total, the phase's ONE press
 * with the line of what it signs (in «Подтвердите» before it is pressed), and «Детали» / «Чек» that open the rail under
 * it. Its height is the list's `--stick`: the page titles stick under it, the keys and the menus see the list below it.
 * Wide, it is not shown and `--stick` is 0.
 */
export function RailBar({ api }: { api: BoardApi }) {
  const ref = useRef<HTMLDivElement>(null);
  const { board, own, preview, report, host } = api;
  useLayoutEffect(() => {
    // The list's scroller is the bar's own parent (its ref is not set yet while the children's effects run).
    const bar = ref.current;
    const main = bar?.closest<HTMLElement>(".main") ?? null;
    if (!bar || !main) return;
    const set = () => main.style.setProperty("--stick", `${bar.offsetParent === null ? 0 : bar.offsetHeight}px`);
    set();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(set);
    observer?.observe(bar);
    window.addEventListener("resize", set);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", set);
    };
  }, []);
  const total = board.totals.nowMills;
  const was = api.seenMills ?? board.totals.wasMills;
  const counted = board.phase === "counted";
  const press = pressOf(api);
  const line = counted ? "" : pressLineOf(board, report, { own, preview, host });
  const arriving = own && !preview ? board.arriving ?? null : null;
  return (
    <div className="rail-bar" ref={ref}>
      <div className="rbar">
        <div className="rbar-s">
          {counted && <span className="ok"><Ico name="check" size={15} />Отчёт учтён</span>}
          <span className="v">{usd(total)}</span>
          {!counted && (was !== null && was !== total
            ? <span className="d">({signed(total - was)})</span>
            : <span className="d">{board.phase === "checking" ? sumLabelOf(board, own) : salesCount(board.totals.count)}</span>)}
          {counted && board.dayPaid === true && <span className="stamp is-sm"><Ico name="lock" size={11} />Выплачено</span>}
          {counted && arriving !== null && <span className="rbar-chip"><Ico name="clock" size={12} />в следующую смену {usd(arriving.mills)}</span>}
        </div>
        {press !== null && (
          <div className="rbar-b"><button type="button" className="btn btn--main btn--sm" disabled={press.disabled} onClick={press.run}>{press.label}</button></div>
        )}
        <button type="button" className="btn btn--quiet btn--sm rbar-m" aria-expanded={api.railOpen} aria-controls="rail" onClick={() => api.setRailOpen(!api.railOpen)}>
          {counted ? "Чек" : "Детали"}<Ico name="chev" size={14} />
        </button>
        {line !== "" && <div className="rbar-l">{line}</div>}
      </div>
    </div>
  );
}
