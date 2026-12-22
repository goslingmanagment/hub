import { ReportFields } from "./ReportFields.js";
import { duration, record, records, statusOf, text, type ReportRecord } from "./read.js";

/** The checks in the order they ran, under their own groups. A group's name is the report's: Hub keeps no list. */
function groupsOf(checks: readonly ReportRecord[]): Array<[group: string, checks: ReportRecord[]]> {
  const groups = new Map<string, ReportRecord[]>();
  for (const check of checks) {
    const group = text(check.group);
    groups.set(group, [...(groups.get(group) ?? []), check]);
  }
  return [...groups];
}

/** Words for the groups known today; any other is shown as it is named. */
const GROUP_WORDS: Readonly<Record<string, string>> = {
  network: "Сеть", previews: "Превью", stream: "Поток", session: "Наблюдение", ecosystem: "Наши сервисы",
  contentops: "ContentOps", vpn: "VPN", vpnprobe: "Проба VPN", system: "Компьютер", browser: "Браузер", firefox: "Firefox",
};

function Check({ check, snapshotLabel }: { check: ReportRecord; snapshotLabel: string }) {
  const status = statusOf(check.status);
  const error = record(check.error);
  const failed = check.status === "fail" || check.status === "warn";
  const facts = [
    text(check.type),
    snapshotLabel,
    typeof check.ms === "number" ? duration(check.ms) : "",
  ].filter(Boolean);
  return (
    <details className="report-check" open={failed}>
      <summary>
        <span className="report-status" data-tone={status.tone}>{status.label}</span>
        <span className="report-check-title">
          {text(check.title) || text(check.type)}
          {text(check.target) !== "" && <span className="report-target">{text(check.target)}</span>}
        </span>
        {text(check.summary) !== "" && <span className="report-check-summary">{text(check.summary)}</span>}
      </summary>
      <div className="report-check-body">
        {text(error.code) !== "" && (
          <p className="report-error">Ошибка: {[text(error.code), text(error.message)].filter(Boolean).join(", ")}</p>
        )}
        <ReportFields fields={check.fields} />
        <p className="report-code">{facts.join(" · ")}</p>
      </div>
    </details>
  );
}

/** Every check with what it measured. What failed stands open. */
export function ReportChecks({ checks, snapshots }: { checks: unknown; snapshots: unknown }) {
  const rows = records(checks);
  if (rows.length === 0) return <p className="report-empty">Проверок в отчёте нет.</p>;
  const labels = new Map(records(snapshots).map((one) => [text(one.id), text(one.label)]));
  return (
    <>
      {groupsOf(rows).map(([group, members]) => (
        <div key={group} className="report-group">
          <h4 className="report-group-title">
            {(Object.hasOwn(GROUP_WORDS, group) ? GROUP_WORDS[group] : group) || "Без группы"}
          </h4>
          {members.map((check, index) => (
            <Check key={index} check={check} snapshotLabel={labels.get(text(check.snapshot)) || text(check.snapshot)} />
          ))}
        </div>
      ))}
    </>
  );
}
