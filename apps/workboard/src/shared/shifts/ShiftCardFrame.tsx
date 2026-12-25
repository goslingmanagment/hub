import type { MouseEvent, ReactNode } from "react";
import { Link, useNavigate } from "react-router";
import { Badge, PageLabels, Person, Tooltip } from "@agency_hub_core/ui";
import { formatMills } from "@agency_hub_core/look/format";
import { KINDS, shareOf, shareText } from "@agency_hub_core/ui/people/words";
import { ruPlural } from "@agency_hub_core/look/plural";
import { shiftDurationHint, type ShiftWhen } from "@agency_hub_core/ui/shiftWhen";
import type { BackTarget } from "@/shared/links";
import { useCardHeight } from "./cardHeights";
import { KIND_SHORT, STEP_TONE, type ReportStep, type StatsShift } from "./ownShifts";
import { ShiftNumbersLine, ShiftNumbersSkeleton, type ShiftNumbers } from "./ShiftNumbers";
import { ShiftTrack, type TrackShift } from "./ShiftTrack";
import "./shift-card.css";

/**
 * One shift as a card: its report at a glance. When (the day, the clock, «сейчас»), the pages and the time worked; the
 * money — the report's one number («по отчёту»; a draft's, «предварительно»), else, before any report, the shift's sales
 * by the rule («по правилу»), never a third; the shift's line in time with a bead per sale; what its sales are made of;
 * its numbers; and where the report stands, with the one step to take when something is due.
 *
 * The card opens the shift's page (`/shifts/:userId/:shiftStart`: the report, its numbers and the pulse in one place);
 * its button opens the board. «Мои смены» draws its own shifts in it (screens/shifts/mine/ShiftCard.tsx), «Смены →
 * Отчёты» everyone's reports, the person on each (screens/shift-reports/ReportCard.tsx).
 */

/** What some sales are made of: Hub's count, their whole and its parts by kind (the parts add up to the whole). */
interface KindsParts {
  count: number;
  mills: number;
  byKind: StatsShift["byKind"];
}

/**
 * What the shift's sales are made of: the shares by kind in words, each with its key (the beads' colour on the line in
 * time). The parts are Hub's sums: by the rule («Мои», a shift with nothing handed in), or the report's own lines
 * (`basis` says which, on hover).
 */
function KindsLine({ parts, ongoing, basis = "rule" }: { parts: KindsParts; ongoing: boolean; basis?: "rule" | "report" }) {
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

interface ShiftCardFrameProps {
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
