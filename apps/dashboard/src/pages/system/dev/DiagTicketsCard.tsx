import { isHubBeta } from "@/lib/hubEdition";
import {
  DIAG_PRESET_SUITES,
  DIAG_TICKET_DAYS_MAX,
  type AdminDiagTicket,
  type AdminDiagTicketIssueBody,
  type AdminDiagTicketIssueResponse,
  type AdminDiagTicketsResponse,
  type DiagPreset,
} from "@agency_hub_core/contracts";
import { toast } from "@agency_hub_core/ui";
import { roleLabel } from "@agency_hub_core/ui/account";
import { useState, type FormEvent } from "react";
import { Link } from "react-router";
import { useAdminUsers, useDiagTickets, useIssueDiagTicket, useRevokeDiagTicket } from "@/api/queries";
import { KernelApiError } from "@/api/sdk";
import { ConfirmModal } from "@/components/shared/ConfirmModal";
import { Field } from "@/components/shared/Field";
import { ModalShell } from "@/components/shared/ModalShell";
import { NoAnswerPanel, StatusPanel } from "@/components/shared/StatusPanel";
import { TableSkeleton } from "@/components/shared/TableSkeleton";
import { Notice } from "@/components/ui/Notice";
import { Segmented } from "@/components/ui/Segmented";
import { formatDateTime } from "@/lib/format";
import { PRESET_WORDS, presetWord, TICKET_ORIGIN_WORDS } from "./connectivityWords.js";

const DEFAULT_DAYS = 7;
const PRESETS = Object.keys(DIAG_PRESET_SUITES) as DiagPreset[];

function ticketState(ticket: AdminDiagTicket): { label: string; badge: string; live: boolean } {
  if (ticket.revokedAt !== null) return { label: "Отозван", badge: "badge badge-off", live: false };
  if (Date.parse(ticket.expiresAt) <= Date.now()) return { label: "Истёк", badge: "badge badge-off", live: false };
  if (ticket.usedCount >= ticket.maxReports) return { label: "Отчёты кончились", badge: "badge badge-warning", live: true };
  return { label: "Действует", badge: "badge badge-success", live: true };
}

const subjectName = (ticket: AdminDiagTicket) => ticket.subject.name || ticket.subject.username || "Без имени";

/** ChatGoose Doctor's tickets: who may open the program and send a report, and the link that gives the right. */
export function DiagTicketsCard() {
  const [all, setAll] = useState(false);
  const [issuing, setIssuing] = useState(false);
  const [revoking, setRevoking] = useState<AdminDiagTicket | null>(null);
  const query = useDiagTickets(all);
  const revoke = useRevokeDiagTicket();
  const { data } = query;

  const closeRevoke = () => { setRevoking(null); revoke.reset(); };

  return (
    <section className="card" aria-labelledby="diag-tickets-title">
      <div className="card-header">
        <div className="min-w-0 flex-1 sys-measure">
          <h2 className="card-title" id="diag-tickets-title">Билеты ChatGoose Doctor</h2>
          <p className="card-description">
            Человек открывает ссылку, скачивает программу и проверяет связь. Билет решает, что проверить и от чьего имени придёт отчёт.
          </p>
        </div>
        <button type="button" className="btn btn-primary btn-sm" disabled={!data} onClick={() => setIssuing(true)}>Выдать билет</button>
      </div>
      {data && !data.doctorEnabled && (
        <div className="card-body sys-card-notice">
          <Notice tone="off" action={<Link to="/system/dev#config-connectionDoctorEnabled" className="btn btn-sm">Открыть параметр</Link>}>
            ChatGoose Doctor выключен: билет выдать можно, но Hub его пока не примет.
          </Notice>
        </div>
      )}
      <div className="card-body sys-card-notice">
        <Segmented
          label="Какие билеты показать"
          value={all ? "all" : "live"}
          options={[{ value: "live", label: "Действуют" }, { value: "all", label: "Все за 7 дней" }]}
          onChange={(value) => setAll(value === "all")}
        />
      </div>
      {!data ? (
        query.isLoading ? <TableSkeleton rows={3} columns={6} /> : <NoAnswerPanel retry={query.refetch} />
      ) : data.tickets.length === 0 ? (
        <StatusPanel title={all ? "Билетов за 7 дней не было" : "Действующих билетов нет"} />
      ) : (
        <div className="table-wrap">
          <table className={isHubBeta ? "data-table hub-doctor-tickets" : "data-table"}>
            <thead>
              <tr>
                <th>Кому</th>
                <th>Проверки</th>
                <th>Состояние</th>
                <th className="num">Отчётов</th>
                <th>Действует до</th>
                <th aria-label="Действия" />
              </tr>
            </thead>
            <tbody>
              {data.tickets.map((ticket) => {
                const state = ticketState(ticket);
                return (
                  <tr key={ticket.id} className={state.live ? undefined : "sys-mute"}>
                    <td>
                      <span className="font-medium">{subjectName(ticket)}</span>
                      <span className="cell-second">{ticket.subject.kind === "guest" ? "гость" : ticket.subject.username} · <code className="sys-code whitespace-nowrap">{ticket.codePrefix}…</code></span>
                    </td>
                    <td>
                      {presetWord(ticket.preset)}
                      {ticket.vpnNodes.length > 0 && <span className="cell-second">узлы VPN: {ticket.vpnNodes.join(", ")}</span>}
                    </td>
                    <td className="status-col"><span className={state.badge}>{state.label}</span></td>
                    <td className="num">{isHubBeta && <span className="hub-duration">Отчётов </span>}{ticket.usedCount} из {ticket.maxReports}</td>
                    <td className="muted">
                      <span className="block whitespace-nowrap">{isHubBeta && <span className="hub-duration">До </span>}{formatDateTime(ticket.expiresAt, { yearUnlessCurrent: true })}</span>
                      <span className="cell-second whitespace-nowrap">выдан {TICKET_ORIGIN_WORDS[ticket.origin]} {formatDateTime(ticket.createdAt, { yearUnlessCurrent: true })}</span>
                    </td>
                    <td className="sys-actions">
                      {state.live && <button type="button" className="btn btn-sm" onClick={() => setRevoking(ticket)}>Отозвать</button>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {issuing && data && <IssueTicketModal server={data} onClose={() => setIssuing(false)} />}
      {revoking && (
        <ConfirmModal
          title={`Отозвать билет: ${subjectName(revoking)}?`}
          message="Программа с этим билетом больше не сможет прислать отчёт. Уже присланные отчёты останутся."
          confirmLabel="Отозвать"
          pendingLabel="Отзываем…"
          isPending={revoke.isPending}
          error={revoke.isError
            ? revoke.error instanceof KernelApiError && revoke.error.status === 404
              ? "Этот билет уже отозван."
              : "Hub не ответил: неизвестно, отозван ли билет. Обновите список."
            : undefined}
          onConfirm={() => revoke.mutate(revoking.id, { onSuccess: () => { closeRevoke(); toast.success("Билет отозван"); } })}
          onClose={closeRevoke}
        />
      )}
    </section>
  );
}

function issueProblem(error: unknown): string {
  if (error instanceof KernelApiError) {
    if (error.status === 404) return "Такого действующего логина нет.";
    if (error.status === 400) return "Hub не принял билет: проверьте, кому он и какие узлы VPN выбраны.";
    if (error.status === 429) return "Слишком много билетов подряд. Подождите минуту.";
  }
  return "Hub не ответил: неизвестно, выдан ли билет. Посмотрите список, прежде чем выдавать ещё один.";
}

/** The form, and after it the link. The link lives in the mutation's result alone and leaves memory with the window. */
function IssueTicketModal({ server, onClose }: { server: AdminDiagTicketsResponse; onClose: () => void }) {
  const issue = useIssueDiagTicket();
  const users = useAdminUsers();
  const [kind, setKind] = useState<"user" | "guest">("user");
  const [login, setLogin] = useState("");
  const [guest, setGuest] = useState("");
  const [preset, setPreset] = useState<DiagPreset>("outage");
  const [nodes, setNodes] = useState<readonly string[]>([]);
  const [days, setDays] = useState(String(DEFAULT_DAYS));

  const close = () => { issue.reset(); onClose(); };
  if (issue.data) return <TicketReveal ticket={issue.data} who={kind === "guest" ? guest.trim() : login} onClose={close} />;

  const logins = (users.data ?? []).filter((user) => user.disabledAt === null && user.deletedAt === null)
    .sort((a, b) => a.username.localeCompare(b.username));
  const daysNumber = Number(days);
  const daysOk = Number.isInteger(daysNumber) && daysNumber >= 1 && daysNumber <= DIAG_TICKET_DAYS_MAX;
  const whoOk = kind === "guest" ? guest.trim().length >= 2 : login !== "";
  // A guest is never offered the agency's VPN: Hub refuses it, and the form does not ask.
  const offersNodes = kind === "user" && server.vpnNodes.length > 0;

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!whoOk || !daysOk || issue.isPending) return;
    const body: AdminDiagTicketIssueBody = {
      ...(kind === "guest" ? { guest: guest.trim() } : { login }),
      preset,
      days: daysNumber,
      ...(offersNodes && nodes.length > 0 ? { vpnNodes: [...nodes] } : {}),
    };
    issue.mutate(body);
  }

  return (
    <ModalShell title="Билет ChatGoose Doctor" onClose={() => { if (!issue.isPending) close(); }} size="short">
      <form className="space-y-4" onSubmit={submit}>
        <Segmented
          label="Кому билет"
          value={kind}
          options={[{ value: "user", label: "Сотруднику" }, { value: "guest", label: "Гостю без логина" }]}
          onChange={setKind}
        />
        {kind === "user" ? (
          <Field label="Логин" error={users.isError ? "Список логинов не пришёл. Закройте окно и попробуйте ещё раз." : undefined}>
            <select className="select" value={login} onChange={(event) => setLogin(event.target.value)}>
              <option value="">Выберите</option>
              {logins.map((user) => <option key={user.id} value={user.username}>{user.username} ({roleLabel(user.role).toLowerCase()})</option>)}
            </select>
          </Field>
        ) : (
          <Field label="Имя гостя" hint="Под этим именем отчёт появится в списке. Гостю узлы VPN не предлагаются.">
            <input className="input" value={guest} minLength={2} maxLength={80} autoComplete="off" onChange={(event) => setGuest(event.target.value)} />
          </Field>
        )}
        <Field label="Что проверить" hint={PRESET_WORDS[preset].why}>
          <select className="select" value={preset} onChange={(event) => setPreset(event.target.value as DiagPreset)}>
            {PRESETS.map((one) => <option key={one} value={one}>{PRESET_WORDS[one].label}</option>)}
          </select>
        </Field>
        {offersNodes && (
          <fieldset className="sys-stack-8">
            <legend className="field-label">Узлы VPN для пробы</legend>
            {server.vpnNodes.map((node) => (
              <label key={node} className="fan-check">
                <input
                  type="checkbox"
                  checked={nodes.includes(node)}
                  onChange={(event) => setNodes(event.target.checked ? [...nodes, node] : nodes.filter((one) => one !== node))}
                />
                {node}
              </label>
            ))}
            {!server.vpnProbeEnabled && <p className="field-hint">Проба VPN сейчас выключена: узлы сохранятся в билете и заработают, когда её включат.</p>}
          </fieldset>
        )}
        <Field label="Сколько дней действует" error={daysOk ? undefined : `От 1 до ${DIAG_TICKET_DAYS_MAX} дней.`}>
          <input className="input" type="number" inputMode="numeric" min={1} max={DIAG_TICKET_DAYS_MAX} value={days} onChange={(event) => setDays(event.target.value)} />
        </Field>
        {issue.isError && <Notice tone="danger" role="alert">{issueProblem(issue.error)}</Notice>}
        <div className="dialog-actions">
          <button type="button" className="btn" disabled={issue.isPending} onClick={close}>Отмена</button>
          <button type="submit" className="btn btn-primary" disabled={!whoOk || !daysOk || issue.isPending}>{issue.isPending ? "Выдаём…" : "Выдать билет"}</button>
        </div>
      </form>
    </ModalShell>
  );
}

function TicketReveal({ ticket, who, onClose }: { ticket: AdminDiagTicketIssueResponse; who: string; onClose: () => void }) {
  async function copy() {
    try {
      await navigator.clipboard.writeText(ticket.link);
      toast.success("Скопировано");
    } catch {
      toast.error("Буфер обмена недоступен: выделите ссылку и скопируйте вручную, не закрывая окно.");
    }
  }
  return (
    <ModalShell title={`Билет: ${who}`} onClose={onClose} closeLabel="Готово" explicitCloseOnly size="short">
      <div className="space-y-4">
        <Notice tone="warning">Ссылка показывается один раз. Скопируйте её сейчас и отправьте человеку: заново её не посмотреть, можно только выдать новый билет.</Notice>
        <Field label="Ссылка" hint={`Действует до ${formatDateTime(ticket.expiresAt, { yearUnlessCurrent: true })}. Билет уже внутри ссылки; если программа спросит код, это ${ticket.code}.`}>
          <input className="input sys-code-cell" readOnly value={ticket.link} onFocus={(event) => event.currentTarget.select()} />
        </Field>
        <div className="dialog-actions">
          <button type="button" className="btn" onClick={onClose}>Готово</button>
          <button type="button" className="btn btn-primary" data-autofocus onClick={() => void copy()}>Скопировать ссылку</button>
        </div>
      </div>
    </ModalShell>
  );
}
