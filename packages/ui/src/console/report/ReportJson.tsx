/**
 * The report itself. `source` is the text that was or will be sent, byte for byte, when the screen has it: its SHA-256
 * is the one on the receipt. Without it the report is written out anew.
 */
export function ReportJson({ report, source, open }: { report: unknown; source?: string | undefined; open?: boolean }) {
  return (
    <details className="report-check" open={open === true}>
      <summary><span className="report-check-title">Отчёт как есть (JSON)</span></summary>
      <pre className="report-json" tabIndex={0}>{source ?? JSON.stringify(report, null, 2) ?? "Отчёта нет"}</pre>
    </details>
  );
}
