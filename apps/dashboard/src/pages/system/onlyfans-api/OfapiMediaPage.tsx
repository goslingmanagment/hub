import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Check } from "lucide-react";
import { useAuthMe } from "@/api/auth";
import { useOfapiExportPages } from "@/api/ofapiExports";
import { ofapiMediaActions, useOfapiMedia } from "@/api/ofapiMedia";
import { Badge, Button, Card, Disclosure, EmptyState, Field, LinkButton, Menu, Notice, SearchInput, Segmented, Select, TextInput, type Tone } from "@agency_hub_core/ui";
import { DisclosureCard } from "@/components/ui/DisclosureCard";
import { PageHeader } from "@/components/ui/PageHeader";
import { credits } from "@/lib/ofapiCredits";
import { useOfapi } from "../shared.js";
import { OfapiOffBadge, OfapiOffBar } from "./OfapiOffBar.js";
import { OfapiVaultListsCard } from "./OfapiVaultListsCard.js";
import { formatBytes, formatDateTime } from "@agency_hub_core/look/format";
import { ruPlural } from "@agency_hub_core/look/plural";

const ready = (value: boolean | null) =>
  value === true ? "Готово" : value === false ? "Обрабатывается" : "Неизвестно";
const readyTone = (value: boolean | null) =>
  value === true ? "success" : value === false ? "warning" : undefined;
const uploadCredits = (bytes: number) => Math.max(1, Math.ceil((bytes * 3) / 1_000_000));
/** Decimal units, as the upload price is counted: 3 credits per 1 000 000 bytes. */
function formatSize(bytes: number): string {
  return formatBytes(bytes, { base: 1000, digits: bytes < 1_000_000 ? 0 : 1 });
}
const destinationLabels = { vault: "Медиатека", cdn: "Вложение для одного сообщения" } as const;
const uploadStatusLabels: Record<string, string> = {
  indeterminate: "Результат неизвестен — нужна проверка",
  ready: "В очереди", leased: "Выполняется", awaiting_parse: "Обрабатывается", retry_wait: "Ждёт повтора",
  blocked: "Остановлена", complete: "Готово", completed: "Готово", cancelled: "Отменена",
  pending: "Ждёт OnlyFans", processing: "Обрабатывается", in_progress: "Обрабатывается", failed: "Ошибка",
};
const uploadStatusTones: Record<string, Tone> = {
  complete: "success", completed: "success", failed: "danger", blocked: "warning", retry_wait: "warning", indeterminate: "warning",
};
const reasonLabels: Record<string, string> = {
  background_paused: "Фоновый сбор на паузе", job_unavailable: "Задача недоступна", collection_off: "Сбор выключен",
  on_demand_only: "Сбор только по запросу", upload_status_retry: "OnlyFans не ответил, проверка повторится",
  upload_status_contract_rejected: "Ответ OnlyFans не прошёл проверку", indeterminate: "Результат неизвестен — нужна проверка",
};
const inventoryLabels: Record<string, string> = { never: "Ещё не собиралась", partial: "Собрана частично", complete: "Собрана полностью" };
const providerTypeLabels: Record<string, string> = { photo: "фото", video: "видео", audio: "аудио", gif: "GIF" };
const releaseFormStatusLabels: Record<string, string> = { approved: "одобрено", pending: "на проверке", rejected: "отклонено", expired: "истекло" };

/** What a row says about its consents; the names open under it. */
function consentShort(forms: ReadonlyArray<{ status?: string | null | undefined }>): string {
  if (forms.length > 1) return `${forms.length} ${ruPlural(forms.length, "согласие", "согласия", "согласий")}`;
  const status = forms[0]?.status;
  const word = status ? releaseFormStatusLabels[status] ?? status : "есть";
  return `${word.charAt(0).toUpperCase()}${word.slice(1)}`;
}

/** One numbered step of the upload: the number, its title, its controls. */
function Step({ number, title, state, children }: { number: number; title: string; state: "done" | "current" | "todo"; children: ReactNode }) {
  const mark = state === "done" ? "bg-accent-soft text-accent" : state === "current" ? "bg-accent text-on-accent" : "bg-hover text-ink-3";
  return <li className="flex gap-4">
    <span aria-hidden="true" className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-14 font-semibold ${mark}`}>{state === "done" ? <Check size={15} /> : number}</span>
    <div className="min-w-0 flex-1 space-y-3">
      <h3 className={`text-14 font-semibold leading-7 ${state === "todo" ? "text-ink-2" : "text-ink"}`}><span className="sr-only">Шаг {number}. </span>{title}</h3>
      {children}
    </div>
  </li>;
}

export function OfapiMediaPage() {
  const auth = useAuthMe(),
    owner = auth.data?.user.role === "owner",
    pages = useOfapiExportPages();
  const ofapi = useOfapi();
  // A team lead has no buttons here and does not know the switch.
  const writeOff = owner ? ofapi.block : null;
  const [selectedPage, setSelectedPage] = useState(0),
    [offset, setOffset] = useState(0);
  const pageId = selectedPage || pages.data?.pages[0]?.id || 0;
  const saved = useOfapiMedia(pageId, offset);
  const [view, setView] = useState<"catalog" | "albums" | "uploads">("catalog");
  const [fileSearch, setFileSearch] = useState("");
  const needle = fileSearch.trim().toLowerCase();
  const catalog = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (catalog.current) catalog.current.scrollTop = 0;
  }, [pageId, offset, needle]);
  const matches = !needle ? saved.data?.media : saved.data?.media.filter((item) =>
    [item.filename, item.mediaRef, item.providerType, item.providerType && providerTypeLabels[item.providerType]]
      .join(" ").toLowerCase().includes(needle));
  const [file, setFile] = useState<File | null>(null),
    [sourceId, setSourceId] = useState("");
  const [destination, setDestination] = useState<"vault" | "cdn">("vault"),
    [maxCredits, setMaxCredits] = useState(3),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [notice, setNotice] = useState("");
  const [preview, setPreview] = useState<{
    body: Parameters<typeof ofapiMediaActions.upload>[0];
    pageLabel: string;
    sourceFilename: string;
    receipt: Awaited<ReturnType<typeof ofapiMediaActions.upload>>;
  } | null>(null);
  const [collectionPreview, setCollectionPreview] = useState<{
    selection: string[];
    revision: number;
    pageId: number;
    pageLabel: string;
  } | null>(null);
  const [handoff, setHandoff] = useState<Awaited<
    ReturnType<typeof ofapiMediaActions.handoff>
  > | null>(null);
  const inFlight = useRef(false);
  async function run(action: () => Promise<void>, refreshedNotice?: string) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await action();
      const results = await Promise.all([saved.refetch(), pages.refetch()]);
      if (results.some((result) => result.isError)) {
        setError("Не удалось обновить сохранённые данные. Результат действия сохранён; нажмите на время обновления, чтобы проверить.");
      } else if (refreshedNotice) setNotice(refreshedNotice);
    } catch {
      setError("Не получилось. Hub вернул ошибку.");
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }
  function reset() {
    setPreview(null);
    setCollectionPreview(null);
    setHandoff(null);
  }
  async function saveSource() {
    if (!file) return;
    await run(async () => {
      if (file.size > 100000000)
        throw new Error("Выберите файл не больше 100 МБ.");
      const bytes = await file.arrayBuffer(),
        hash = await crypto.subtle.digest("SHA-256", bytes),
        expectedSha256 = Array.from(new Uint8Array(hash), (byte) =>
          byte.toString(16).padStart(2, "0"),
        ).join("");
      const fileBase64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).split(",")[1]!);
        reader.onerror = () => reject(new Error("Файл не удалось прочитать"));
        reader.readAsDataURL(file);
      });
      const source = await ofapiMediaActions.source({
        pageId,
        filename: file.name,
        expectedSha256,
        fileBase64,
      });
      setSourceId(source.id);
      setMaxCredits(uploadCredits(source.bytes));
      setNotice("Файл сохранён и проверен. Загрузка в OnlyFans ждёт вашего подтверждения.");
      setPreview(null);
    });
  }
  async function previewUpload() {
    await run(async () => {
      const body = {
        pageId,
        sourceId,
        destination,
        maxCredits,
        requestId: crypto.randomUUID(),
        expectedPolicyRevision: pages.data!.revision,
        dryRun: true,
      };
      const pageLabel =
        pages.data!.pages.find((page) => page.id === body.pageId)?.label ??
        `Страница ${body.pageId}`;
      const sourceFilename =
        saved.data?.sources.find((source) => source.id === body.sourceId)
          ?.filename ?? body.sourceId;
      setPreview({
        body,
        pageLabel,
        sourceFilename,
        receipt: await ofapiMediaActions.upload(body),
      });
    });
  }
  async function copyMaterial(
    input: Parameters<typeof ofapiMediaActions.handoff>[0],
  ) {
    await run(async () => {
      const result = await ofapiMediaActions.handoff(input);
      setHandoff(result);
      try {
        if (!navigator.clipboard) throw new Error("Clipboard unavailable");
        await navigator.clipboard.writeText(result.materialId);
        setNotice("ID скопирован. Выберите этот файл в ChatGoose перед отправкой.");
      } catch {
        setNotice("ID проверен, но скопировать его не удалось — скопируйте ID ниже вручную.");
      }
    });
  }
  const source = saved.data?.sources.find((value) => value.id === sourceId);
  const pageInfo = pages.data?.pages.find((page) => page.id === pageId);
  const pageLabel = pageInfo?.label ?? `Страница ${pageId}`;
  // A page without an OnlyFans API account has no media to read: its read
  // fails with "Mapped page not found", which is this state, not an error.
  const unbound = pageInfo !== undefined && pageInfo.accountId === null;
  const creditsValid = Number.isInteger(maxCredits) && maxCredits >= 1 && maxCredits <= 300;
  const readError = unbound ? null : saved.error;
  const collectionConfirm = collectionPreview && (
    <div className="sys-summary-box">
      <p>
        {collectionPreview.pageLabel} · прочитать{" "}
        {collectionPreview.selection.length === 1
          ? "сведения об этом файле"
          : "медиатеку, папки, согласия на публикацию и отмеченных пользователей"}
        . Не больше 10 запросов, 10 кредитов и 4 МБ. Прерванный обход остаётся частичным; сами файлы не скачиваются.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button variant="primary" size="sm" disabled={busy || writeOff !== null} onClick={() => void run(async () => {
          await ofapiMediaActions.collect({
            pageId: collectionPreview.pageId,
            category: "vault_catalog",
            expectedRevision: collectionPreview.revision,
            maxCredits: 10,
            maxCalls: 10,
            maxBytes: 4 * 1024 * 1024,
            from: null,
            to: null,
            selection: collectionPreview.selection,
          });
          setCollectionPreview(null);
          setNotice("Сбор сведений поставлен в очередь. Для большой медиатеки может понадобиться отдельный сбор в «Правилах сбора».");
        })}>
          Подтвердить сбор · до 10 кредитов
        </Button>
        <Button size="sm" disabled={busy} onClick={() => setCollectionPreview(null)}>Отмена</Button>
      </div>
    </div>
  );
  return (
    <div className={`space-y-6 sys-screen${ofapi.status === "off" ? " sys-off-tone" : ""}`}>
      <PageHeader fresh={saved.dataUpdatedAt ? { at: saved.dataUpdatedAt, frozen: ofapi.status === "off", refreshing: busy, onRefresh: () => void run(async () => {}, "Данные обновлены.") } : undefined} />
      {owner && <OfapiOffBar ofapi={ofapi} />}
      <label className="flex w-fit items-center gap-3">
        <span className="text-ink-2">Страница</span>
        <Select className="sys-select" disabled={busy || !pages.data} value={pageId} onChange={(event) => {
          setSelectedPage(Number(event.target.value));
          setSourceId("");
          setFile(null);
          setOffset(0);
          reset();
        }}>
          {pages.data?.pages.map((page) => (
            <option key={page.id} value={page.id}>
              {page.label}
            </option>
          ))}
        </Select>
      </label>
      {(error || readError || pages.error) && (
        <Notice
          tone="danger"
          role="alert"
          action={pages.isError && !pages.data ? <Button size="sm" disabled={pages.isFetching} onClick={() => void pages.refetch()}>Повторить загрузку страниц</Button> : undefined}
        >
          {error || "Hub не ответил: данные медиатеки не загрузились."}
        </Notice>
      )}
      {saved.isError && saved.data && !unbound && <Notice tone="warning">Показаны прежние данные: текущее состояние проверить не удалось.</Notice>}
      {notice && <Notice role="status">{notice}</Notice>}
      {(pages.isPending || (pageId > 0 && saved.isPending && !unbound)) && <p role="status" className="text-ink-2">Загружаем медиа…</p>}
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
      {unbound && (
        <div className="ui-card">
          <EmptyState
            title="Страница не привязана к OnlyFans API"
            action={owner ? <LinkButton size="sm" to="/system/onlyfans-api#collection">Правила сбора</LinkButton> : undefined}
          >
            Загрузка файлов и медиатека доступны только для страницы с привязанным аккаунтом OnlyFans API.
          </EmptyState>
        </div>
      )}
      {!unbound && pageId > 0 && (
        <div className="hub-filters">
          <Segmented label="Медиа" value={view} onChange={setView} options={[
            { value: "catalog", label: "Файлы", count: saved.data?.totalMedia },
            { value: "albums", label: "Альбомы" },
            { value: "uploads", label: "Загрузки", count: saved.data?.uploads.length },
          ]} />
          {view === "catalog" && <SearchInput placeholder="Имя или ID на этой странице" value={fileSearch} onChange={setFileSearch} />}
        </div>
      )}
      {!unbound && pageId > 0 && <div hidden={view !== "albums"}>
        <OfapiVaultListsCard key={pageId} pageId={pageId} owner={owner} writeOff={writeOff} />
      </div>}
      {!unbound && (
        <section className="ui-card hub-api-catalog" hidden={view !== "catalog"} aria-labelledby="media-catalog-title">
          <div className="ui-card__head">
            <div className="min-w-0">
              <h2 id="media-catalog-title" className="ui-card__title">Медиатека</h2>
              <p className="ui-card__desc">
                {saved.data
                  ? `${inventoryLabels[saved.data.inventory.state] ?? "Полнота неизвестна"}${saved.data.inventory.completedAt ? ` · ${formatDateTime(saved.data.inventory.completedAt)}` : ""}`
                  : saved.isError ? "Недоступна" : pageId ? "Загружаем…" : "Выберите страницу"}
              </p>
            </div>
            {owner && ofapi.status !== "off" && (
              <Button size="sm" disabled={writeOff !== null || busy || !pageId || !pages.data} onClick={() => setCollectionPreview({
                selection: ["vault_inventory", "vault_lists", "release_forms", "taggable_users"],
                revision: pages.data!.revision,
                pageId,
                pageLabel,
              })}>
                Обновить каталог
              </Button>
            )}
          </div>
          {collectionPreview && collectionPreview.selection.length > 1 && <div className="px-6 pt-4">{collectionConfirm}</div>}
          <div className="ui-table-wrap" ref={catalog}>
            <table className="ui-table hub-records">
              <thead>
                <tr>
                  <th>Файл</th>
                  <th>Готовность</th>
                  <th>Размер</th>
                  <th>Согласия</th>
                  <th><span className="sr-only">Действие</span></th>
                </tr>
              </thead>
              <tbody>
                {saved.data && !saved.isError && saved.data.media.length === 0 && <tr><td colSpan={5} className="ui-table__muted">{offset > 0 ? "На этой позиции файлов нет. Вернитесь на предыдущую страницу." : "В сохранённом каталоге нет файлов. Это не значит, что медиатека в OnlyFans пуста."}</td></tr>}
                {matches?.length === 0 && !!saved.data?.media.length && (
                  <tr><td colSpan={5} className="ui-table__muted">На этой странице совпадений нет.</td></tr>
                )}
                {matches?.map((media) => (
                  <tr key={`${media.materialKind}:${media.mediaRef}`}>
                    <td title={`ID ${media.mediaRef}`}>
                      <span className="block text-ink">
                        {media.filename ?? (media.materialKind === "cdn" ? "Вложение для сообщения" : `Файл ${media.mediaRef}`)}
                      </span>
                      <span className="block text-13 text-ink-3">
                        {media.materialKind === "cdn" ? "Для одного сообщения" : "Медиатека"}
                        {media.providerType ? ` · ${providerTypeLabels[media.providerType] ?? media.providerType}` : ""}
                      </span>
                    </td>
                    <td data-cell="wide">
                      {media.hasError
                        ? <Badge tone="danger">Ошибка у OnlyFans</Badge>
                        : <Badge tone={readyTone(media.isReady)}>{ready(media.isReady)}</Badge>}
                    </td>
                    <td data-field="Размер" className="ui-table__muted md:whitespace-nowrap">
                      {media.width !== null && media.height !== null ? `${media.width}×${media.height} · ` : ""}
                      {media.bytes === null ? "размер неизвестен" : formatSize(media.bytes)}
                    </td>
                    <td data-field="Согласия" className="ui-table__muted">
                      {media.releaseForms.length
                        ? (
                          <Disclosure summary={consentShort(media.releaseForms)} className="whitespace-nowrap">
                            <p className="max-w-60 whitespace-normal text-13">
                              {media.releaseForms
                                .map(
                                  (form) =>
                                    `${form.name ?? form.id}${form.status ? ` (${releaseFormStatusLabels[form.status] ?? form.status})` : ""}`,
                                )
                                .join(", ")}
                            </p>
                          </Disclosure>
                        )
                        : "Нет"}
                    </td>
                    <td data-cell="action" className="md:text-right">
                      {owner && media.materialKind === "vault" && (
                        <Menu label={`Действия файла ${media.filename ?? media.mediaRef}`} items={[{
                          label: "Скопировать ID",
                          disabled:
                            writeOff !== null || busy ||
                            media.isReady !== true ||
                            media.hasError === true ||
                            media.canView === false,
                          note: writeOff ?? undefined,
                          onSelect: () =>
                            void copyMaterial({
                              pageId,
                              mediaRef: media.mediaRef,
                              expectedObservationId: media.observationId,
                              reason: "Owner reviewed vault material handoff",
                            }),
                        }]} />
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="ui-card__foot">
            <span>
              {saved.data ? saved.data.totalMedia === 0 ? "0 файлов" : offset >= saved.data.totalMedia ? `На этой позиции файлов нет · всего ${saved.data.totalMedia}` : `${offset + 1}–${Math.min(offset + 50, saved.data.totalMedia)} из ${saved.data.totalMedia}` : "Количество неизвестно"}
            </span>
            <div className="flex gap-2">
              <Button size="sm" disabled={busy || offset === 0} onClick={() => setOffset(Math.max(0, offset - 50))}>Назад</Button>
              <Button size="sm" disabled={busy || offset + 50 >= (saved.data?.totalMedia ?? 0)} onClick={() => setOffset(offset + 50)}>Далее</Button>
            </div>
          </div>
          {saved.data?.inventory.note && (
            <div className="border-t border-line-soft px-6 py-3">
              <Disclosure summary="Подробнее"><p className="text-13">{saved.data.inventory.note}</p></Disclosure>
            </div>
          )}
        </section>
      )}
      {!unbound && (
        <section className="ui-card" hidden={view !== "uploads"} aria-labelledby="media-uploads-title">
          <div className="ui-card__head">
            <h2 id="media-uploads-title" className="ui-card__title">Загрузки</h2>
          </div>
          {saved.data && !saved.isError && !saved.data.uploads.length && (
            <EmptyState title="Загрузок для этой страницы пока нет" />
          )}
          {saved.data && saved.data.uploads.length > 0 && <ul className="divide-y divide-line-soft">
            {saved.data.uploads.map((job) => {
              const status = job.reason === "indeterminate" ? "indeterminate" : job.uploadStatus ?? job.state;
              const filename = saved.data?.sources.find((row) => row.id === job.sourceId)?.filename;
              const canResume = owner && job.state === "blocked" && ["background_paused", "job_unavailable", "collection_off", "on_demand_only"].includes(job.reason ?? "");
              const readiness = collectionPreview?.selection.length === 1 && collectionPreview.selection[0] === `vault_item:${job.mediaRef}`;
              return (
                <li key={job.id} className="space-y-2 px-6 py-4 text-14">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-ink">{filename ?? destinationLabels[job.destination]}</span>
                        <Badge tone={uploadStatusTones[status]} title={status}>{uploadStatusLabels[status] ?? status}</Badge>
                      </div>
                      <p className="text-13 text-ink-3">{filename ? `${destinationLabels[job.destination]} · ` : ""}{formatDateTime(job.createdAt)}</p>
                    </div>
                    {(canResume || (owner && job.state === "complete")) && (
                      <div className="flex flex-wrap gap-2">
                        {canResume && (
                          <Button size="sm" disabled={writeOff !== null || busy || !pages.data || pages.data.backgroundPaused} onClick={() => void run(async () => {
                            await ofapiMediaActions.resume(job.id, {
                              expectedRowVersion: job.rowVersion,
                              expectedPolicyRevision: pages.data!.revision,
                              reason: "Resume reviewed upload with original allowance",
                            });
                            setNotice("Загрузка продолжена с тем же файлом и лимитом.");
                          })}>
                            Продолжить загрузку
                          </Button>
                        )}
                        {owner && job.state === "complete" && (
                          <>
                            <Button size="sm" disabled={writeOff !== null || busy} onClick={() => void copyMaterial({
                              pageId,
                              jobId: job.id,
                              expectedRowVersion: job.rowVersion,
                              reason: "Owner reviewed upload handoff",
                            })}>
                              Скопировать ID
                            </Button>
                            {job.destination === "vault" && job.mediaRef && (
                              <Button size="sm" disabled={writeOff !== null || busy || !pages.data} onClick={() => setCollectionPreview({
                                selection: [`vault_item:${job.mediaRef}`],
                                revision: pages.data!.revision,
                                pageId,
                                pageLabel,
                              })}>
                                Проверить готовность
                              </Button>
                            )}
                          </>
                        )}
                      </div>
                    )}
                  </div>
                  <p className="text-ink-2">
                    Обработка: {ready(job.isReady)} · Списано OnlyFans API:{" "}
                    {job.actualCredits === null ? "ещё неизвестно" : credits(job.actualCredits)}
                    {" "}· Учтено: {credits(job.spentCredits)}
                  </p>
                  {job.reason && job.reason !== "upload_processing" && job.reason !== "indeterminate" && (
                    <p className="text-13 text-ink-3" title={job.reason}>
                      {reasonLabels[job.reason] ?? job.reason.replaceAll("_", " ")}
                    </p>
                  )}
                  {readiness && collectionConfirm}
                </li>
              );
            })}
          </ul>}
        </section>
      )}
      {handoff && (
        <Card aria-label="ID для ChatGoose">
          <div className="space-y-3">
            <p className="text-14 text-ink-2" title={handoff.note}>
              {handoff.materialKind === "vault"
                ? "Файл медиатеки: этот ID можно использовать повторно — файл заново не загружается."
                : "Вложение для одного сообщения: используйте ID один раз. Готовность превью может остаться неизвестной; если отправка закончится неизвестным результатом, ID останется заблокированным."}
            </p>
            <Field label="ID для ChatGoose">
              {(control) => <TextInput {...control} className="font-mono" disabled={busy} readOnly value={handoff.materialId} />}
            </Field>
            <Button size="sm" onClick={() => setHandoff(null)}>Скрыть ID</Button>
          </div>
        </Card>
      )}
      {owner && !unbound && (
        <DisclosureCard
          title={<>Загрузить файл в OnlyFans<OfapiOffBadge ofapi={ofapi} /></>}
          description="Фото, видео или аудио до 100 МБ. Загрузка стоит 3 кредита за каждый МБ, минимум 1 кредит."
        >
          <fieldset disabled={writeOff !== null} className="min-w-0">
            <ol className="ui-card__body space-y-6">
              <Step number={1} title="Файл" state={source ? "done" : "current"}>
                <div className="flex flex-wrap items-end gap-3">
                  <Field label="Новый файл" className="w-full sm:w-auto sm:max-w-[384px] sm:flex-1">
                    {(control) => (
                      <TextInput
                        {...control}
                        className="py-1.5"
                        disabled={busy}
                        type="file"
                        accept="image/jpeg,image/png,image/gif,image/webp,video/mp4,video/webm,audio/mpeg,audio/wav,audio/mp4"
                        onChange={(event) => {
                          setFile(event.target.files?.[0] ?? null);
                          reset();
                        }}
                      />
                    )}
                  </Field>
                  <Button disabled={busy || !file || !pageId} onClick={() => void saveSource()}>Сохранить файл</Button>
                </div>
                {file && <p className="ui-field__hint">{file.name} · {formatSize(file.size)}</p>}
                <Field
                  label="Или сохранённый ранее"
                  hint="Сервер проверяет тип, размер и целостность файла. Сохранённый файл можно загрузить снова без повторной передачи."
                  className="max-w-[576px]"
                >
                  {(control) => (
                    <Select {...control} disabled={busy} value={sourceId} onChange={(event) => {
                      setSourceId(event.target.value);
                      const row = saved.data?.sources.find((source) => source.id === event.target.value);
                      if (row) setMaxCredits(uploadCredits(row.bytes));
                      reset();
                    }}>
                      <option value="">Выберите файл</option>
                      {saved.data?.sources.map((source) => (
                        <option key={source.id} value={source.id}>
                          {source.filename} · {formatSize(source.bytes)}
                        </option>
                      ))}
                    </Select>
                  )}
                </Field>
              </Step>
              <Step number={2} title="Куда загрузить" state={preview ? "done" : source ? "current" : "todo"}>
                <div className="grid gap-3 sm:grid-cols-2 lg:max-w-[672px]">
                  <Field label="Назначение" hint="Файл медиатеки можно отправлять много раз, вложение — один раз.">
                    {(control) => (
                      <Select {...control} disabled={busy} value={destination} onChange={(event) => {
                        setDestination(event.target.value as "vault" | "cdn");
                        reset();
                      }}>
                        <option value="vault">Медиатека</option>
                        <option value="cdn">Вложение для одного сообщения</option>
                      </Select>
                    )}
                  </Field>
                  <Field label="Не больше, кредитов" hint="Подставлено по размеру файла.">
                    {(control) => (
                      <TextInput {...control} disabled={busy} type="number" min={1} max={300} value={maxCredits} onChange={(event) => {
                        setMaxCredits(Number(event.target.value));
                        reset();
                      }} />
                    )}
                  </Field>
                </div>
                {!creditsValid && <Notice tone="danger" role="alert">Лимит — целое число от 1 до 300 кредитов.</Notice>}
                <Button disabled={busy || !source || !pages.data || pages.isError || !creditsValid} onClick={() => void previewUpload()}>
                  Показать цену
                </Button>
              </Step>
              <Step number={3} title="Подтверждение с ценой" state={preview ? "current" : "todo"}>
                {preview ? (
                  <div className="space-y-3">
                    <dl className="grid gap-x-6 gap-y-2 text-14 sm:grid-cols-2 lg:max-w-[672px]">
                      <div><dt className="text-13 text-ink-3">Страница</dt><dd className="text-ink">{preview.pageLabel}</dd></div>
                      <div><dt className="text-13 text-ink-3">Файл</dt><dd className="break-all text-ink">{preview.sourceFilename} · {formatSize(preview.receipt.bytes)}</dd></div>
                      <div><dt className="text-13 text-ink-3">Куда</dt><dd className="text-ink">{destinationLabels[preview.receipt.destination]}</dd></div>
                      <div><dt className="text-13 text-ink-3">Цена</dt><dd className="text-ink">около {credits(preview.receipt.estimatedCredits)} · не больше {credits(preview.receipt.maxCredits)}</dd></div>
                    </dl>
                    <p className="ui-field__hint">Статус загрузки проверяется не больше 99 раз.</p>
                    <Button variant="primary" disabled={busy} onClick={() => void run(async () => {
                      await ofapiMediaActions.upload({ ...preview.body, dryRun: false });
                      setPreview(null);
                      setNotice("Загрузка поставлена в очередь. Её ход — в списке загрузок ниже.");
                    })}>
                      Загрузить · до {credits(preview.receipt.maxCredits)}
                    </Button>
                  </div>
                ) : (
                  <p className="text-14 text-ink-3">Цена появится здесь после шага 2. Без подтверждения ничего не загружается.</p>
                )}
              </Step>
            </ol>
            {(source || preview) && (
              <div className="border-t border-line-soft px-6 py-3">
                <Disclosure summary="Подробнее">
                  <div className="sys-stack-8 break-all text-13 text-ink-2">
                    {source && <p>Файл: {source.mimeType} · {source.bytes} байт · SHA256 {source.sha256}</p>}
                    {source && <p>ID сохранённого файла: {source.id}</p>}
                    {preview && <p>Подтверждаемая загрузка: страница {preview.body.pageId} · файл {preview.body.sourceId} · SHA256 {preview.receipt.sha256}</p>}
                  </div>
                </Disclosure>
              </div>
            )}
          </fieldset>
        </DisclosureCard>
      )}
    </div>
  );
}
