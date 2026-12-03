import { Link, useSearchParams, type LinkProps } from "react-router";
import { Ico } from "./icons";
import { stepsOf, titleOf, whenOf } from "./model";
import type { BoardApi } from "./useBoard";

/**
 * The board's head: «Отчёт смены», the shift's date and hours, the quiet steps «Черновик · Проверка · Подтвердите ·
 * Учтён», and «Свернуть» in the frame (in a tab the way back to Workboard instead, asked for on 19.11). In the frame,
 * another shift's board (`?shift=`) has its way back to the current one, «Текущая смена».
 */
export function Header({ api }: { api: BoardApi }) {
  const { report, host, own, preview } = api;
  const [search] = useSearchParams();
  return (
    <header className="top">
      <div className="top-in">
        <div className="top-l">
          {host === "tab" && (
            <LeaveLink api={api} to="/" className="btn btn--quiet btn--sm top-back" title="Вернуться в Workboard">
              <Ico name="back" size={15} /><span>На главную</span>
            </LeaveLink>
          )}
          {host === "frame" && search.has("shift") && (
            // In place: the site's tab keeps its own history.
            <LeaveLink api={api} to={{ search: "" }} replace className="btn btn--quiet btn--sm top-back" title="К отчёту текущей смены">
              <Ico name="back" size={15} /><span>Текущая смена</span>
            </LeaveLink>
          )}
          <div className="top-t">
            <h1>{titleOf(report.shift.personName, own)}</h1>
            <span className="top-d">{whenOf(report.shift)}</span>
          </div>
          {(!own || preview) && <span className="ro"><Ico name="lock" size={13} />{preview ? "Просмотр" : "Только чтение"}</span>}
          {/* Where the steps have no room (a narrow window), the phase in one word. */}
          {!preview && <span className="phase">{api.board.chip}</span>}
        </div>
        {!preview && (
          <ol className="steps" aria-label="Этапы отчёта">
            {stepsOf(api.board.phase).map((step) => (
              <li key={step.label} className={`st is-${step.state}`} aria-current={step.state === "now" ? "step" : undefined}>
                <i aria-hidden="true" />{step.label}
              </li>
            ))}
          </ol>
        )}
        {host === "frame" && (
          <button type="button" className="btn btn--quiet btn--sm top-min" title="Свернуть доску в полосу внизу (Esc)" onClick={api.collapse}>
            <Ico name="min" size={15} />Свернуть
          </button>
        )}
      </div>
    </header>
  );
}

/**
 * A way off the board: a plain click leaves once the comments typed here are saved (one that did not save keeps the
 * board, `leave`); a new tab or window opens at once, the board stays. `onLeave` — what closes with the press.
 */
export function LeaveLink({ api, to, replace, onLeave, ...rest }: Omit<LinkProps, "onClick"> & { api: BoardApi; onLeave?: () => void }) {
  return (
    <Link {...rest} to={to} replace={replace} onClick={(event) => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      onLeave?.();
      api.leave(to, { replace });
    }} />
  );
}
