import { Suspense } from "react";
import { Link, useSearchParams, type LinkProps } from "react-router";
import type { ShiftReportGone, ShiftThresholdLeft } from "@agency_hub_core/contracts";
import { leadOnly } from "@/shared/leadOnly";
import { Ico } from "./icons";
import { plural, stepsOf, titleOf, whenOf } from "./model";
import type { BoardApi } from "./useBoard";

/**
 * The owner's «Оставить отчёт в силе» / «Отменить отчёт» on a gone shift's report: only the owner's full session decides
 * (`gone.canDecide`), so it loads behind the lead boundary and never runs for the extension's narrow session.
 */
const GoneDecisionBar = leadOnly(() => import("./GoneDecisionBar"));

/**
 * The board's head: «Отчёт смены», the shift's date and hours, the quiet steps «Черновик · Проверка · Подтвердите ·
 * Учтён», and «Свернуть» in the frame (in a tab the way back to Workboard instead, asked for on 19.11). In the frame,
 * another shift's board (`?shift=`) has its way back to the current one, «Текущая смена».
 */
export function Header({ api }: { api: BoardApi }) {
  const { report, host, own, preview } = api;
  const [search] = useSearchParams();
  const gone = report.gone ?? null;
  return (
    <>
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
            {(!own || preview || gone !== null) && <span className="ro"><Ico name="lock" size={13} />{preview ? "Просмотр" : "Только чтение"}</span>}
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
      {own && report.provisional != null && <ProvisionalBar left={report.provisional} draft={api.board.phase === "draft"} />}
      {gone !== null && !gone.canDecide && <GoneBanner gone={gone} />}
      {gone !== null && gone.canDecide && (
        <Suspense fallback={null}>
          <GoneDecisionBar shiftId={report.shift.id} gone={gone} />
        </Suspense>
      )}
    </>
  );
}

/** «1 ч 20 мин», «40 мин». */
export function minutesWords(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours === 0) return `${rest}\u00a0мин`;
  return rest === 0 ? `${hours}\u00a0ч` : `${hours}\u00a0ч ${rest}\u00a0мин`;
}

/** What a going shift lacks to be counted, in words: «40 мин работы и 12 сообщений». */
export function lackWords(left: ShiftThresholdLeft): string {
  const parts = [
    ...(left.leftMinutes > 0 ? [`${minutesWords(left.leftMinutes)} работы`] : []),
    ...(left.leftMessages > 0 ? [`${left.leftMessages}\u00a0${plural(left.leftMessages, "сообщения", "сообщений", "сообщений")}`] : []),
  ];
  return parts.join(" и ");
}

/**
 * The person's own shift still going that would not be counted were it closed now: what it lacks. «Сдать смену» stays
 * open: it is told, never held (said only in a draft, where the press is).
 */
function ProvisionalBar({ left, draft }: { left: ShiftThresholdLeft; draft: boolean }) {
  return (
    <div className="top-bar" role="status">
      <div className="top-bar-in">
        <Ico name="clock" size={18} />
        <span className="t">Смена пока предварительная: до засчитанной смены не хватает {lackWords(left)}.{draft ? " Сдать смену можно и сейчас." : ""}</span>
      </div>
    </div>
  );
}

/** A gone shift's report to anyone but the owner: read-only, what became of it. */
function GoneBanner({ gone }: { gone: ShiftReportGone }) {
  const what = gone.state === "merged" ? "Смена слита с другой" : "Смена отменена";
  const text = gone.moving === true ? `${what}: её отчёт переносится туда.`
    : !gone.counts ? `${what}: её отчёт больше не считается.`
    : gone.kept ? `${what}, но владелец оставил её отчёт в силе.`
      : `${what}. Её отчёт пока учтён и ждёт решения владельца.`;
  return (
    <div className="top-bar" role="status">
      <div className="top-bar-in">
        <Ico name="lock" size={18} />
        <span className="t">{text}</span>
      </div>
    </div>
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
