import {
  DIAG_PRESET_SUITES,
  DIAG_TICKET_DAYS_MAX,
  type AdminDiagTicket,
  type AdminDiagTicketIssueBody,
  type AdminDiagTicketIssueResponse,
  type AdminDiagTicketsResponse,
  type DiagPreset,
} from "@agency_hub_core/contracts";
import { Button, Card, Checkbox, Confirm, EmptyState, ErrorState, Field, LinkButton, Modal, Notice, Segmented, Select, StatusBadge, TableSkeleton, TextInput, toast } from "@agency_hub_core/ui";
import { roleLabel } from "@agency_hub_core/ui/account";
import type { StatusWord } from "@agency_hub_core/ui/statusWords";
import { useId, useState, type FormEvent } from "react";
import { useAdminUsers } from "@/api/adminUsers";
import { useDiagTickets, useIssueDiagTicket, useRevokeDiagTicket } from "@/api/dev";
import { KernelApiError } from "@/api/sdk";
import { formatDateTime } from "@agency_hub_core/look/format";
import { PRESET_WORDS, presetWord, TICKET_ORIGIN_WORDS } from "./connectivityWords.js";

const DEFAULT_DAYS = 7;
const PRESETS = Object.keys(DIAG_PRESET_SUITES) as DiagPreset[];

function ticketState(ticket: AdminDiagTicket): StatusWord & { live: boolean } {
  if (ticket.revokedAt !== null) return { word: "Отозван", tone: "off", live: false };
  if (Date.parse(ticket.expiresAt) <= Date.now()) return { word: "Истёк", tone: "off", live: false };
  if (ticket.usedCount >= ticket.maxReports) return { word: "Отчёты кончились", tone: "warning", live: true };
  return { word: "Действует", tone: "success", live: true };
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
    <Card
      padding="none"
      title="Билеты ChatGoose Doctor"
      description="Человек открывает ссылку, скачивает программу и проверяет связь. Билет решает, что проверить и от чьего имени придёт отчёт."
      actions={<Button variant="primary" size="sm" disabled={!data} onClick={() => setIssuing(true)}>Выдать билет</Button>}
    >
      {data && !data.doctorEnabled && (
        <div className="ui-card__body">
          <Notice tone="off" action={<LinkButton size="sm" to="/system/dev#config-connectionDoctorEnabled">Открыть параметр</LinkButton>}>
            ChatGoose Doctor выключен: билет выдать можно, но Hub его пока не примет.
          </Notice>
        </div>
      )}
      <div className="ui-card__body">
        <Segmented
          label="Какие билеты показать"
          value={all ? "all" : "live"}
          options={[{ value: "live", label: "Действуют" }, { value: "all", label: "Все за 7 дней" }]}
          onChange={(value) => setAll(value === "all")}
        />
      </div>
      {!data ? (
        query.isLoading ? <TableSkeleton rows={3} columns={6} /> : <ErrorState onRetry={query.refetch} />
      ) : data.tickets.length === 0 ? (
        <EmptyState title={all ? "Билетов за 7 дней не было" : "Действующих билетов нет"} />
      ) : (
        <div className="ui-table-wrap">
          <table className="ui-table hub-doctor-tickets">
            <thead>
              <tr>
                <th>Кому</th>
                <th>Проверки</th>
                <th>Состояние</th>
                <th className="ui-table__num">Отчётов</th>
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
                      <span className="cell-second">{ticket.subject.kind === "guest" ? "гость" : ticket.subject.username} · <code className="sys-code md:whitespace-nowrap">{ticket.codePrefix}…</code></span>
                    </td>
                    <td>
                      {presetWord(ticket.preset)}
                      {ticket.vpnNodes.length > 0 && <span className="cell-second">узлы VPN: {ticket.vpnNodes.join(", ")}</span>}
                    </td>
                    <td className="status-col"><StatusBadge status={state} /></td>
                    <td className="ui-table__num"><span className="hub-duration">Отчётов </span>{ticket.usedCount} из {ticket.maxReports}</td>
                    <td className="ui-table__muted">
                      <span className="block md:whitespace-nowrap"><span className="hub-duration">До </span>{formatDateTime(ticket.expiresAt, { yearUnlessCurrent: true })}</span>
                      <span className="cell-second">выдан {TICKET_ORIGIN_WORDS[ticket.origin]} {formatDateTime(ticket.createdAt, { yearUnlessCurrent: true })}</span>
                    </td>
                    <td className="sys-actions">
                      {state.live && <Button size="sm" onClick={() => setRevoking(ticket)}>Отозвать</Button>}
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
        <Confirm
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
    </Card>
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
  const formId = useId();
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
    <Modal
      title="Билет ChatGoose Doctor"
      onClose={() => { if (!issue.isPending) close(); }}
      actions={(
        <>
          <Button disabled={issue.isPending} onClick={close}>Отмена</Button>
          <Button variant="primary" type="submit" form={formId} disabled={!whoOk || !daysOk || issue.isPending}>
            {issue.isPending ? "Выдаём…" : "Выдать билет"}
          </Button>
        </>
      )}
    >
      <form id={formId} className="space-y-4" onSubmit={submit}>
        <Segmented
          label="Кому билет"
          value={kind}
          options={[{ value: "user", label: "Сотруднику" }, { value: "guest", label: "Гостю без логина" }]}
          onChange={setKind}
        />
        {kind === "user" ? (
          <Field label="Логин" error={users.isError ? "Список логинов не пришёл. Закройте окно и попробуйте ещё раз." : undefined}>
            {(control) => (
              <Select {...control} value={login} onChange={(event) => setLogin(event.target.value)}>
                <option value="">Выберите</option>
                {logins.map((user) => <option key={user.id} value={user.username}>{user.username} ({roleLabel(user.role).toLowerCase()})</option>)}
              </Select>
            )}
          </Field>
        ) : (
          <Field label="Имя гостя" hint="Под этим именем отчёт появится в списке. Гостю узлы VPN не предлагаются.">
            {(control) => <TextInput {...control} value={guest} minLength={2} maxLength={80} autoComplete="off" onChange={(event) => setGuest(event.target.value)} />}
          </Field>
        )}
        <Field label="Что проверить" hint={PRESET_WORDS[preset].why}>
          {(control) => (
            <Select {...control} value={preset} onChange={(event) => setPreset(event.target.value as DiagPreset)}>
              {PRESETS.map((one) => <option key={one} value={one}>{PRESET_WORDS[one].label}</option>)}
            </Select>
          )}
        </Field>
        {offersNodes && (
          <fieldset className="sys-stack-8">
            <legend className="ui-field__label mb-2">Узлы VPN для пробы</legend>
            {server.vpnNodes.map((node) => (
              <Checkbox
                key={node}
                label={node}
                checked={nodes.includes(node)}
                onChange={(checked) => setNodes(checked ? [...nodes, node] : nodes.filter((one) => one !== node))}
              />
            ))}
            {!server.vpnProbeEnabled && <p className="ui-field__hint">Проба VPN сейчас выключена: узлы сохранятся в билете и заработают, когда её включат.</p>}
          </fieldset>
        )}
        <Field label="Сколько дней действует" error={daysOk ? undefined : `От 1 до ${DIAG_TICKET_DAYS_MAX} дней.`}>
          {(control) => (
            <TextInput
              {...control}
              type="number"
              inputMode="numeric"
              min={1}
              max={DIAG_TICKET_DAYS_MAX}
              value={days}
              onChange={(event) => setDays(event.target.value)}
            />
          )}
        </Field>
        {issue.isError && <Notice tone="danger" role="alert">{issueProblem(issue.error)}</Notice>}
      </form>
    </Modal>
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
    <Modal
      title={`Билет: ${who}`}
      onClose={onClose}
      explicitCloseOnly
      actions={(
        <>
          <Button onClick={onClose}>Готово</Button>
          <Button variant="primary" data-autofocus onClick={() => void copy()}>Скопировать ссылку</Button>
        </>
      )}
    >
      <Notice tone="warning">Ссылка показывается один раз. Скопируйте её сейчас и отправьте человеку: заново её не посмотреть, можно только выдать новый билет.</Notice>
      <Field
        label="Ссылка"
        hint={`Действует до ${formatDateTime(ticket.expiresAt, { yearUnlessCurrent: true })}. Билет уже внутри ссылки; если программа спросит код, это ${ticket.code}.`}
      >
        {(control) => <TextInput {...control} className="sys-code-cell" readOnly value={ticket.link} onFocus={(event) => event.currentTarget.select()} />}
      </Field>
    </Modal>
  );
}
