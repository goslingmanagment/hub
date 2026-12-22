import { records, statusOf, text, texts } from "./read.js";

/** What the program concluded, each with the checks it follows from. */
export function ReportVerdicts({ verdicts }: { verdicts: unknown }) {
  const rows = records(verdicts);
  if (rows.length === 0) return <p className="report-empty">Программа не сделала вывода.</p>;
  return (
    <ul className="report-verdicts">
      {rows.map((verdict, index) => {
        const status = statusOf(verdict.status);
        const evidence = texts(verdict.checks);
        return (
          <li key={index} className="report-verdict" data-tone={status.tone}>
            <p className="report-verdict-title">
              <span className="report-status" data-tone={status.tone}>{status.label}</span>
              {text(verdict.title) || text(verdict.code)}
            </p>
            {text(verdict.detail) !== "" && <p>{text(verdict.detail)}</p>}
            <p className="report-code">
              {[text(verdict.code), evidence.length > 0 ? `по проверкам: ${evidence.join(", ")}` : ""].filter(Boolean).join(" · ")}
            </p>
          </li>
        );
      })}
    </ul>
  );
}
