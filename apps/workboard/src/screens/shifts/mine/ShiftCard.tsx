import { ChevronDown, ChevronUp } from "lucide-react";
import { memo, type ReactNode } from "react";
import { Button, LinkButton, Money, Tooltip } from "@agency_hub_core/ui";
import { shiftPauseText } from "@agency_hub_core/ui/shiftLive";
import { shiftPath, type BackTarget } from "@/shared/links";
import type { MoneyDay } from "@/shared/money/money";
import { AccrualLine } from "@/shared/money/MyMoney";
import { ReportBody } from "@/shared/ReportBody";
import { ReportNoteLine } from "@/shared/ReportNote";
import type { PlacedNote } from "@/shared/reportNotes";
import { reportAhead } from "@/shared/rows/ahead";
import { ShiftLive } from "@/shared/ShiftLive";
import { reportStepOf, type MyShiftRow } from "@/shared/shifts/ownShifts";
import { ShiftCardFrame } from "@/shared/shifts/ShiftCardFrame";
import type { ShiftNumbers } from "@/shared/shifts/ShiftNumbers";

/** The card's money: the report's, a draft's «предварительно», or the rule's before any report. */
function CardMoney({ row, accrual }: { row: MyShiftRow; accrual: MoneyDay | undefined }) {
  let money: ReactNode;
  if (row.totalMills !== null && row.preliminary) {
    money = (
      <Tooltip content="Черновик отчёта: сумма по правилу и вашим отметкам. Станет итоговой, когда вы сдадите смену." align="end">
        <span className="mys-card__sum"><Money mills={row.totalMills} /><span className="mys-card__sum-word">предварительно</span></span>
      </Tooltip>
    );
  } else if (row.totalMills !== null) {
    money = <span className="mys-card__sum"><Money mills={row.totalMills} strong /><span className="mys-card__sum-word">по отчёту</span></span>;
  } else if (row.hubMills !== null) {
    // No report yet: the shift's sales by the rule (`hubMills` is `ruleMills` where there is no report), said so.
    money = (
      <Tooltip content="Продажи смены по правилу «чья продажа», как их видит Hub: это не отчёт. Сумма отчёта может быть другой: в нём делят продажи с коллегами и добавляют то, чего нет в Hub." align="end">
        <span className="mys-card__sum mys-card__sum--rule"><Money mills={row.hubMills} /><span className="mys-card__sum-word">по правилу</span></span>
      </Tooltip>
    );
  } else {
    money = null;
  }
  return (
    <div className="mys-card__money">
      {money}
      {accrual !== undefined && <AccrualLine day={accrual} />}
    </div>
  );
}

interface ShiftCardProps {
  row: MyShiftRow;
  /** The person's login asked, for the shift's page when the shift names none of its own; null — not known yet. */
  userId: number | null;
  /** The shift's numbers (`accountShiftNumbers`); `pending` — still being read; undefined — none. */
  numbers: ShiftNumbers | "pending" | undefined;
  /** The period's biggest sale: the beads of every card are sized against it. */
  maxSaleMills: number;
  accrual: MoneyDay | undefined;
  note: PlacedNote | undefined;
  /** The report opened in place (a post in «Отчётность»). */
  open: boolean;
  onOpen: (row: MyShiftRow, open: boolean) => void;
  /** The screen's address query: the shift's page keeps its period and page. */
  search: string;
  back: { back: BackTarget };
}

/** One shift of «Мои смены»; drawn again only when something of its own changed, so its props keep their identity. */
export const ShiftCard = memo(function ShiftCard({ row, userId, numbers, maxSaleMills, accrual, note, open, onOpen, search, back }: ShiftCardProps) {
  const step = reportStepOf(row);
  const shift = row.shift;
  // The shift's own login (a person's other login's shift opens under that login), else the one asked.
  const login = shift?.userId ?? userId;
  const page = shift !== null && login !== null ? shiftPath(login, shift.startedAt, search) : null;
  const board = row.hub === null ? null : { to: `/report/${row.hub.shiftId}`, ...reportAhead(row.hub.shiftId) };
  // A post in «Отчётность» (the old way) opens in place, as the journal's row did.
  const inPlace = row.hub === null && row.report !== null;

  return (
    <ShiftCardFrame
      cardKey={row.key}
      page={page}
      back={back}
      when={row.when}
      ongoing={shift?.ongoing ?? false}
      pause={shift === null ? null : shiftPauseText(shift)}
      workedMinutes={row.workedMinutes}
      pages={row.pages}
      lost={shift === null && (
        <Tooltip
          content={row.report?.source === "post"
            ? "Hub не видел в этот день вашей работы в расширении ChatGoose: к какой смене относится отчёт, неизвестно."
            : "Hub не видел в это время вашей работы в расширении ChatGoose: отчёт собрали без смены."}
          align="start"
        >
          <span className="mys-card__lost">смена в Hub не найдена</span>
        </Tooltip>
      )}
      money={<CardMoney row={row} accrual={accrual} />}
      track={shift}
      kinds={shift === null ? null : { parts: { count: shift.sales.length, mills: shift.salesNetMills, byKind: shift.byKind }, basis: "rule" }}
      numbers={shift === null ? undefined : numbers}
      live={shift?.ongoing === true ? <ShiftLive hasOngoing shiftKey={row.key} startedAt={shift.startedAt} compact /> : undefined}
      maxSaleMills={maxSaleMills}
      note={note === undefined ? undefined : <ReportNoteLine placed={note} own sum={false} />}
      // With the board's button, the step's note is the button's hint: the state and the button already say it.
      step={board !== null && step.action !== null ? { ...step, note: null } : step}
      actions={(
        <>
          {inPlace && (
            <Button size="md" variant="ghost" icon={open ? ChevronUp : ChevronDown} aria-expanded={open} onClick={() => onOpen(row, !open)}>
              {open ? "Свернуть отчёт" : "Отчёт"}
            </Button>
          )}
          {board !== null && step.action !== null && (
            <Tooltip content={step.note ?? ""} align="end">
              <LinkButton {...board} state={back} variant="primary" size="md">{step.action}</LinkButton>
            </Tooltip>
          )}
          {board !== null && step.action === null && <LinkButton {...board} state={back} variant="ghost" size="md">Открыть отчёт</LinkButton>}
        </>
      )}
      report={inPlace && open && row.report !== null ? <ReportBody report={row.report} /> : null}
    />
  );
});
