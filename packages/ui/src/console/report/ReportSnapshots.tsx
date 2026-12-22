import { ReportFields } from "./ReportFields.js";
import { instant, records, text } from "./read.js";

/** The machine as it was at named moments: before the VPN, after it. */
export function ReportSnapshots({ snapshots, timeZone }: { snapshots: unknown; timeZone?: string | undefined }) {
  return records(snapshots).map((snapshot, index) => (
    <details key={index} className="report-check">
      <summary>
        <span className="report-check-title">{text(snapshot.label) || text(snapshot.id)}</span>
        <span className="report-check-summary">{instant(snapshot.takenAt, timeZone, false)}</span>
      </summary>
      <div className="report-check-body"><ReportFields fields={snapshot.fields} /></div>
    </details>
  ));
}
