import type { ShiftReportResponse } from "@agency_hub_core/contracts";
import { reportAhead } from "@/shared/rows/ahead";
import { Header, LeaveLink } from "./Header";
import { Ico } from "./icons";
import { useBoardKeys } from "./keys";
import { byModel, collectionStopWords, hasMenu, otherShiftWords, plural, said, salesCount, usd, type Board } from "./model";
import { OwnerMenu } from "./OwnerMenu";
import { PageCard } from "./PageCard";
import { Panels } from "./Panels";
import { Rail } from "./Rail";
import { RailBar } from "./RailBar";
import { SaleCard } from "./SaleCard";
import { useBoard, type BoardApi, type Host } from "./useBoard";
import type { PortTransport } from "@/shared/frame/transport";

/**
 * The «Отчёт» board (package R; the design of 2026-11-21, report-board-redesign/synthesis/mockup.html): one component,
 * in a Workboard tab (`/report/:shiftId`, the cookie session) and in the extension's frame over the site
 * (`/frame/report`, the port). The head with the phase's steps; the pages as cards, each sale a row with its tick and
 * «чья»; the rail with the total, the check and the one press of the phase. State and writes: useBoard.ts; the words:
 * model.ts.
 */
export function ReportBoard({ report, host, transport, light, find }: {
  report: ShiftReportResponse & { board: Board };
  host: Host;
  transport?: PortTransport | null;
  /** The row to light when the board opens (`?sale=`, a matter's link). */
  light?: number | null;
  /** «Найти продажу» open as the board opens (`?find=1`). */
  find?: boolean;
}) {
  const api = useBoard({ report, host, transport: transport ?? null, light: light ?? null, findOnOpen: find === true });
  useBoardKeys(api);
  return (
    // In the frame the board takes the scheme the frame is given, never a choice saved in Workboard (gate.css). A
    // counted board has five columns (no comment's).
    <div className={`rb${host === "frame" ? " is-frame" : ""}${api.board.phase === "counted" ? " is-five" : ""}`}>
      <Header api={api} />
      <main className="main" ref={api.mainRef}>
        <RailBar api={api} />
        <div className="wrap">
          <div className="list">
            <CollectionStops api={api} />
            <Banners api={api} />
            <PageList api={api} />
          </div>
          <Rail api={api} />
        </div>
      </main>
      {/* Floating layers live here, at the board's root, never inside `.list` (a size container). */}
      {api.menuRow !== null && (api.board.phase === "draft" && hasMenu(api.board, api.menuRow, api.preview)
        ? <OwnerMenu api={api} row={api.menuRow} key={api.menuRow.key} />
        : <SaleCard api={api} row={api.menuRow} key={api.menuRow.key} />)}
      <Panels api={api} />
      <Toast api={api} />
    </div>
  );
}

const MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

/**
 * The toast: a word, or a word with its one press («Отменить» a move just made) for 7 s, ⌘Z / Ctrl+Z while it is up; the
 * pointer or the focus on it holds it (its 2 px hair of time stops too). The focus never jumps into it by itself.
 */
function Toast({ api }: { api: BoardApi }) {
  const { text, on, act, ms, serial } = api.toastText;
  return (
    <div className={`toast${on ? " is-on" : ""}${act !== null ? " has-act" : ""}`} role="status" aria-live="polite"
      onPointerEnter={() => api.holdToast(true)} onPointerLeave={() => api.holdToast(false)}
      onFocus={() => api.holdToast(true)} onBlur={() => api.holdToast(false)}>
      <span className="tt">{text}</span>
      {act !== null && (
        <>
          <button type="button" className="lk" onClick={() => api.pressToast()}>{act.label}</button>
          {act.undo === true && <span className="tk" aria-hidden="true"><kbd>{MAC ? "⌘" : "Ctrl"}</kbd><kbd>Z</kbd></span>}
          <i className="toast-t" key={serial} style={{ animationDuration: `${ms}ms` }} />
        </>
      )}
    </div>
  );
}

/** The pages as cards; a shift on two models' pages names each model over its pages. */
function PageList({ api }: { api: BoardApi }) {
  return (
    <>
      {byModel(api.board.columns).map((group) => [
        group.model === null ? null : (
          <div className="mh" key={`m-${group.model}`}><b>{group.model}</b><span>{group.columns.length} {plural(group.columns.length, "страница", "страницы", "страниц")}</span></div>
        ),
        ...group.columns.map((column) => <PageCard api={api} column={column} key={column.pageLabel} />),
      ])}
    </>
  );
}

/** Over the pages, on anyone's board: the shift's pages Hub receives nothing from now, so nobody takes a missing sale for a fault of the board. */
function CollectionStops({ api }: { api: BoardApi }) {
  const stops = api.board.collectionStops ?? [];
  if (stops.length === 0) return null;
  return (
    <div className="banner">
      <Ico name="clock" size={18} />
      <div className="t">
        {stops.map((stop) => <div key={stop.pageLabel}>{collectionStopWords(stop)}</div>)}
        <div className="t-s">Продажи появятся сами, когда сбор вернётся</div>
      </div>
    </div>
  );
}

/** Over the pages of one's own board: another shift that waits for the person, and the comment of the shift before. */
function Banners({ api }: { api: BoardApi }) {
  const { board, own, host } = api;
  if (!own) return null;
  const previous = board.previous ?? null;
  const arriving = board.arriving ?? null;
  return (
    <>
      {arriving !== null && board.phase !== "counted" && (
        // Shares given to the person wait for a shift of theirs: they land there by themselves (the sale game).
        <div className="banner is-calm">
          <Ico name="report" size={18} />
          <span className="t">Придёт в вашу следующую смену: {salesCount(arriving.count)}, {usd(arriving.mills)}</span>
        </div>
      )}
      {(board.otherShifts ?? []).map((one) => (
        // Another shift of the person waits for them: its sales count only in its own report, so the way is here.
        <div className={`banner${one.ongoing ? " is-calm" : ""}`} key={one.shiftId}>
          <Ico name="report" size={18} />
          <span className="t">{otherShiftWords(one)}</span>
          <LeaveLink api={api} to={host === "tab" ? `/report/${one.shiftId}` : { search: `?shift=${one.shiftId}` }} replace={host === "frame"}
            className="btn btn--sec btn--sm" {...reportAhead(one.shiftId)}>{one.ongoing ? "Вернуться" : "Открыть"}</LeaveLink>
        </div>
      ))}
      {previous !== null && previous.comment.trim() !== "" && (
        <div className="banner is-calm">
          <Ico name="note" size={18} />
          <span className="t">От прошлой смены ({previous.user.forms.nom}){said(previous.comment)}</span>
        </div>
      )}
    </>
  );
}
