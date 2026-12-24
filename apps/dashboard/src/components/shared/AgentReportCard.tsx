import { isHubBeta } from "@/lib/hubEdition";
import { useState } from "react";
import { useBetaLayout } from "@/lib/useBetaLayout";
import { Segmented } from "@/components/ui/Segmented";
import "@agency_hub_core/ui/styles/markdown.css";

import type { AgentReportMeta, AgentReportSection } from "@agency_hub_core/contracts";
import { Markdown } from "@agency_hub_core/ui/components/Markdown";
import { moscowDayOf } from "@agency_hub_core/ui/moscow";
import { StatusBadge } from "@/components/ui/StatusBadge";
import { formatAgo, formatDateTimeMsk, formatTimeMsk } from "@/lib/format";
import { AGENT_REPORT_STATUS } from "@/lib/statusWords";

/**
 * A page an agent published (package O): its title, when it came by Moscow's
 * clock, a mark when it is older than the validity the agent gave it, and its
 * markdown in the app's own type (packages/ui Markdown). The body is the
 * agent's text: money, dates and periods in it are shown as written.
 */

export const AGENT_REPORT_SECTION_WORD: Readonly<Record<AgentReportSection, string>> = {
  traffic: "Трафик",
  team: "Команда",
  content: "Контент",
  system: "Система",
  learn: "Обучение",
};

/** «в 09:40 по Москве» today, «11 нояб., 09:40 по Москве» before. */
export function reportMoment(at: string, now: number): string {
  return moscowDayOf(at) === moscowDayOf(now) ? `в ${formatTimeMsk(at)}` : formatDateTimeMsk(at);
}

/** «Обновлено в 09:40 по Москве, 3 ч назад». */
export function reportPublishedLine(report: Pick<AgentReportMeta, "publishedAt">, now: number): string {
  return `Обновлено ${reportMoment(report.publishedAt, now)}, ${formatAgo(report.publishedAt, now)}`;
}

/** The mark of a report against its validity: none without one. */
export function reportFreshness(report: Pick<AgentReportMeta, "stale" | "staleAt">) {
  if (report.staleAt === null) return null;
  return report.stale ? AGENT_REPORT_STATUS.stale : AGENT_REPORT_STATUS.fresh;
}

export function AgentReportCard({ report, body, now, titled = true }: {
  report: AgentReportMeta;
  body: string;
  /** The server's clock of the answer. */
  now: number;
  /** False where the screen's header already names the report. */
  titled?: boolean;
}) {
  // The page, the card or the first Markdown heading names a report once.
  const narrow = useBetaLayout("(max-width: 767px)");
  const [layout, setLayout] = useState<"records" | "grid">("records");
  const titleOnCard = titled && (!isHubBeta || !/^\s*#\s/u.test(body));
  const content = !isHubBeta ? body : body.replace(/^\s*#\s+([^\r\n]+)\r?\n/u, (line, heading: string) =>
    !titled && heading.trim() === report.title.trim() ? "" : line);
  const by = report.publishedBy === null ? null : `агент «${report.publishedBy.name}»`;
  return (
    <section className="card hub-report min-w-0" aria-label={titleOnCard ? undefined : report.title} aria-labelledby={titleOnCard ? `report-${report.slug}` : undefined}>
      <header className="card-header">
        <div className="min-w-0">
          {titleOnCard && <h2 id={`report-${report.slug}`} className="card-title">{report.title}</h2>}
          <p className="card-description">
            {reportPublishedLine(report, now)}
            {by && ` · ${by}`}
          </p>
          {report.stale && report.staleAt !== null && report.validHours !== null && (
            <p className="card-description">
              Агент обновляет страницу каждые {report.validHours} ч: новая должна была прийти {reportMoment(report.staleAt, now)}.
            </p>
          )}
        </div>
        {report.stale && <StatusBadge status={AGENT_REPORT_STATUS.stale} />}
      </header>
      <div className="card-body">
        {narrow && (
          <div className="hub-report-modes">
            <Segmented label="Вид таблиц в отчёте" value={layout} onChange={setLayout}
              options={[{ value: "records", label: "По строкам" }, { value: "grid", label: "Таблица" }]} />
          </div>
        )}
        <Markdown source={content} headingLevel={3} stackTables={narrow && layout === "records"} />
      </div>
    </section>
  );
}
