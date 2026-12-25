import { memo, useMemo } from "react";
import { LinkButton, Money, PageLabel, Tooltip } from "@agency_hub_core/ui";
import { shiftPauseText } from "@agency_hub_core/ui/shiftLive";
import { shiftWhen } from "@agency_hub_core/ui/shiftWhen";
import { qualityOfChatterNumbers } from "@/shared/metrics";
import { shiftPath, type BackTarget } from "@/shared/links";
import { reportAhead } from "@/shared/rows/ahead";
import { ShiftCardFrame } from "@/shared/shifts/ShiftCardFrame";
import type { ShiftNumbersAnswer } from "./data.js";
import { feedStepOf, type Report } from "./model.js";

/**
 * One report of «Смены → Отчёты»: the card of «Мои» (ShiftCardFrame) with the person on it. The money is Hub's for
 * this reader: the report's total — counted «по отчёту», handed in and not counted yet «сдано» — with each page's sum
 * when there are several; before a hand-in one's own draft «предварительно» (as «Мои»), anyone else's shift its sales
 * «по правилу», in the quieter ink. What it is made of and
 * the line in time are the report's own lines once handed in, the rule's before. The comment for the next shift as
 * text. Someone else's report has no button (the card opens the shift's page); one's own has the step «Мои» shows.
 */

/** The card's money and, for a report of several pages, each page's sum. */
function ReportMoney({ report }: { report: Report }) {
  const handed = report.report;
  if (handed !== null) {
    const word = handed.source === "version" ? "по отчёту" : "сдано";
    const sum = (
      <span className="mys-card__sum">
        <Money mills={handed.totalMills} strong={handed.source === "version"} />
        <span className="mys-card__sum-word">{word}{handed.cut ? ", ваши страницы" : ""}</span>
      </span>
    );
    return (
      <div className="mys-card__money">
        {handed.cut
          ? <Tooltip content="В отчёте есть страницы, которых вы не ведёте: здесь только ваши." align="end">{sum}</Tooltip>
          : handed.source === "candidate"
            ? <Tooltip content="Отчёт сдан, но ещё не учтён: его проверяют или ждут «Подтверждаю»." align="end">{sum}</Tooltip>
            : sum}
        {handed.pages.length > 1 && (
          <ul className="rep-card__pages" aria-label="По страницам">
            {handed.pages.map((page) => (
              <li key={page.pageLabel}>
                <PageLabel label={page.pageLabel} />
                <Money mills={page.amountMills} muted={page.amountMills === 0} />
              </li>
            ))}
          </ul>
        )}
      </div>
    );
  }
  // One's own shift not handed in: its draft, as «Мои» shows it.
  if (report.draftTotalMills !== null) {
    return (
      <div className="mys-card__money">
        <Tooltip content="Черновик отчёта: сумма по правилу и вашим отметкам. Станет итоговой, когда вы сдадите смену." align="end">
          <span className="mys-card__sum"><Money mills={report.draftTotalMills} /><span className="mys-card__sum-word">предварительно</span></span>
        </Tooltip>
      </div>
    );
  }
  if (report.rule === null) return <div className="mys-card__money" />;
  return (
    <div className="mys-card__money">
      <Tooltip content="Продажи смены по правилу «чья продажа», как их видит Hub: это не отчёт. Сумма отчёта может быть другой: в нём делят продажи с коллегами и добавляют то, чего нет в Hub." align="end">
        <span className="mys-card__sum mys-card__sum--rule"><Money mills={report.rule.mills} /><span className="mys-card__sum-word">по правилу</span></span>
      </Tooltip>
    </div>
  );
}

/** The comment for the next shift: what the next shift reads, as written. */
function NextComment({ comments }: { comments: Report["comments"] }) {
  return (
    <div className="rep-card__comment">
      <span className="rep-card__comment-head">Следующей смене</span>
      {comments.map((one) => (
        <p key={`${one.modelName}:${one.comment}`} className="rep-card__comment-text">
          {one.modelName !== "" && <b>{one.modelName}: </b>}
          {one.comment}
        </p>
      ))}
    </div>
  );
}

/** Drawn again only when something of its own changed: the feed is read again often and holds every shift of the period. */
export const ReportCard = memo(function ReportCard({ report, numbers, maxSaleMills, search, back }: {
  report: Report;
  /** The shift's own numbers; `pending` — still being read; undefined — none. */
  numbers: ShiftNumbersAnswer | "pending" | undefined;
  maxSaleMills: number;
  /** The screen's address query: the shift's page keeps its period and page. */
  search: string;
  back: { back: BackTarget };
}) {
  const step = feedStepOf(report);
  const when = shiftWhen({ startedAt: report.startedAt, endedAt: report.endedAt, ongoing: report.ongoing, workedMinutes: report.workedMinutes });
  const parts = report.report?.parts ?? report.rule;
  // The same line while the report is the same, whatever else of the card changed (the address its links carry).
  const track = useMemo(() => {
    const { startedAt, endedAt, ongoing, pauses } = report;
    return { startedAt, endedAt, ongoing, pauses, sales: (report.report?.parts ?? report.rule)?.sales ?? [] };
  }, [report]);
  return (
    <ShiftCardFrame
      cardKey={String(report.shiftId)}
      page={shiftPath(report.userId, report.startedAt, search)}
      back={back}
      person={report.personName}
      when={when}
      ongoing={report.ongoing}
      pause={shiftPauseText(report)}
      workedMinutes={report.workedMinutes}
      pages={report.pages}
      money={<ReportMoney report={report} />}
      track={track}
      kinds={parts === null ? null : { parts, basis: report.report !== null ? "report" : "rule" }}
      numbers={numbers === undefined || numbers === "pending" ? numbers : { numbers: numbers.numbers, quality: qualityOfChatterNumbers(numbers.numbers), ongoing: numbers.ongoing }}
      maxSaleMills={maxSaleMills}
      note={report.comments.length > 0 ? <NextComment comments={report.comments} /> : undefined}
      // One's own step with its button: the note is the button's hint (posts copied of two models stay in sight). A
      // colleague's card has no button, its note stays.
      step={report.own && step.action !== null ? { ...step, note: step.progress ?? null } : step}
      facts={step.facts}
      actions={report.own
        ? (
          <Tooltip content={step.action !== null ? step.note ?? "" : ""} align="end">
            <LinkButton to={`/report/${report.shiftId}`} {...reportAhead(report.shiftId)} state={back} variant={step.action !== null ? "primary" : "ghost"} size="md">{step.action ?? "Открыть отчёт"}</LinkButton>
          </Tooltip>
        )
        : null}
    />
  );
});
