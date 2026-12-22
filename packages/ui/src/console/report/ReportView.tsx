import type { ReactNode } from "react";

import { ReportChecks } from "./ReportChecks.js";
import { ReportDiff } from "./ReportDiff.js";
import { ReportEvents } from "./ReportEvents.js";
import { ReportJson } from "./ReportJson.js";
import { ReportSnapshots } from "./ReportSnapshots.js";
import { ReportVerdicts } from "./ReportVerdicts.js";
import { duration, instant, record, REPORT_SCHEMA_VERSION, records, text } from "./read.js";

export interface ReportViewProps {
  /** A connection report of any version, as parsed JSON (`connectivityReportV1Schema` today). */
  report: unknown;
  /** The exact text that was or will be sent, when the screen has it. */
  source?: string | undefined;
  /** The zone its times are shown in; without one, the reader's own. */
  timeZone?: string | undefined;
}

const CLOCK_WORDS: Readonly<Record<string, string>> = {
  gap: "Во время проверки часы компьютера прыгнули (сон или перевод времени): время в отчёте неточное.",
  skew: "Часы компьютера спешат или отстают: время в отчёте неточное.",
  unknown: "Часы компьютера не удалось сверить: время в отчёте может быть неточным.",
};

function Part({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="report-part">
      <h3 className="report-part-title">{title}</h3>
      {children}
    </section>
  );
}

/** «10:00:00 – 10:01:30 (1 мин 30 с)»; an outage that has not ended says so. */
function whenOf(run: Record<string, unknown>, timeZone: string | undefined): string {
  const start = instant(run.startedAt, timeZone, true);
  if (run.endedAt === null || run.endedAt === undefined) return `${start}, ещё не закончилось`;
  const length = Date.parse(text(run.endedAt)) - Date.parse(text(run.startedAt));
  return `${start} – ${instant(run.endedAt, timeZone, false)}${length > 0 ? ` (${duration(length)})` : ""}`;
}

/**
 * One connection report, drawn the same in Hub's console and in ChatGoose Doctor's own window. Every string of it is
 * somebody's computer talking: it is shown as plain text, never as markup, never as a link. A check nobody has drawn
 * before needs no change here. A version it does not know is shown as raw JSON with a warning.
 *
 * This directory imports `react` and its own files alone (eslint.config.mjs): the Doctor's build copies it whole.
 */
export function ReportView({ report, source, timeZone }: ReportViewProps) {
  const body = record(report);
  if (body.schemaVersion !== REPORT_SCHEMA_VERSION) {
    const version = text(body.schemaVersion);
    return (
      <div className="report">
        <p className="report-warning" role="status">
          {version === ""
            ? "Это не похоже на отчёт о связи. Ниже он показан как есть."
            : `Незнакомая версия отчёта (${version}): этот экран умеет показывать версию ${REPORT_SCHEMA_VERSION}. Ниже отчёт показан как есть.`}
        </p>
        <ReportJson report={report} source={source} open />
      </div>
    );
  }

  const [app, run, clock] = [record(body.app), record(body.run), record(body.clock)];
  const clockWord = Object.hasOwn(CLOCK_WORDS, text(clock.status)) ? CLOCK_WORDS[text(clock.status)] : undefined;
  return (
    <div className="report">
      <p className="report-meta">
        {[
          [text(app.name), text(app.version)].filter(Boolean).join(" "),
          [text(app.os), text(app.arch)].filter(Boolean).join(", "),
          whenOf(run, timeZone),
        ].filter(Boolean).join(" · ")}
      </p>
      {clockWord !== undefined && <p className="report-warning">{clockWord}</p>}
      {body.truncated === true && (
        <p className="report-warning">Отчёт не поместился целиком: программа убрала часть событий и подробностей. Выводы и ошибки на месте.</p>
      )}
      <Part title="Выводы"><ReportVerdicts verdicts={body.verdicts} /></Part>
      <Part title="Проверки"><ReportChecks checks={body.checks} snapshots={body.snapshots} /></Part>
      {records(body.diffs).length > 0 && (
        <Part title="Что изменилось"><ReportDiff diffs={body.diffs} snapshots={body.snapshots} /></Part>
      )}
      {records(body.snapshots).length > 0 && (
        <Part title="Состояние компьютера"><ReportSnapshots snapshots={body.snapshots} timeZone={timeZone} /></Part>
      )}
      {records(body.events).length > 0 && (
        <Part title="События"><ReportEvents events={body.events} timeZone={timeZone} /></Part>
      )}
      <ReportJson report={report} source={source} />
    </div>
  );
}
