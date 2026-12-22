import { fieldText, records, text, toneOf } from "./read.js";

/** The fields of a check or of a state of the machine: a name and a value each, both plain text. */
export function ReportFields({ fields }: { fields: unknown }) {
  const rows = records(fields);
  if (rows.length === 0) return null;
  return (
    <dl className="report-fields">
      {rows.map((field, index) => (
        <div key={index} className="report-field">
          <dt>{text(field.label) || text(field.key)}</dt>
          <dd data-tone={toneOf(field.tone)}>{fieldText(field.value, field.kind, field.unit)}</dd>
        </div>
      ))}
    </dl>
  );
}
