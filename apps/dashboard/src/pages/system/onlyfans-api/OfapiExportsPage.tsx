import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { OFAPI_TYPED_EXPORT_PROFILES, type OfapiTypedExportProfile } from "@agency_hub_core/shared";
import { useAuthMe } from "@/api/auth";
import { ofapiExportActions, ofapiExportJobsQueryOptions, readOfapiExportJobsForRecovery, useOfapiExportPages, useOfapiExportInventory, useOfapiExportRows, useOfapiExports, useOfapiVisitors } from "@/api/ofapiExports";
import { Badge, Button, Checkbox, Disclosure, EmptyState, Field, LinkButton, Notice, Select, TextInput, type Tone } from "@agency_hub_core/ui";
import { DisclosureCard } from "@/components/ui/DisclosureCard";
import { PageHeader } from "@/components/ui/PageHeader";
import { credits } from "@/lib/ofapiCredits";
import { OFAPI_FROZEN_NOTE } from "@agency_hub_core/ui/statusWords";
import { useOfapi } from "../shared.js";
import { OfapiOffBadge, OfapiOffBar } from "./OfapiOffBar.js";
import { formatBusinessDateShort, formatDateTime } from "@agency_hub_core/look/format";
import { isUncertainActionFailure } from "./ofapi-actions/form-values.ts";
const labels: Record<OfapiTypedExportProfile, string> = { profile_visitors: "Посетители профиля", fans: "Фаны", tracking_links: "Трекинг-ссылки", trial_links: "Пробные ссылки", smart_links: "Смарт-ссылки" };
const fanTypeLabels: Record<string, string> = { all: "Все", active: "Активные", expired: "Бывшие", latest: "Новые" };
// This is the date behind OFAPI_FROZEN_NOTE. The last full UTC day precedes shutdown.
const ARCHIVE_END = Date.UTC(2026, 10, 1);
const daysAgo = (days: number, until = Date.now()) => new Date(until - days * 86400000).toISOString().slice(0, 10);
const metric = (value: number | string | null) => value === null ? "—" : typeof value === "number" ? value.toLocaleString("ru-RU") : /^-?\d+(\.\d+)?$/.test(value) ? Number(value).toLocaleString("ru-RU") : value;
/** "2026-09-01…" → "01.09.2026": the export window is a run of UTC days. */
const day = (iso: string) => { const [year, month, date] = iso.slice(0, 10).split("-"); return `${date}.${month}.${year}`; };
/** A job's state in words; the raw vendor or local value stays in the badge's title. */
const statusLabels: Record<string, string> = {
  indeterminate: "Результат неизвестен · нужна проверка", queued: "В очереди", imported: "Импортирована",
  ready: "В очереди", leased: "Выполняется", awaiting_parse: "Обрабатывается", retry_wait: "Ждёт OnlyFans API",
  blocked: "Ждёт действия", complete: "Готово", cancelled: "Отменена", rejected: "Отклонена",
  pending: "Готовится у OnlyFans API", in_progress: "Готовится у OnlyFans API", completed: "Готова у OnlyFans API",
  failed: "Ошибка у OnlyFans API", expired: "Истекла", calculating_credits: "Расчёт цены",
  calculating_credits_completed: "Цена рассчитана", calculating_credits_failed: "Цену рассчитать не удалось",
};
const statusTones: Record<string, Tone> = {
  indeterminate: "warning", blocked: "warning", imported: "success", complete: "success", completed: "success",
  calculating_credits_completed: "accent", failed: "danger", calculating_credits_failed: "danger", rejected: "danger",
  pending: "info", in_progress: "info", calculating_credits: "info", retry_wait: "info", queued: "info", ready: "info", leased: "info",
};
const reasonLabels: Record<string, string> = {
  owner_approval_required: "Цена получена — запустите выгрузку", export_quote_requires_start: "Цена получена — запустите выгрузку",
  artifact_capture_required: "Выгрузка готова — скачайте и импортируйте её", export_failed: "Выгрузка не удалась у OnlyFans API",
  background_paused: "Фоновый сбор на паузе", job_unavailable: "Задача недоступна", collection_off: "Сбор выключен",
  on_demand_only: "Сбор только по запросу", indeterminate: "Проверьте список, прежде чем повторять",
  vendor_cancelled: "Отменена у OnlyFans API", vendor_cancel_pending: "Отмена ещё не подтверждена OnlyFans API",
  vendor_retry_requested: "Запрошен повтор", artifact_contract_rejected: "Файл выгрузки не прошёл проверку",
  rate_limited: "OnlyFans API ограничил частоту запросов", vendor_5xx: "OnlyFans API временно недоступен",
  export_cancel_status_reconcile: "Сверяем статус отмены",
};
const availabilityLabels: Record<string, string> = { complete: "Полные", partial: "Частичные", missing: "Нет данных", unavailable: "Недоступны", ineligible: "Не применимо" };
function exportWindowError(from: string, to: string, today = daysAgo(0)): string | null {
  const valid = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
  if (!valid(from) || !valid(to)) return "Выберите обе даты.";
  if (from < "2016-11-01" || from > to || to >= today) return "Выберите прошедший период (по UTC) не раньше 01.11.2016, который заканчивается до сегодняшнего дня.";
  if ((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000 >= 366) return "Одна выгрузка — не больше 366 дней.";
  return null;
}
type ExportQuoteBody = Parameters<typeof ofapiExportActions.create>[0];
type UnconfirmedExportQuote = { body: ExportQuoteBody; pageLabel: string };
interface ExportJobsReadback { pageId: number; dataUpdatedAt: number }

function exportQuoteReviewSnapshot(
  readback: ExportJobsReadback | null,
  current: ExportJobsReadback & { hasData: boolean; isError: boolean; isFetching: boolean },
  selectedPageId: number,
): string | null {
  if (
    !readback || current.pageId !== readback.pageId || selectedPageId !== readback.pageId
    || !current.hasData || current.isError || current.isFetching
    || current.dataUpdatedAt < readback.dataUpdatedAt
  ) return null;
  return `${current.pageId}:${current.dataUpdatedAt}`;
}

function UnconfirmedExportQuoteNotice({ quote, onReadJobs, onStartNew, reviewSnapshot, busy }: {
  quote: UnconfirmedExportQuote;
  onReadJobs: () => void;
  onStartNew: () => void;
  reviewSnapshot: string | null;
  busy: boolean;
}) {
  const [acknowledgedSnapshot, setAcknowledgedSnapshot] = useState<string | null>(null);
  useEffect(() => { setAcknowledgedSnapshot(null); }, [quote, reviewSnapshot]);
  const reviewed = reviewSnapshot !== null && acknowledgedSnapshot === reviewSnapshot;
  return (
    <Notice tone="warning" role="alert" title="Неизвестно, создан ли запрос цены">
      <div className="grid justify-items-start gap-3">
        <p>{quote.pageLabel} · {labels[quote.body.profile]} · {day(quote.body.startDate)} — {day(quote.body.endDate)} · лимит {credits(quote.body.maxCredits ?? 10)}.</p>
        <p>Сервер мог уже создать этот запрос цены, а повтор создаст отдельную задачу. Прочитайте выгрузки этой страницы и проверьте список, прежде чем готовить новый запрос.</p>
        <Button size="sm" disabled={busy} onClick={() => {
          setAcknowledgedSnapshot(null);
          onReadJobs();
        }}>
          Прочитать выгрузки этой страницы
        </Button>
        {reviewSnapshot === null && <p>
          Сначала успешно прочитайте выгрузки исходной страницы, затем проверьте список ниже.
          Прежний список или незавершённое обновление не подтверждают проверку.
        </p>}
        <Checkbox
          className="text-14"
          label="Я проверил(а) выгрузки и понимаю, что прежний запрос цены может существовать. Хочу подготовить отдельный новый запрос."
          checked={reviewed}
          disabled={busy || reviewSnapshot === null}
          onChange={(on) => setAcknowledgedSnapshot(on ? reviewSnapshot : null)}
        />
        <Button size="sm" disabled={busy || !reviewed} onClick={onStartNew}>Подготовить новый запрос цены</Button>
        <p>Кнопка вернёт к форме оценки. Запрос цены не запускает выгрузку.</p>
      </div>
    </Notice>
  );
}

export function OfapiExportsPage() {
  const queryClient = useQueryClient();
  const auth = useAuthMe(); const owner = auth.data?.user.role === "owner";
  const ofapi = useOfapi();
  // A team lead has no buttons here and does not know the switch.
  const writeOff = owner ? ofapi.block : null;
  const pages = useOfapiExportPages(); const [selectedPage, setSelectedPage] = useState(0);
  const pageId = selectedPage || pages.data?.pages[0]?.id || 0;
  const [profile, setProfile] = useState<OfapiTypedExportProfile>("profile_visitors");
  const [dates, setDates] = useState<{ from: string; to: string } | null>(null);
  const [today] = useState(Date.now);
  const until = ofapi.status === "off" ? Math.min(today, ARCHIVE_END) : today;
  const { from, to } = dates ?? { from: daysAgo(7, until), to: daysAgo(1, until) };
  const [maxCredits, setMaxCredits] = useState(10); const [startCredits, setStartCredits] = useState(2);
  const [fanType, setFanType] = useState<"all" | "active" | "expired" | "latest">("all");
  const [source, setSource] = useState<"export" | "rest">("export");
  const [preview, setPreview] = useState<{ receipt: Awaited<ReturnType<typeof ofapiExportActions.create>>; body: Parameters<typeof ofapiExportActions.create>[0]; pageLabel: string } | null>(null);
  const [approvedPreview, setApprovedPreview] = useState<{ jobId: string; rowVersion: number; credits: number; pageId: number; pageLabel: string; profile: OfapiTypedExportProfile } | null>(null);
  const [controlPreview, setControlPreview] = useState<{ sourceJobId: string; action: "cancel" | "retry"; expectedRowVersion: number; expectedPolicyRevision: number; approvedMaxCredits: number; pageId: number; pageLabel: string; profile: OfapiTypedExportProfile } | null>(null);
  const inventory = useOfapiExportInventory(owner);
  const [busy, setBusy] = useState(false); const [notice, setNotice] = useState(""); const [error, setError] = useState("");
  const [selectedJob, setSelectedJob] = useState("");
  const [unconfirmedQuote, setUnconfirmedQuote] = useState<UnconfirmedExportQuote | null>(null);
  const [quoteReadback, setQuoteReadback] = useState<ExportJobsReadback | null>(null);
  // A disabled observer keeps recovery pinned to the original page without adding
  // another polling timer. Its explicit refetch shares the ordinary jobs cache.
  const recoveryPageId = unconfirmedQuote?.body.pageId ?? 0;
  const recoveryJobs = useQuery({ ...ofapiExportJobsQueryOptions(recoveryPageId), enabled: false });
  const reviewSnapshot = exportQuoteReviewSnapshot(quoteReadback, {
    pageId: recoveryPageId,
    dataUpdatedAt: recoveryJobs.dataUpdatedAt,
    hasData: recoveryJobs.data !== undefined,
    isError: recoveryJobs.isError,
    isFetching: recoveryJobs.isFetching,
  }, pageId);
  const windowError = exportWindowError(from, to);
  const validMaxCredits = Number.isInteger(maxCredits) && maxCredits >= 2 && maxCredits <= 50;
  const validStartCredits = Number.isInteger(startCredits) && startCredits >= 1 && startCredits <= 50;
  const jobs = useOfapiExports(pageId); const visitors = useOfapiVisitors({ pageId: windowError ? 0 : pageId, from, to, source }); const rows = useOfapiExportRows(selectedJob);
  const clearPreview = () => { setPreview(null); setApprovedPreview(null); setControlPreview(null); };
  const inFlight = useRef(false);
  async function readQuoteJobs() {
    if (inFlight.current || !unconfirmedQuote) return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    setQuoteReadback(null);
    setSelectedPage(unconfirmedQuote.body.pageId);
    setSelectedJob("");
    clearPreview();
    try {
      const readback = await readOfapiExportJobsForRecovery(queryClient, unconfirmedQuote.body.pageId);
      setQuoteReadback(readback);
    } catch {
      setError("Выгрузки исходной страницы прочитать не удалось. Результат запроса цены по-прежнему неизвестен — прочитайте их ещё раз, прежде чем готовить новый запрос.");
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }
  async function run(action: () => Promise<void>, refreshedNotice?: string, onActionError?: (error: unknown) => void) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true); setError(""); setNotice("");
    let actionCompleted = false;
    try {
      await action();
      actionCompleted = true;
      const results = await Promise.all([jobs.refetch(), pages.refetch(), ...(!windowError ? [visitors.refetch()] : []), ...(owner ? [inventory.refetch()] : [])]);
      if (results.some(result => result.isError)) setError("Не удалось обновить сохранённые данные. Результат действия сохранён; нажмите «Обновить», чтобы проверить.");
      else if (refreshedNotice) setNotice(refreshedNotice);
    } catch (err) { if (!actionCompleted) onActionError?.(err); setError("Не получилось. Hub вернул ошибку."); } finally { inFlight.current = false; setBusy(false); }
  }
  const pageInfo = pages.data?.pages.find(page => page.id === pageId);
  const pageLabel = pageInfo?.label ?? String(pageId);
  const unbound = pageInfo !== undefined && pageInfo.accountId === null;
  async function create(dryRun: boolean) {
    if (unconfirmedQuote) return;
    const quote = !dryRun && preview ? { body: preview.body, pageLabel: preview.pageLabel } : null;
    await run(async () => {
      if (dryRun && (windowError || !validMaxCredits || !pages.data || pages.isError)) throw new Error(windowError ?? "Проверьте лимит кредитов и обновите данные страниц.");
      const body = dryRun ? { pageId, profile, startDate: `${from}T00:00:00.000Z`, endDate: `${to}T23:59:59.000Z`, maxRows: 1000, maxCredits, maxBytes: 4 * 1024 * 1024, fanType, expectedPolicyRevision: pages.data!.revision, dryRun } : preview?.body;
      if (!body) throw new Error("Сначала покажите оценку выгрузки.");
      const result = await ofapiExportActions.create({ ...body, dryRun });
      if (dryRun) setPreview({ receipt: result, body, pageLabel }); else { setPreview(null); setNotice("Запрос цены отправлен. Выгрузка начнётся только после отдельного запуска ниже."); }
    }, undefined, error => {
      if (quote && isUncertainActionFailure(error)) {
        setUnconfirmedQuote(quote);
        setQuoteReadback(null);
        setPreview(null);
      }
    });
  }
  const loadError = error || ((pages.error ?? jobs.error ?? visitors.error) ? "Hub не ответил: данные выгрузок не загрузились." : "");
  return <div className={`space-y-6 sys-screen${ofapi.status === "off" ? " sys-off-tone" : ""}`}>
    <PageHeader fresh={visitors.dataUpdatedAt || jobs.dataUpdatedAt ? { at: Math.max(visitors.dataUpdatedAt, jobs.dataUpdatedAt), frozen: ofapi.status === "off", refreshing: busy, onRefresh: () => void run(async () => {}, "Данные обновлены.") } : undefined} />
    {owner && <OfapiOffBar ofapi={ofapi} />}
    <div className="flex flex-wrap items-end gap-x-4 gap-y-3">
      <Field label="Страница" className="w-full sm:w-64">
        {(control) => (
          <Select
            {...control}
            disabled={busy || !pages.data}
            value={pageId}
            onChange={e => { setSelectedPage(Number(e.target.value)); setSelectedJob(""); clearPreview(); }}
          >
            {pages.data?.pages.map(page => <option key={page.id} value={page.id}>{page.label}</option>)}
          </Select>
        )}
      </Field>
      <Field label="С" className="w-[calc(50%-8px)] sm:w-40">
        {(control) => <TextInput {...control} disabled={busy} type="date" value={from} onChange={e => { setDates({ from: e.target.value, to }); clearPreview(); }} />}
      </Field>
      <Field label="По" className="w-[calc(50%-8px)] sm:w-40">
        {(control) => <TextInput {...control} disabled={busy} type="date" max={daysAgo(1)} value={to} onChange={e => { setDates({ from, to: e.target.value }); clearPreview(); }} />}
      </Field>
      <span className="cell-second pb-2">дни по UTC</span>
      {dates && <Button size="sm" disabled={busy} onClick={() => { setDates(null); clearPreview(); }}>
        {ofapi.status === "off" ? "Неделя до отключения" : "Последние 7 дней"}
      </Button>}
    </div>
    {loadError && <Notice tone="danger" role="alert">{loadError}</Notice>}
    {pages.isError && !pages.data && <Button disabled={pages.isFetching} onClick={() => void pages.refetch()}>Повторить загрузку страниц</Button>}
    {((jobs.isError && jobs.data) || (visitors.isError && visitors.data)) && <Notice tone="warning">Показаны прежние данные. Нажмите на время обновления, чтобы проверить текущее состояние.</Notice>}
    {notice && <Notice role="status">{notice}</Notice>}
    {pages.isPending && <p role="status" className="text-ink-2">Загружаем страницы…</p>}
    {pages.data && !pages.isError && pages.data.pages.length === 0 && (
      <div className="ui-card">
        <EmptyState
          title="Нет страниц OnlyFans"
          action={owner ? <LinkButton size="sm" to="/system/onlyfans-api#collection">Правила сбора</LinkButton> : undefined}
        >
          {owner ? "Добавьте или привяжите страницу в правилах сбора." : "Страницы OnlyFans пока не добавлены."}
        </EmptyState>
      </div>
    )}
    {windowError && <Notice tone="danger" role="alert">{windowError}</Notice>}
    {unbound && <Notice tone="warning">Страница не привязана к OnlyFans API: новые выгрузки для неё недоступны.</Notice>}
    {unconfirmedQuote && <UnconfirmedExportQuoteNotice
      quote={unconfirmedQuote}
      busy={busy}
      onReadJobs={() => void readQuoteJobs()}
      reviewSnapshot={reviewSnapshot}
      onStartNew={() => {
        if (inFlight.current || reviewSnapshot === null) return;
        setSelectedPage(unconfirmedQuote.body.pageId);
        setProfile(unconfirmedQuote.body.profile);
        setDates({ from: unconfirmedQuote.body.startDate.slice(0, 10), to: unconfirmedQuote.body.endDate.slice(0, 10) });
        setMaxCredits(unconfirmedQuote.body.maxCredits ?? 10);
        setFanType(unconfirmedQuote.body.fanType ?? "all");
        clearPreview();
        setUnconfirmedQuote(null);
        setQuoteReadback(null);
        setError("");
      }}
    />}
    <section className="ui-card" aria-labelledby="export-visitors-title">
      <div className="ui-card__head">
        <div className="min-w-0"><h2 id="export-visitors-title" className="ui-card__title">Посетители профиля по дням{ofapi.status === "off" ? ` · ${OFAPI_FROZEN_NOTE}` : ""}</h2><p className="ui-card__desc">Категории могут пересекаться. Прочерк означает, что данных нет.</p></div>
        <label className="flex items-center gap-2 text-14 text-ink-2"><span>Источник</span><Select className="w-auto" disabled={busy} value={source} onChange={e => setSource(e.target.value as typeof source)}>
          <option value="export">Выгрузка CSV</option><option value="rest">Дневной график</option>
        </Select></label>
      </div>
      {!windowError && pageId > 0 && visitors.isPending && <p role="status" className="px-6 py-4 text-ink-2">Загружаем посетителей…</p>}
      <div className="ui-table-wrap"><table className="ui-table hub-records"><thead><tr><th>День</th><th className="ui-table__num">Всего</th><th className="ui-table__num">Гости</th><th className="ui-table__num">Пользователи</th><th className="ui-table__num">Подписчики</th><th className="ui-table__num">Длительность</th><th>Полнота</th></tr></thead><tbody>
        {visitors.data?.days.map(row => <tr key={row.date}><td>{formatBusinessDateShort(row.date)}</td><td data-field="Всего" className="ui-table__num">{metric(row.totalVisitors)}</td><td data-field="Гости" className="ui-table__num">{metric(row.guestVisitors)}</td><td data-field="Пользователи" className="ui-table__num">{metric(row.userVisitors)}</td><td data-field="Подписчики" className="ui-table__num">{metric(row.subscriberVisitors)}</td><td data-field="Длительность" className="ui-table__num">{metric(source === "export" ? row.avgViewDuration : row.chartDuration)}</td><td data-field="Полнота" className={row.availability === "complete" ? "" : "ui-table__muted"} title={`${row.availability} · ${row.source}${row.observationId ? ` · наблюдение ${row.observationId} · ${row.observedAt}` : ""}`}>{availabilityLabels[row.availability] ?? row.availability}</td></tr>)}
      </tbody></table></div>
      {visitors.data?.note && (
        <div className="border-t border-line-soft px-6 py-3">
          <Disclosure summary="Подробнее">
            <p>{visitors.data.note}</p>
            <p>Единицы длительности задаёт OnlyFans API.</p>
          </Disclosure>
        </div>
      )}
    </section>
    <section className="ui-card" aria-labelledby="export-jobs-title">
      <div className="ui-card__head">
        <h2 id="export-jobs-title" className="ui-card__title">Выгрузки</h2>
        {owner && ofapi.status !== "off" && Boolean(jobs.data?.jobs.length) && (
          <label className="flex flex-wrap items-center gap-2 text-14 text-ink-2">
            <span>Запуск или повтор: не больше</span>
            <TextInput
              className="w-20"
              disabled={writeOff !== null || busy}
              type="number"
              min={1}
              max={50}
              value={startCredits}
              onChange={e => { setStartCredits(Number(e.target.value)); setApprovedPreview(null); setControlPreview(null); }}
            />
            <span>кредитов</span>
          </label>
        )}
      </div>
      {!validStartCredits && <Notice tone="danger" role="alert" className="mx-6 mt-4">Лимит на запуск — целое число от 1 до 50.</Notice>}
      {pageId > 0 && jobs.isPending && <p role="status" className="px-6 py-4 text-14 text-ink-3">Загружаем выгрузки…</p>}
      {jobs.data && !jobs.isError && !jobs.data.jobs.length && <EmptyState title="Выгрузок для этой страницы пока нет" />}
      {jobs.data && jobs.data.jobs.length > 0 && <ul className="divide-y divide-line-soft">
        {jobs.data.jobs.map(job => {
          const status = job.reason === "indeterminate" ? "indeterminate" : job.controlAction && job.state === "ready" ? "queued" : job.imported ? "imported" : job.vendorStatus ?? job.state;
          const rawStatus = [job.state, job.vendorStatus, job.imported ? "imported" : null].filter(Boolean).join(" · ");
          const canResume = owner && job.state === "blocked" && ["background_paused", "job_unavailable", "collection_off", "on_demand_only"].includes(job.reason ?? "");
          const canPreviewStart = owner && job.state === "blocked" && ["owner_approval_required", "export_quote_requires_start"].includes(job.reason ?? "");
          const canImport = owner && job.reason === "artifact_capture_required" && !job.imported;
          const canControl = owner && job.controlAction !== "cancel" && ((job.state === "retry_wait" && ["pending", "in_progress"].includes(job.vendorStatus ?? "")) || (job.state === "blocked" && job.reason === "export_failed"));
          const isRetry = job.reason === "export_failed";
          const startShown = owner && approvedPreview?.jobId === job.jobId ? approvedPreview : null;
          const controlShown = owner && controlPreview?.sourceJobId === job.jobId ? controlPreview : null;
          return <li key={job.jobId} className="space-y-3 px-6 py-4 text-14">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="font-medium text-ink">{job.controlAction ? `${job.controlAction === "cancel" ? "Отмена" : "Повтор"} · ` : ""}{labels[job.profile]}</span>
                <Badge tone={statusTones[status]} title={rawStatus}>{statusLabels[status] ?? status}</Badge>
              </div>
              <span className="text-13 text-ink-3">{formatDateTime(job.createdAt)}</span>
            </div>
            <p className="text-ink-2">Строк: {job.deliveredRows === null && job.totalRows === null ? "неизвестно" : `${metric(job.deliveredRows)} из ${metric(job.totalRows)}`} · Цена у OnlyFans API: {job.creditCost === null ? "—" : credits(job.creditCost)} · Учтено: {credits(job.spentCredits)}</p>
            {job.reason && job.reason !== "indeterminate" && <p className="text-13 text-ink-3" title={job.reason}>{reasonLabels[job.reason] ?? job.reason.replaceAll("_", " ")}</p>}
            {job.reason === "indeterminate" && <p className="text-13 text-warn-text">{reasonLabels.indeterminate}</p>}
            {(canResume || canPreviewStart || canImport || canControl) && <div className="flex flex-wrap gap-2">
              {canResume && <Button
                variant="primary"
                size="sm"
                disabled={writeOff !== null || busy || !pages.data || pages.data.backgroundPaused}
                onClick={() => void run(async () => { await ofapiExportActions.resume(job.jobId, { expectedRowVersion: job.rowVersion, expectedPolicyRevision: pages.data!.revision, reason: "Owner resumed original bounded export" }); setNotice("Выгрузка продолжена с прежним лимитом. Уже запущенная выгрузка проверяется без повторного запуска."); })}
              >
                Продолжить выгрузку
              </Button>}
              {canPreviewStart && <Button
                variant={startShown ? "secondary" : "primary"}
                size="sm"
                disabled={writeOff !== null || busy || !validStartCredits}
                onClick={() => void run(async () => { await ofapiExportActions.approve(job.jobId, { expectedRowVersion: job.rowVersion, approvedMaxCredits: startCredits, reason: "Owner reviewed bounded export", dryRun: true }); setApprovedPreview({ jobId: job.jobId, rowVersion: job.rowVersion, credits: startCredits, pageId, pageLabel, profile: job.profile }); })}
              >
                Проверить запуск
              </Button>}
              {canImport && <Button
                variant="primary"
                size="sm"
                disabled={writeOff !== null || busy}
                onClick={() => void run(async () => { await ofapiExportActions.artifact(job.jobId, { expectedRowVersion: job.rowVersion, reason: "Owner captured completed export" }); setNotice("Файл выгрузки проверен и импортирован. Сохранённые отчёты уже включают его строки."); })}
              >
                Скачать и импортировать
              </Button>}
              {canImport && <label className={`ui-btn ui-btn--sm ${busy || writeOff !== null ? "pointer-events-none opacity-45" : "cursor-pointer"}`}>Импортировать CSV вручную<input type="file" accept=".csv,text/csv" className="sr-only" disabled={writeOff !== null || busy} onChange={event => {
                const file = event.target.files?.[0]; event.target.value = ""; if (!file) return;
                void run(async () => {
                  if (file.size > 4 * 1024 * 1024) throw new Error("CSV больше 4 МБ — это предел этого экрана.");
                  const bytes = new Uint8Array(await file.arrayBuffer());
                  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
                  const expectedSha256 = Array.from(digest, value => value.toString(16).padStart(2, "0")).join("");
                  let binary = ""; for (let offset = 0; offset < bytes.length; offset += 8192) binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
                  await ofapiExportActions.artifact(job.jobId, { expectedRowVersion: job.rowVersion, csvBase64: btoa(binary), expectedSha256, reason: "Owner imported reviewed CSV" });
                  setNotice("Контрольная сумма CSV совпала, строки импортированы.");
                });
              }} /></label>}
              {canControl && <Button
                variant={isRetry && !controlShown ? "primary" : "secondary"}
                size="sm"
                disabled={writeOff !== null || busy || !pages.data || pages.isError || (isRetry && !validStartCredits)}
                onClick={() => void run(async () => {
                  const action = isRetry ? "retry" as const : "cancel" as const;
                  const snapshot = { action, expectedRowVersion: job.rowVersion, expectedPolicyRevision: pages.data!.revision, approvedMaxCredits: isRetry ? startCredits : 1 };
                  await ofapiExportActions.control(job.jobId, { ...snapshot, reason: "Owner reviewed provider export action", dryRun: true });
                  setControlPreview({ ...snapshot, sourceJobId: job.jobId, pageId, pageLabel, profile: job.profile });
                })}
              >
                {isRetry ? "Проверить платный повтор" : "Проверить отмену"}
              </Button>}
            </div>}
            {startShown && (
              <div className="space-y-2 rounded-md border border-line bg-hover-soft p-3 text-ink-2" title={`Задача ${startShown.jobId}`}>
                <p>{startShown.pageLabel} · {labels[startShown.profile]}. Запуск спишет не больше {credits(startShown.credits)}.</p>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={writeOff !== null || busy}
                  onClick={() => void run(async () => { await ofapiExportActions.approve(job.jobId, { expectedRowVersion: startShown.rowVersion, approvedMaxCredits: startShown.credits, reason: "Owner approved bounded export", dryRun: false }); setApprovedPreview(null); setNotice("Запуск выгрузки подтверждён в пределах лимита задачи."); })}
                >
                  Запустить · до {credits(startShown.credits)}
                </Button>
              </div>
            )}
            {controlShown && (
              <div className="space-y-2 rounded-md border border-line bg-hover-soft p-3 text-ink-2" title={`Задача ${controlShown.sourceJobId}`}>
                <p>{controlShown.pageLabel} · {labels[controlShown.profile]}. {controlShown.action === "retry" ? `Создаст новую выгрузку и сразу запустит её, не больше ${credits(controlShown.approvedMaxCredits)}. Прежние списания остаются учтёнными.` : "Отменит выгрузку, которая сейчас идёт у OnlyFans API. Прежние списания остаются учтёнными."}</p>
                <Button
                  variant={controlShown.action === "retry" ? "primary" : "danger"}
                  size="sm"
                  disabled={writeOff !== null || busy}
                  onClick={() => void run(async () => {
                    const { sourceJobId, pageId: _pageId, pageLabel: _pageLabel, profile: _profile, ...snapshot } = controlShown;
                    await ofapiExportActions.control(sourceJobId, { ...snapshot, reason: "Owner approved provider export action", dryRun: false });
                    setControlPreview(null); setNotice("Действие отправлено в OnlyFans API один раз. Его результат появится здесь.");
                  })}
                >
                  {controlShown.action === "retry" ? "Запустить новую платную выгрузку" : "Отменить выгрузку"}
                </Button>
              </div>
            )}
            <Disclosure summary="Подробнее">
              <div className="sys-stack-8 justify-items-start break-all text-13 text-ink-2">
                <p>Задача {job.jobId}{job.vendorExportId ? ` · выгрузка у OnlyFans API ${job.vendorExportId}` : ""}</p>
                <p>Состояние: {rawStatus}{job.reason ? ` · причина: ${job.reason}` : ""}</p>
                {job.sha256 && <p>SHA256 {job.sha256}{job.artifactBytes === null ? "" : ` · ${job.artifactBytes} байт`}</p>}
                {job.imported && <Button size="sm" disabled={busy} onClick={() => setSelectedJob(job.jobId)}>Показать сохранённые строки</Button>}
              </div>
            </Disclosure>
          </li>;
        })}
      </ul>}
    </section>
    {selectedJob && <section className="ui-card" aria-labelledby="export-rows-title">
      <div className="ui-card__head"><div className="min-w-0"><h2 id="export-rows-title" className="ui-card__title">Сохранённые строки</h2><p className="ui-card__desc">Первые 100 строк. Денежные значения — в единицах и смысле OnlyFans API.</p></div><Button size="sm" onClick={() => setSelectedJob("")}>Скрыть строки</Button></div>
      <div className="ui-card__body overflow-auto text-13 text-ink-2">{rows.isPending ? <p role="status">Загружаем строки…</p> : rows.error ? <p role="alert" className="sys-error">Строки не загрузились.</p> : <pre>{JSON.stringify(rows.data?.rows ?? [], null, 2)}</pre>}</div>
    </section>}
    {owner && <DisclosureCard
      title="Выгрузки у OnlyFans API"
      description={`Список выгрузок в OnlyFans API · ${inventory.data?.observedAt ? formatDateTime(inventory.data.observedAt) : inventory.isPending ? "загружаем…" : inventory.isError ? "недоступен" : "ещё не получен"}`}
    >
      <div className="ui-card__body space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-14 text-ink-2">Этот список не запускает и не импортирует выгрузки.</p>
          <Button
            size="sm"
            disabled={writeOff !== null || busy}
            onClick={() => void run(async () => { await ofapiExportActions.refreshInventory({ page: 1, perPage: 25, type: profile }); setNotice("Получена одна бесплатная страница списка выгрузок."); })}
          >
            Обновить список · {labels[profile]}
          </Button>
        </div>
        {inventory.error && <Notice tone="danger" role="alert">Список выгрузок не загрузился.</Notice>}
        <div className="ui-table-wrap"><table className="ui-table hub-records"><thead><tr><th>Выгрузка</th><th>Тип</th><th>Статус</th><th className="ui-table__num">Строк</th><th className="ui-table__num">Цена, кредитов</th></tr></thead><tbody>
          {inventory.data && !inventory.data.rows.length && <tr><td colSpan={5} className="ui-table__muted">Список пуст.</td></tr>}
          {inventory.data?.rows.map(row => <tr key={row.id}><td className="ui-table__muted">{row.id}</td><td data-field="Тип">{labels[row.type as OfapiTypedExportProfile] ?? row.type}</td><td data-field="Статус" title={row.status}>{statusLabels[row.status] ?? row.status}</td><td data-field="Строк" className="ui-table__num">{metric(row.deliveredRows)} из {metric(row.totalRows)}</td><td data-field="Цена, кредитов" className="ui-table__num">{metric(row.creditCost)}</td></tr>)}
        </tbody></table></div>
        {inventory.data && inventory.data.currentPage < inventory.data.lastPage && <Button
          size="sm"
          disabled={writeOff !== null || busy}
          onClick={() => void run(async () => { await ofapiExportActions.refreshInventory({ page: inventory.data!.currentPage + 1, perPage: 25, type: profile }); })}
        >
          Загрузить следующую страницу списка
        </Button>}
      </div>
    </DisclosureCard>}
    {owner && !unbound && <DisclosureCard
      title={<>Новая выгрузка<OfapiOffBadge ofapi={ofapi} /></>}
      description="Сначала Hub покажет оценку, затем OnlyFans API рассчитает цену. Выгрузка начнётся только после отдельного запуска."
    >
      <fieldset disabled={writeOff !== null} className="ui-card__body space-y-4">
        <div className="flex flex-wrap items-end gap-3">
          <Field label="Что выгрузить" className="w-full sm:w-56">
            {(control) => (
              <Select
                {...control}
                disabled={busy}
                value={profile}
                onChange={e => { setProfile(e.target.value as OfapiTypedExportProfile); clearPreview(); }}
              >
                {OFAPI_TYPED_EXPORT_PROFILES.map(value => <option value={value} key={value}>{labels[value]}</option>)}
              </Select>
            )}
          </Field>
          {profile === "fans" && <Field label="Аудитория" className="w-full sm:w-44">
            {(control) => (
              <Select {...control} disabled={busy} value={fanType} onChange={e => { setFanType(e.target.value as typeof fanType); clearPreview(); }}>
                {(["all", "active", "expired", "latest"] as const).map(value => <option key={value} value={value}>{fanTypeLabels[value]}</option>)}
              </Select>
            )}
          </Field>}
          <Field label="Лимит на задачу, кредитов" className="w-full sm:w-48">
            {(control) => (
              <TextInput
                {...control}
                disabled={busy}
                type="number"
                min={2}
                max={50}
                value={maxCredits}
                onChange={e => { setMaxCredits(Number(e.target.value)); clearPreview(); }}
              />
            )}
          </Field>
          <Button
            disabled={busy || Boolean(unconfirmedQuote) || !pageId || Boolean(windowError) || !validMaxCredits || !pages.data || pages.isError}
            onClick={() => void create(true)}
          >
            Показать оценку
          </Button>
        </div>
        <p className="ui-field__hint">Период — прошедшие дни по UTC, не больше 366. Одна задача — не больше 1 000 строк, 100 запросов и 4 МБ. Фаны выгружаются такими, какие они на момент выгрузки.</p>
        {!validMaxCredits && <Notice tone="danger" role="alert">Лимит на задачу — целое число от 2 до 50.</Notice>}
        {preview && <div className="space-y-3 rounded-md border border-line bg-hover-soft p-4 text-14">
          <dl className="grid gap-x-6 gap-y-2 sm:grid-cols-2 lg:grid-cols-3">
            <div><dt className="text-13 text-ink-3">Страница</dt><dd>{preview.pageLabel}</dd></div>
            <div><dt className="text-13 text-ink-3">Что выгрузить</dt><dd>{labels[preview.body.profile]}{preview.body.profile === "fans" ? ` · ${fanTypeLabels[preview.body.fanType ?? "all"] ?? preview.body.fanType}` : ""}</dd></div>
            <div><dt className="text-13 text-ink-3">Период</dt><dd>{day(preview.body.startDate)} — {day(preview.body.endDate)}</dd></div>
            <div><dt className="text-13 text-ink-3">Строк</dt><dd>не больше {preview.receipt.maxRows.toLocaleString("ru-RU")}</dd></div>
            <div><dt className="text-13 text-ink-3">Оценка выгрузки</dt><dd>{preview.receipt.estimatedCredits === null ? "неизвестна — дождитесь цены от OnlyFans API" : credits(preview.receipt.estimatedCredits)}</dd></div>
            <div><dt className="text-13 text-ink-3">Лимит задачи</dt><dd>{credits(preview.receipt.maximumCredits)}</dd></div>
          </dl>
          <Button variant="primary" disabled={busy} onClick={() => void create(false)}>Запросить цену</Button>
        </div>}
      </fieldset>
    </DisclosureCard>}
  </div>;
}
