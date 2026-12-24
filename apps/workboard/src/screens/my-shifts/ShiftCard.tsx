import { ChevronDown, ChevronUp } from "lucide-react";
import { memo, type MouseEvent, type ReactNode } from "react";
import { Link, useNavigate } from "react-router";
import { Badge, Button, LinkButton, Money, PageLabels, Person, Tooltip } from "@agency_hub_core/ui";
import { formatMills } from "@agency_hub_core/ui/format";
import { KINDS, shareOf, shareText } from "@agency_hub_core/ui/people/words";
import { ruPlural } from "@agency_hub_core/ui/plural";
import { shiftPauseText } from "@agency_hub_core/ui/shiftLive";
import { shiftDurationHint, type ShiftWhen } from "@agency_hub_core/ui/shiftWhen";
import { ReportBody } from "@/shared/ReportBody";
import { ReportNoteLine } from "@/shared/ReportNote";
import { reportAhead } from "@/shared/rows/ahead";
import type { PlacedNote } from "@/shared/reportNotes";
import { shiftPath, type BackTarget } from "@/shared/links";
import { KIND_SHORT, reportStepOf, type MyShiftRow, type ReportStep, type StatsShift } from "./model";
import { useCardHeight } from "./cardHeights";
import { AccrualLine } from "./MyMoney";
import type { MoneyDay } from "./money";
import { ShiftLive } from "@/shared/ShiftLive";
import { ShiftNumbersLine, ShiftNumbersSkeleton, type ShiftNumbers } from "./MyQuality";
import { ShiftTrack, type TrackShift } from "./ShiftTrack";

/**
 * One shift as a card: its report at a glance. When (the day, the clock, «сейчас»), the pages and the time worked; the
 * money — the report's one number («по отчёту»; a draft's, «предварительно»), else, before any report, the shift's sales
 * by the rule («по правилу»), never a third; the shift's line in time with a bead per sale; what its sales are made of;
 * its numbers; and where the report stands, with the one step to take when something is due.
 *
 * The card opens the shift's page (`/shifts/:userId/:shiftStart`: the report, its numbers and the pulse in one place);
 * its button opens the board. «Мои смены» draws its own shifts with it (`ShiftCard`); «Смены → Отчёты» draws everyone's
 * reports with the same frame, the person on it (`ShiftCardFrame`, screens/shift-reports).
 */

export const STEP_TONE: Record<ReportStep["tone"], "warning" | "success" | "info" | "off"> = { warn: "warning", good: "success", live: "info", quiet: "off" };

/** What some sales are made of: Hub's count, their whole and its parts by kind (the parts add up to the whole). */
export interface KindsParts {
  count: number;
  mills: number;
  byKind: StatsShift["byKind"];
}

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

/**
 * What the shift's sales are made of: the shares by kind in words, each with its key (the beads' colour on the line in
 * time). The parts are Hub's sums: by the rule («Мои», a shift with nothing handed in), or the report's own lines
 * (`basis` says which, on hover).
 */
export function KindsLine({ parts, ongoing, basis = "rule" }: { parts: KindsParts; ongoing: boolean; basis?: "rule" | "report" }) {
  const total = parts.mills;
  const count = parts.count;
  const items = KINDS.filter((kind) => parts.byKind[kind.kind] > 0).map((kind) => ({ ...kind, mills: parts.byKind[kind.kind] }));
  if (count === 0 || total <= 0) {
    const none = basis === "report" ? "В отчёте продаж нет" : ongoing ? "Продаж пока нет" : "Продаж не было";
    return <div className="mys-kinds mys-kinds--none">{none}</div>;
  }
  return (
    <div className="mys-kinds">
      <div className="mys-kinds__head">
        {count} {ruPlural(count, "продажа", "продажи", "продаж")}{basis === "report" ? " в отчёте" : ""}
      </div>
      <ul className="mys-kinds__legend">
        {items.map((part) => (
          <li key={part.kind}>
            <Tooltip content={`${part.label}: ${formatMills(part.mills)} ${basis === "report" ? "по отчёту" : "по правилу"}`} align="start">
              <span className="mys-kinds__item">
                <span aria-hidden className="wb-kind-key" style={{ background: part.color }} />
                {KIND_SHORT[part.kind]} <b>{shareText(shareOf(part.mills, total))}</b>
              </span>
            </Tooltip>
          </li>
        ))}
      </ul>
    </div>
  );
}

export interface ShiftCardFrameProps {
  /** The card's key in the feed (`data-key`). */
  cardKey: string;
  /** The shift's page; null — none (a report Hub has no shift for). */
  page: string | null;
  back: { back: BackTarget };
  /** Whose shift (the team's reports); absent — one's own («Мои»): the day leads the card. */
  person?: string | undefined;
  when: ShiftWhen;
  ongoing: boolean;
  /** «пауза с 11:02»: a going shift in a break; null — none. */
  pause: string | null;
  /** Hub's worked time; null — no shift. */
  workedMinutes: number | null;
  pages: readonly string[];
  /** After the pages: «смена в Hub не найдена». */
  lost?: ReactNode;
  /** The card's money (its `mys-card__money` block). */
  money: ReactNode;
  /** The shift's line in time; null — no shift. */
  track: TrackShift | null;
  /** What its sales are made of; null — no shift. */
  kinds: { parts: KindsParts; basis: "rule" | "report" } | null;
  /** The shift's numbers; `pending` — still being read, their place is held; undefined — none. */
  numbers: Pick<ShiftNumbers, "numbers" | "quality" | "ongoing"> | "pending" | undefined;
  /** A shift going on, one's own: what waits for the person now (`ShiftLive`, compact); absent — none. */
  live?: ReactNode;
  /** The beads of every card are sized against this sale. */
  maxSaleMills: number;
  /** Under the numbers: the day's note, the comment for the next shift. */
  note?: ReactNode;
  step: ReportStep;
  /** More facts beside the state's words (Hub's check, Gengar). */
  facts?: readonly string[];
  /** The card's buttons; null — none. */
  actions: ReactNode;
  /** The report opened in place, under the foot; null — none. */
  report?: ReactNode;
}

/** The card's frame: the same marks for one's own shift and everyone's report. */
export function ShiftCardFrame(props: ShiftCardFrameProps) {
  const { cardKey, page, back, person, when, ongoing, pause, workedMinutes, pages, lost, money, track, kinds, numbers, live, maxSaleMills, note, step, facts = [], actions, report } = props;
  const navigate = useNavigate();
  const ref = useCardHeight(cardKey);
  const hint = workedMinutes !== null ? shiftDurationHint(when) : null;
  // The whole card opens the shift's page; a press on a button or a link stays theirs, and the report opened in place
  // is read, not left.
  const onCard = (event: MouseEvent<HTMLElement>) => {
    if (page === null || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if ((event.target as Element).closest("a, button, .mys-card__report")) return;
    if (window.getSelection()?.toString()) return;
    navigate(page, { state: back });
  };

  const time = (
    <span className="mys-card__time" data-live={ongoing || undefined}>
      {ongoing && <span aria-hidden className="mys-card__dot" />}
      {/* Under a day's head the clock leads: it is the shift's link. */}
      {person !== undefined && page !== null ? <Link to={page} state={back} className="mys-card__time-link">{when.time}</Link> : when.time}
    </span>
  );
  const meta = (
    <div className="mys-card__meta">
      {workedMinutes !== null && (
        <Tooltip content={hint ?? ""} align="start"><span>{when.worked} работы</span></Tooltip>
      )}
      {pages.length > 0 && <PageLabels labels={[...pages]} />}
      {lost}
    </div>
  );

  return (
    <li ref={ref} className="mys-card" data-key={cardKey} data-link={page !== null || undefined} onClick={onCard}>
      {person !== undefined ? (
        <div className="mys-card__head mys-card__head--who">
          {/* The clock says «сейчас» with its own dot: the circle carries none. */}
          <Person name={person} size="lg" nameEnd={<>{time}{pause !== null && <span className="mys-card__pause">{pause}</span>}</>} />
          {meta}
        </div>
      ) : (
        <div className="mys-card__head">
          <div className="mys-card__when">
            {page !== null
              ? <Link to={page} state={back} className="mys-card__day">{when.days}</Link>
              : <span className="mys-card__day">{when.days}</span>}
            {time}
            {/* A going shift in a break (a break inside one's own slot is a pause of the shift, not its end). */}
            {pause !== null && <span className="mys-card__pause">{pause}</span>}
          </div>
          {meta}
        </div>
      )}
      {money}
      {track !== null && <div className="mys-card__track"><ShiftTrack shift={track} maxSaleMills={maxSaleMills} /></div>}
      {kinds !== null && <div className="mys-card__kinds"><KindsLine parts={kinds.parts} ongoing={ongoing} basis={kinds.basis} /></div>}
      {live !== undefined && live !== null && <div className="mys-card__live">{live}</div>}
      {numbers !== undefined && <div className="mys-card__nums">{numbers === "pending" ? <ShiftNumbersSkeleton /> : <ShiftNumbersLine shift={numbers} />}</div>}
      {note !== undefined && note !== null && <div className="mys-card__note">{note}</div>}
      <div className="mys-card__foot">
        {step.words !== "" && (
          <span className="mys-card__state">
            {/* A dot and a word: the button beside it is the call to act, the colour only marks what waits. */}
            <Badge tone={STEP_TONE[step.tone]} bare>{step.words}</Badge>
            {step.note !== null && <span className="mys-card__state-note">{step.note}</span>}
            {facts.map((words) => <span key={words} className="mys-card__state-note">{words}</span>)}
          </span>
        )}
        {actions !== null && <span className="mys-card__actions">{actions}</span>}
      </div>
      {report !== undefined && report !== null && <div className="mys-card__report">{report}</div>}
    </li>
  );
}

export interface ShiftCardProps {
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
