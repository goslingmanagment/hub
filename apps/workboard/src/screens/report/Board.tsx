import type { ShiftReportResponse } from "@agency_hub_core/contracts";
import { Link } from "react-router";
import { Header } from "./Header";
import { Ico } from "./icons";
import { useBoardKeys } from "./keys";
import { byModel, otherShiftWords, plural, said, salesCount, usd, type Board } from "./model";
import { OwnerMenu } from "./OwnerMenu";
import { PageCard } from "./PageCard";
import { Panels } from "./Panels";
import { Rail } from "./Rail";
import { useBoard, type BoardApi, type Host } from "./useBoard";
import type { PortTransport } from "./transport";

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
    // In the frame the board takes the scheme the frame is given, never a choice saved in Workboard (board.css).
    <div className={host === "frame" ? "rb is-frame" : "rb"}>
      <Header api={api} />
      <main className="main" ref={api.mainRef}>
        <div className="wrap">
          <div className="list">
            <Banners api={api} />
            <PageList api={api} />
          </div>
          <Rail api={api} />
        </div>
      </main>
      {api.menuRow !== null && <OwnerMenu api={api} row={api.menuRow} key={api.menuRow.key} />}
      <Panels api={api} />
      <div className={`toast${api.toastText.on ? " is-on" : ""}`} role="status" aria-live="polite">{api.toastText.text}</div>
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

/** Over the pages of one's own board: another shift that waits for the person, and the comment of the shift before. */
function Banners({ api }: { api: BoardApi }) {
  const { board, own, host } = api;
  if (!own) return null;
  const previous = board.previous ?? null;
  const arriving = board.arriving ?? null;
  return (
    <>
      {arriving !== null && (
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
          <Link to={host === "tab" ? `/report/${one.shiftId}` : { search: `?shift=${one.shiftId}` }} className="btn btn--sec btn--sm"
            onClick={() => void Promise.all([api.commitNote(), api.flushMemos()])}>{one.ongoing ? "Вернуться" : "Открыть"}</Link>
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
