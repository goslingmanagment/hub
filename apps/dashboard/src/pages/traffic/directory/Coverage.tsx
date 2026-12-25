import { useState } from "react";
import { ChevronDown, X } from "lucide-react";
import { formatDayRange } from "@agency_hub_core/look/format";
import { IconButton } from "@agency_hub_core/ui";
import { METRIC, type Report } from "./report";

function ranges(indices: number[], report: Report) {
  const groups: { from: number; to: number }[] = [];
  for (const index of indices) {
    const prev = groups.at(-1);
    if (prev && prev.to === index - 1) prev.to = index;
    else groups.push({ from: index, to: index });
  }
  return groups.map(({ from, to }) => formatDayRange(report.slots[from]!.date, report.slots[to]!.date)).join(", ");
}

/** Collapse a missed page read into one explanation across affected links. */
export function Coverage({ report }: { report: Report }) {
  const [detail, setDetail] = useState(false);
  const fields = report.now.partial;
  const counter = report.sources.some((row) => row.counter && row.now.partial.length);
  if (!fields.length && !report.before.partial.length && !counter) return null;
  const message = fields.length
    ? fields.length === 4 ? "Неполные данные по всем показателям"
      : "Неполные данные · " + fields.map((key) => METRIC[key].short.toLowerCase()).join(", ")
    : counter ? "Есть пропуски в счётчике страницы" : "Есть пропуски за " + report.dates.previous;
  return (
    <div className="tf-coverage">
      <button className="tr-gaps" aria-expanded={detail} aria-controls={detail ? "tr-coverage" : undefined}
        onClick={() => setDetail(!detail)} type="button">{message}<ChevronDown size={14} /></button>
      {detail && <MissingDays report={report} close={() => setDetail(false)} />}
    </div>
  );
}

function MissingDays({ report, close }: { report: Report; close: () => void }) {
  const issues = new Map<string, Set<number>>();
  function add(label: string, index: number) {
    const days = issues.get(label) ?? new Set<number>();
    days.add(index);
    issues.set(label, days);
  }
  for (const row of report.sources) {
    for (const link of row.links) {
      link.days.forEach((value, i) => {
        if (value.partial.includes("fans")) add(link.page + " · не все ссылки удалось проверить", i);
        else if (value.partial.includes("money") && value.partial.includes("spenders")) add(link.title + " · нет данных о доходе и платящих", i);
        else if (value.partial.includes("money")) add(link.title + " · нет данных о доходе", i);
        else if (value.partial.includes("spenders")) add(link.title + " · нет числа платящих", i);
        else if (value.partial.includes("clicks")) add(link.title + " · нет данных о кликах", i);
      });
    }
    if (row.counter) row.days.forEach((value, i) => {
      if (value.partial.length) add(row.title + " · счётчик подписчиков не закрыт", i);
    });
  }
  return (
    <section className="ui-card tr-coverage" id="tr-coverage">
      <div className="tr-section-line">
        <h3>Где не хватает данных</h3>
        <IconButton size="sm" icon={X} label="Закрыть сведения о пропусках" onClick={close} />
      </div>
      {Array.from(issues).map(([label, indices]) =>
        <div className="tr-section-line" key={label}>
          <span>{label}</span><b>{ranges([...indices].sort((a, b) => a - b), report)}</b>
        </div>)}
      <p>Пунктиром отмечены суммы по доступным данным. Прочерк означает, что измерения нет. Ноль — измерение есть.</p>
      {report.before.partial.length > 0 && <p>За {report.dates.previous} данные неполные. Процент изменения доступен только при полных данных.</p>}
    </section>
  );
}
