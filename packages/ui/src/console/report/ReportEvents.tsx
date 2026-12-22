import { instant, records, text, toneOf } from "./read.js";

/** What happened while the program watched, by its clock. */
export function ReportEvents({ events, timeZone }: { events: unknown; timeZone?: string | undefined }) {
  return (
    <ol className="report-events">
      {records(events).map((event, index) => (
        <li key={index}>
          <time>{instant(event.at, timeZone, false)}</time>
          <span data-tone={toneOf(event.tone)}>{text(event.text) || text(event.type)}</span>
        </li>
      ))}
    </ol>
  );
}
