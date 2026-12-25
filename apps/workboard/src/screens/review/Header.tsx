import type { ReactNode } from "react";
import { Link, useLocation } from "react-router";
import { FileText, PenLine } from "lucide-react";
import { Modal } from "@agency_hub_core/ui";
import { shiftSettling } from "@agency_hub_core/ui/shiftLive";
import { formatDuration, formatTimeOfDay } from "@agency_hub_core/look/format";
import { BackLink, personPath, useBackState, type BackTarget } from "@/shared/links";
import { All, Head } from "@/shared/ui/ui";
import { Mix } from "@/shared/ui/Mix";
import { day } from "@/shared/format";
import type { ReviewShift } from "./data";
import { ReviewNotes } from "./Notes";
import { ReportBlock } from "./ReportBlock";
import { ShiftStepper } from "./ShiftStepper";
import { splitOf } from "./Sections";
import type { Shift } from "./types";

/** Whose shift, when and where, and what is done with it: the same over the whole review and over its summary. */
export function ReviewHeader({ shift, s, own, back, notes, setNotes, report, children }: {
  shift: ReviewShift;
  s: Shift;
  own: boolean;
  back: BackTarget;
  notes: boolean;
  setNotes: (open: boolean) => void;
  report: () => void;
  children?: ReactNode;
}) {
  const location = useLocation();
  const backHere = useBackState("Разбор смены");
  const status = [
    shift.kind === "visit" && "Короткий заход",
    !shift.ongoing && shiftSettling(shift, shift.serverNow) && "Данные ещё обновляются",
    shift.unarchived > 0 && "Ещё нет в архиве · " + shift.unarchived,
    shift.deleted > 0 && "Удалено после отправки · " + shift.deleted,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <>
      <div className="rReviewHeader">
        <div className="rSummaryName">
          <BackLink back={back} className="iconbtn rBack" />
          <div>
            <h1>
              {own ? (
                "Моя смена"
              ) : (
                <Link to={personPath(shift.userId, location.search)} state={backHere}>
                  {s.personName}
                </Link>
              )}
              <span> · </span>
              {day(s.reportDate, false, true)}
            </h1>
            <div className="status">
              <span>
                {formatTimeOfDay(shift.start)}–{shift.ongoing ? "сейчас" : formatTimeOfDay(shift.end)} МСК
              </span>
              <i className="sep" />
              <span>{formatDuration(shift.workedMinutes)} в работе</span>
              {shift.pauseMinutes > 0 && (
                <>
                  <i className="sep" />
                  <span>{formatDuration(shift.pauseMinutes)} пауз</span>
                </>
              )}
              <i className="sep" />
              <span>{s.pages.join(", ")}</span>
              {status && <span className="rNotices">{status}</span>}
            </div>
          </div>
        </div>
        <div className="rReviewActions">
          <ShiftStepper shift={shift} />
          {children}
          <button className="btn quiet" onClick={() => setNotes(true)}>
            <PenLine size={15} />
            Заметки
          </button>
          <button className="btn primary" onClick={report}>
            <FileText size={16} />
            Отчёт
          </button>
        </div>
      </div>
      {notes && (
        <Modal title="Заметки о смене" onClose={() => setNotes(false)}>
          <ReviewNotes userId={shift.userId} at={new Date((shift.start + shift.end) / 2).toISOString()} />
        </Modal>
      )}
    </>
  );
}

/** The tab «Отчёт»: none of it needs the conversations. */
export function ShiftReport({ shift, s, notes, sales }: {
  shift: ReviewShift;
  s: Shift;
  /** The notes are not open over the page already. */
  notes: boolean;
  sales: () => void;
}) {
  return (
    <div className="rTwin">
      <div className="rStack">
        <section className="card reportStudio">
          <ReportBlock
            userId={shift.userId}
            start={shift.start}
            end={shift.end}
            startedAt={shift.startedAt}
            label={s.personName + ", " + day(s.reportDate)}
          />
        </section>
        <section className="card">
          <Head title="Заметки о смене" />
          {notes && <ReviewNotes userId={shift.userId} at={new Date((shift.start + shift.end) / 2).toISOString()} />}
        </section>
      </div>
      <section className="card">
        <Head title="Состав продаж" extra={<All onClick={sales}>Продажи</All>} />
        <Mix parts={splitOf(s.sales)} base={s.salesNetMills} />
      </section>
    </div>
  );
}
