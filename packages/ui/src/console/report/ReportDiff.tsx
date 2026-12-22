import { fieldText, records, text, toneOf } from "./read.js";

/** What changed on the machine between two of its moments. */
export function ReportDiff({ diffs, snapshots }: { diffs: unknown; snapshots: unknown }) {
  const labels = new Map(records(snapshots).map((one) => [text(one.id), text(one.label)]));
  const nameOf = (id: unknown) => labels.get(text(id)) || text(id);
  return records(diffs).map((diff, index) => {
    const changes = records(diff.changes);
    return (
      <div key={index} className="report-table-wrap">
        <table className="report-table">
          <thead>
            <tr><th>Что изменилось</th><th>{nameOf(diff.from)}</th><th>{nameOf(diff.to)}</th></tr>
          </thead>
          <tbody>
            {changes.length === 0 && <tr><td colSpan={3}>Ничего не изменилось.</td></tr>}
            {changes.map((change, row) => (
              <tr key={row}>
                <th scope="row">{text(change.label) || text(change.key)}</th>
                <td>{fieldText(change.before)}</td>
                <td data-tone={toneOf(change.tone)}>{fieldText(change.after)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  });
}
