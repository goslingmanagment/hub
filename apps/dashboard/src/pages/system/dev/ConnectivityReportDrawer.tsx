import type { AdminConnectivityReportResponse } from "@agency_hub_core/contracts";
import { MOSCOW_TIME_ZONE } from "@agency_hub_core/shared";
import { ReportView } from "@agency_hub_core/ui/console/report";
import { roleLabel } from "@agency_hub_core/ui/account";
import { KernelApiError } from "@/api/sdk";
import { useConnectivityReport } from "@/api/dev";
import { NoAnswerPanel, StatusPanel } from "@agency_hub_core/ui/console/StatusPanel";
import { TableSkeleton } from "@agency_hub_core/ui/console/TableSkeleton";
import { Drawer } from "@agency_hub_core/ui/console/Drawer";
import { KeyValue } from "@/components/ui/KeyValue";
import { formatDateTime } from "@agency_hub_core/look/format";
import { momentOr } from "../shared.js";
import { CORRELATION_WORDS, correlationLabel, PHASE_WORDS, PLATFORM_WORDS, SOURCE_WORDS, suiteWord } from "./connectivityWords.js";

const RECEIPT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** One report on the right, `?report=<receipt>`: whose, how it reached Hub, then the report itself. */
export function ConnectivityReportDrawer({ receiptId, onOpen, onClose }: {
  receiptId: string;
  onOpen: (receiptId: string) => void;
  onClose: () => void;
}) {
  return RECEIPT.test(receiptId)
    ? <KeptReport receiptId={receiptId} onOpen={onOpen} onClose={onClose} />
    : <Drawer title="Отчёт о связи" onClose={onClose}><Gone /></Drawer>;
}

function Gone() {
  return <StatusPanel title="Такого отчёта нет" description="Отчёты хранятся 30 дней, потом Hub их удаляет." />;
}

function KeptReport({ receiptId, onOpen, onClose }: { receiptId: string; onOpen: (receiptId: string) => void; onClose: () => void }) {
  const query = useConnectivityReport(receiptId);
  const { data } = query;
  if (!data) {
    return (
      <Drawer title="Отчёт о связи" onClose={onClose}>
        {query.isLoading ? <TableSkeleton rows={6} columns={2} />
          : query.error instanceof KernelApiError && query.error.status === 404 ? <Gone />
          : <NoAnswerPanel retry={query.refetch} />}
      </Drawer>
    );
  }
  return (
    <Drawer title={`${data.subject.name || data.subject.username || "Без имени"}: ${suiteWord(data.suite)}`} onClose={onClose}>
      <div className="space-y-6">
        <KeyValue rows={factsOf(data, onOpen)} />
        {data.nearestVpnProbes.length > 0 && <NearestProbes report={data} onOpen={onOpen} />}
        <ReportView key={data.receiptId} report={data.report} timeZone={MOSCOW_TIME_ZONE} />
      </div>
    </Drawer>
  );
}

function factsOf(data: AdminConnectivityReportResponse, onOpen: (receiptId: string) => void) {
  const { subject, correlation } = data;
  return [
    { label: "Кто", value: subject.kind === "guest" ? `${subject.name} (гость)` : [subject.name, subject.username, roleLabel(subject.role ?? "").toLowerCase()].filter(Boolean).join(" · ") },
    { label: "Программа", value: `${SOURCE_WORDS[data.source]} ${data.clientVersion}, ${PLATFORM_WORDS[data.platform]}` },
    { label: "Получен", value: `${momentOr(data.receivedAt)}${data.ingressHost ? ` · ${data.ingressHost}` : ""}` },
    // An extension's report keeps no address at all: the row would only raise the question.
    ...(data.source === "doctor" ? [{
      label: "IP",
      value: <>{data.clientIp ?? "—"}{data.vpnAgencyEgress !== null && <> <span className="badge badge-accent">наш VPN: {data.vpnAgencyEgress}</span></>}</>,
    }] : []),
    ...(correlation === null ? [] : [{
      label: "Другая программа",
      value: (
        <>
          <span className="block">{correlationLabel(data)}</span>
          <span className="cell-second">{CORRELATION_WORDS[correlation.state].why}</span>
          {correlation.receiptIds.map((id, index) => (
            <button key={id} type="button" className="btn btn-sm mt-2 mr-2" onClick={() => onOpen(id)}>
              {correlation.receiptIds.length === 1 ? "Открыть её отчёт" : `Открыть её отчёт ${index + 1}`}
            </button>
          ))}
        </>
      ),
    }]),
    ...(data.phases.length > 1 ? [{
      label: "Этапы",
      value: (
        <span className="sys-inline-links">
          {data.phases.map((phase) => (phase.receiptId === data.receiptId
            ? <span key={phase.receiptId}>{PHASE_WORDS[phase.phase]} (открыт)</span>
            : <button key={phase.receiptId} type="button" className="link" onClick={() => onOpen(phase.receiptId)}>{PHASE_WORDS[phase.phase]}</button>))}
        </span>
      ),
    }] : []),
    { label: "SHA-256", value: <code className="sys-code break-all">{data.reportSha256}</code> },
    { label: "Хранится до", value: formatDateTime(data.expiresAt, { yearUnlessCurrent: true }) },
  ];
}

/** Beside a probe of a VPN node: did anyone's probe with the very same settings pass. It tells a broken node from a blocked person. */
function NearestProbes({ report, onOpen }: { report: AdminConnectivityReportResponse; onOpen: (receiptId: string) => void }) {
  return (
    <section className="space-y-3">
      <p className="sys-label">Удачная проба с теми же настройками VPN</p>
      <ul className="sys-stack-8">
        {report.nearestVpnProbes.map(({ configVersion, success }) => (
          <li key={configVersion} className="sys-row-between">
            <span>
              <code className="sys-code">{configVersion}</code>{" "}
              {success === null
                ? "Других удачных проб за 30 дней нет."
                : `${success.subjectName}, ${PLATFORM_WORDS[success.platform]}, ${momentOr(success.startedAt)}`}
            </span>
            {success !== null && <button type="button" className="btn btn-sm" onClick={() => onOpen(success.receiptId)}>Открыть</button>}
          </li>
        ))}
      </ul>
    </section>
  );
}
