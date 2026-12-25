import { useEffect, useRef, useState } from "react";
import type { OfapiAction, OfapiActionIntent } from "@agency_hub_core/contracts";
import { useAdminOfapiCollection } from "@/api/adminOfapiCollection";
import { accountActions, useOfapiActions } from "@/api/ofapiActions";
import { DisclosureCard } from "@/components/ui/DisclosureCard";
import { PageHeader } from "@/components/ui/PageHeader";
import { credits } from "@/lib/ofapiCredits";
import { formatDateTime } from "@agency_hub_core/look/format";
import { Badge, Button, Card, Checkbox, Disclosure, EmptyState, Field, LinkButton, Notice, Segmented, Select, Textarea, TextInput, type Tone } from "@agency_hub_core/ui";
import { freshOf, useOfapi } from "../shared.js";
import { OfapiOffBadge, OfapiOffBar } from "./OfapiOffBar.js";
import { ofapiAccountForms } from "./ofapi-actions/account-forms.ts";
import { ofapiPublishingForms } from "./ofapi-actions/publishing-forms.ts";
import { ofapiCollectionForms } from "./ofapi-actions/collection-forms.ts";
import type { OfapiActionField } from "./ofapi-actions/form-types.ts";
import { actionDraftMatches, buildOfapiAction, createActionAdmissionRegistry, initialActionValues, isUncertainActionFailure, reviewActionFieldValue, type FormValues } from "./ofapi-actions/form-values.ts";

const forms = [...ofapiCollectionForms, ...ofapiPublishingForms, ...ofapiAccountForms];
const sections = [...new Set(forms.map(form => form.section))];
/** The sections as the owner thinks of them; a section added later and not
 *  listed here still shows, under «Другое». */
const sectionGroupNames: Array<{ label: string; sections: string[] }> = [
  { label: "Контент", sections: ["Посты", "Комментарии", "Stories", "Highlights", "Очередь", "Медиатека"] },
  { label: "Фаны", sections: ["Списки фанов", "Рассылки", "Автоматические сценарии", "Модерация", "Заметки OnlyFans"] },
  { label: "Аккаунт", sections: ["Профиль и настройки", "Приветственное сообщение", "Социальные кнопки"] },
  { label: "Деньги", sections: ["Банкинг и выплаты"] },
];
const sectionGroups = [
  ...sectionGroupNames.map(group => ({ label: group.label, sections: group.sections.filter(section => sections.includes(section)) })),
  { label: "Другое", sections: sections.filter(section => !sectionGroupNames.some(group => group.sections.includes(section))) },
].filter(group => group.sections.length > 0);
const states: Record<OfapiActionIntent["state"], { word: string; tone?: Tone }> = {
  prepared: { word: "Готово к выполнению", tone: "accent" },
  dispatching: { word: "Запрос отправляется", tone: "info" },
  confirmed: { word: "Запрос подтверждён", tone: "success" },
  partial: { word: "Выполнено частично", tone: "warning" },
  rejected: { word: "Отклонено OnlyFans API", tone: "danger" },
  indeterminate: { word: "Результат неизвестен", tone: "warning" },
  cancelled: { word: "Отменено до отправки" },
};

function StateBadge({ state }: { state: OfapiActionIntent["state"] }) {
  return <Badge tone={states[state].tone}>{states[state].word}</Badge>;
}

const isEmptyList = (value: unknown) => Array.isArray(value) && value.length === 0;

function ActionFields({ fields, values, update, disabled }: { fields: OfapiActionField[]; values: FormValues; update: (value: FormValues) => void; disabled: boolean }) {
  return fields.map((field) => {
    const value = values[field.name];
    const put = (next: unknown) => update({ ...values, [field.name]: next });
    const isList = ["strings", "numbers", "money-list", "rows"].includes(field.type);
    return (
      <div key={field.name} className="grid min-w-0 gap-2">
        <Field label={`${field.label}${field.required ? " *" : ""}`} hint={field.help}>
          {(control) => <ActionInput field={field} value={value} put={put} disabled={disabled} control={control} />}
        </Field>
        {field.allowEmptyText && (
          <Checkbox className="text-14 text-ink-2" label="Очистить текст" checked={value === null} disabled={disabled} onChange={(on) => put(on ? null : undefined)} />
        )}
        {field.type === "datetime" && <p className="ui-field__hint">Часовой пояс: {Intl.DateTimeFormat().resolvedOptions().timeZone}. В OnlyFans передаётся время UTC.</p>}
        {field.type === "money-list" && <p className="ui-field__hint">Например: 5.00 и 10.00 с новой строки. Между суммами можно поставить запятую с пробелом.</p>}
        {isList && (
          <Checkbox className="text-14 text-ink-2" label="Передать пустой список" checked={isEmptyList(value)} disabled={disabled} onChange={(on) => put(on ? [] : undefined)} />
        )}
      </div>
    );
  });
}

function ActionInput({ field, value, put, disabled, control }: { field: OfapiActionField; value: unknown; put: (value: unknown) => void; disabled: boolean; control: { id: string } }) {
  if (field.type === "boolean") {
    if (field.required || field.defaultValue !== undefined) return <Checkbox id={control.id} checked={value === true} disabled={disabled} onChange={put} />;
    return (
      <Select {...control} value={value === undefined ? "" : String(value)} disabled={disabled} onChange={(event) => put(event.target.value === "" ? undefined : event.target.value === "true")}>
        <option value="">Не изменять / по умолчанию</option>
        <option value="true">Да</option>
        <option value="false">Нет</option>
      </Select>
    );
  }
  if (field.type === "select") {
    return (
      <Select {...control} value={String(value ?? "")} disabled={disabled} required={field.required} onChange={(event) => put(event.target.value)}>
        <option value="">{field.required ? "Выберите значение" : "Не изменять / по умолчанию"}</option>
        {field.options?.map((option) => <option key={String(option.value)} value={String(option.value)}>{option.label}</option>)}
      </Select>
    );
  }
  if (field.type === "strings" && field.options) {
    const selected: unknown[] = Array.isArray(value) ? value : [];
    return (
      <div {...control} role="group" aria-label={field.label} className="grid gap-2">
        {field.options.map((option) => (
          <Checkbox
            key={String(option.value)}
            className="text-14"
            label={option.label}
            checked={selected.includes(option.value)}
            disabled={disabled}
            onChange={(on) => put(on ? [...selected, option.value] : selected.filter((item) => item !== option.value))}
          />
        ))}
      </div>
    );
  }
  if (field.type === "rows") {
    const rows = Array.isArray(value) ? value as FormValues[] : [];
    return (
      <div {...control} role="group" aria-label={field.label} className="min-w-0 space-y-3">
        {rows.map((row, index) => (
          <div key={index} className="min-w-0 space-y-4 rounded-md border border-line p-3">
            <ActionFields fields={field.fields ?? []} values={row} disabled={disabled} update={(next) => put(rows.map((existing, i) => i === index ? next : existing))} />
            <Button size="sm" disabled={disabled} onClick={() => put(rows.filter((_, i) => i !== index))}>Убрать строку {index + 1}</Button>
          </div>
        ))}
        <Button size="sm" disabled={disabled} onClick={() => put([...rows, initialActionValues(field.fields ?? [])])}>Добавить строку</Button>
      </div>
    );
  }
  if (["textarea", "strings", "numbers", "money-list"].includes(field.type)) {
    const clearsText = field.allowEmptyText === true && value === null;
    return (
      <Textarea
        {...control}
        rows={field.type === "textarea" ? 4 : 3}
        value={Array.isArray(value) ? value.join("\n") : String(value ?? "")}
        disabled={disabled || clearsText}
        required={field.required && !isEmptyList(value) && !clearsText}
        onChange={(event) => put(event.target.value)}
      />
    );
  }
  return (
    <TextInput
      {...control}
      type={field.type === "datetime" ? "datetime-local" : field.type === "number" || field.type === "money" ? "number" : "text"}
      step={field.type === "money" ? "0.01" : field.type === "datetime" ? "1" : "any"}
      value={String(value ?? "")}
      disabled={disabled}
      required={field.required}
      onChange={(event) => put(event.target.value)}
    />
  );
}

function Value({ value, depth = 0 }: { value: unknown; depth?: number }) {
  const [limit, setLimit] = useState(100);
  if (value === null || value === undefined) return <span className="text-ink-3">—</span>;
  if (typeof value !== "object") return <span className="whitespace-pre-wrap break-all">{typeof value === "boolean" ? value ? "Да" : "Нет" : String(value)}</span>;
  if (depth > 5) return <span>Вложенные данные сохранены в ответе</span>;
  const entries = Array.isArray(value) ? value.map((item, index) => [String(index + 1), item] as const) : Object.entries(value);
  if (!entries.length) return <span>Пустой список</span>;
  return (
    <dl className="min-w-0 space-y-2 border-l border-line pl-3">
      {entries.slice(0, limit).map(([key, item]) => (
        <div key={key}>
          <dt className="break-all text-13 text-ink-3">{key}</dt>
          <dd><Value value={item} depth={depth + 1} /></dd>
        </div>
      ))}
      {entries.length > limit && (
        <div>
          <dt className="text-13 text-ink-3">Показано {limit} из {entries.length}</dt>
          <dd><Button size="sm" onClick={() => setLimit(current => current + 100)}>Показать ещё</Button></dd>
        </div>
      )}
    </dl>
  );
}

function CommandReview({ command, fields }: { command: FormValues; fields: OfapiActionField[] }) {
  return (
    <dl className="space-y-3 text-14">
      {fields.filter((field) => field.name in command).map((field) => (
        <div key={field.name}>
          <dt className="text-13 text-ink-3">{field.label}</dt>
          <dd className="text-ink"><Value value={reviewActionFieldValue(field, command[field.name])} /></dd>
        </div>
      ))}
    </dl>
  );
}

interface PendingAction { id: string; pageId: number; label: string; operation: "prepare" | "dispatch" | "cancel" | "repair"; command: OfapiAction }

export function OfapiActions() {
  const ofapi = useOfapi();
  const writeOff = ofapi.block;
  const collection = useAdminOfapiCollection();
  const pages = collection.data?.pages.filter(page => page.accountId) ?? [];
  const [selectedPage, setSelectedPage] = useState<number | null>(null);
  const pageId = selectedPage ?? pages[0]?.id ?? null;
  const history = useOfapiActions(pageId);
  const [filter, setFilter] = useState<"all" | "unresolved">("all");
  const recent = history.data?.intents ?? [];
  const unresolved = recent.filter((item) => item.state === "indeterminate" || item.state === "partial");
  const visible = filter === "unresolved" ? unresolved : recent;
  const [section, setSection] = useState(sections[0]!);
  const [action, setAction] = useState(forms[0]!.action);
  const form = forms.find(item => item.action === action)!;
  const [values, setValues] = useState<FormValues>(() => initialActionValues(form.fields));
  const [selectedIntent, setIntent] = useState<OfapiActionIntent | null>(null);
  const intent = selectedIntent?.pageId === pageId ? selectedIntent : null;
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [error, setError] = useState("");
  const [pending, setPending] = useState<PendingAction | null>(null);
  const [allowNewAfterUnknown, setAllowNewAfterUnknown] = useState(false);
  const admission = useRef(createActionAdmissionRegistry(() => crypto.randomUUID()));
  useEffect(() => {
    setIntent(current => {
      if (!current || !["prepared", "dispatching"].includes(current.state)) return current;
      const latest = history.data?.intents.find(item => item.id === current.id);
      return latest && latest.state !== "prepared" ? latest : current;
    });
  }, [history.data]);
  function reset(nextAction: string) {
    setAction(nextAction); setValues(initialActionValues(forms.find(item => item.action === nextAction)!.fields)); setError(""); setAllowNewAfterUnknown(false);
    // Draft editing neither cancels an accepted intent nor replaces its identity.
  }
  async function run(task: () => Promise<OfapiActionIntent>, recovery?: PendingAction) {
    if (inFlight.current) return;
    inFlight.current = true; setBusy(true); setError("");
    try {
      const result = await task();
      if (result.pageId !== pageId) reset(action);
      setIntent(result); setSelectedPage(result.pageId); setAllowNewAfterUnknown(false);
      setPending(current => current?.id === result.id ? null : current);
      // A list refresh failure must not erase a received operation result.
      void history.refetch().catch(() => undefined);
    } catch (reason) {
      if (recovery && isUncertainActionFailure(reason)) setPending(recovery);
      setError("Не удалось получить результат. Hub вернул ошибку.");
    } finally { inFlight.current = false; setBusy(false); }
  }
  async function prepare() {
    if (!pageId || pending) return;
    let command: OfapiAction;
    try { command = buildOfapiAction(form, pageId, values); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "Проверьте поля"); return; }
    const id = admission.current.forCommand(command);
    await run(() => accountActions.prepare(id, command), { id, pageId, label: form.label, command, operation: "prepare" });
  }
  function mutateIntent(operation: "dispatch" | "cancel" | "repair") {
    if (!intent || pending) return;
    const target = intent;
    void run(() => accountActions[operation](target.id), { id: target.id, pageId: target.pageId, label: forms.find(item => item.action === target.action)?.label ?? target.action, command: target.command, operation });
  }
  const primaryNames = new Set(["text", "mediaFiles", "previews", "priceCents", "scheduledDate", "saveForLater", "userIds", "userLists"]);
  const advancedFields = form.fields.length > 8 ? form.fields.filter(field => !field.required && !primaryNames.has(field.name)) : [];
  const mainFields = form.fields.filter(field => !advancedFields.includes(field));
  const reviewedForm = forms.find(item => item.action === intent?.action);
  const matches = intent !== null && actionDraftMatches(form, pageId, values, intent.command);
  const bindingMatches = intent !== null && pages.some(page => page.id === intent.pageId && page.accountId === intent.accountId);
  const canStartNew = intent !== null && matches && !pending && !["prepared", "dispatching"].includes(intent.state);
  // The workspace stays while a result is on screen, even if the page lost its binding.
  const showWorkspace = pages.length > 0 || intent !== null;
  const editDraft = (next: FormValues) => { setValues(next); setAllowNewAfterUnknown(false); };
  const errorNotice = error && <Notice tone="danger" role="alert">{error}</Notice>;
  return <div className={`space-y-6 sys-screen${ofapi.status === "off" ? " sys-off-tone" : ""}`}>
    <PageHeader fresh={freshOf(history, [collection], ofapi.status === "off")} />
    <OfapiOffBar ofapi={ofapi} />
    {pages.length > 0 && (
      <label className="flex w-fit items-center gap-3">
        <span className="text-ink-2">Страница</span>
        <Select
          className="sys-select"
          value={pageId ?? ""}
          disabled={busy}
          onChange={event => { setSelectedPage(Number(event.target.value)); reset(action); }}
        >
          {pages.map(page => <option key={page.id} value={page.id}>{page.label}</option>)}
        </Select>
      </label>
    )}
    {(collection.error || history.error) && (
      <Notice tone="danger" role="alert" action={
        <Button
          size="sm"
          disabled={busy || collection.isFetching || history.isFetching}
          onClick={() => { if (collection.error) void collection.refetch(); if (history.error) void history.refetch(); }}
        >
          Повторить загрузку
        </Button>
      }>
        Не удалось обновить локальные данные. Черновик и полученный результат действия сохранены.
      </Notice>
    )}
    {collection.isPending && <p role="status" className="text-14 text-ink-3">Загружаем привязанные аккаунты…</p>}
    {collection.data && !collection.isError && !pages.length && (
      <EmptyState
        title="Нет страниц с привязанным OnlyFans API"
        action={<LinkButton size="sm" to="/system/onlyfans-api#collection">Правила сбора</LinkButton>}
      >
        Действия с аккаунтом доступны для страниц, к которым привязан аккаунт OnlyFans API.
      </EmptyState>
    )}
    {pending && (
      <Notice tone="warning" role="alert" title={`Не получен ответ: ${pending.label}. Проверьте сохранённое состояние этого запроса перед следующим действием.`}>
        <div className="mt-3 space-y-3">
          <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={busy} onClick={() => void run(() => accountActions.get(pending.id))}>Найти сохранённый запрос</Button>
            {pending.operation === "prepare" && (
              <Button size="sm" disabled={busy} onClick={() => void run(() => accountActions.prepare(pending.id, pending.command), pending)}>
                Повторить сохранение с тем же ID
              </Button>
            )}
          </div>
          <p>Проверка и сохранение черновика не выполняют действие в OnlyFans.</p>
          <Disclosure summary="Подробнее"><p className="break-all">ID запроса: {pending.id}</p></Disclosure>
        </div>
      </Notice>
    )}
    {showWorkspace && <section className="ui-card" aria-labelledby="ofapi-actions-history-title">
      <div className="ui-card__head">
        <h2 id="ofapi-actions-history-title" className="ui-card__title">Последние действия</h2>
        {history.data && <Segmented label="Состояние действия" value={filter} onChange={setFilter} options={[
          { value: "all", label: "Все", count: recent.length },
          { value: "unresolved", label: "Нужно проверить", count: unresolved.length },
        ]} />}
      </div>
      {filter === "unresolved" && recent.length > 0 && !visible.length && (
        <p className="ui-card__body">Нет действий с неизвестным или частичным результатом.</p>
      )}
      {pageId !== null && history.isPending && <p role="status" className="px-6 py-4 text-14 text-ink-3">Загружаем историю действий…</p>}
      {history.data && !history.isError && recent.length === 0 && <EmptyState compact title="У этой страницы пока нет сохранённых действий." />}
      {visible.length > 0 && (
        <ul className="divide-y divide-line-soft">
          {visible.map(item => (
            <li key={item.id}>
              <button
                type="button"
                disabled={busy}
                className="flex w-full flex-wrap items-center justify-between gap-2 px-6 py-3 text-left text-14 transition-colors hover:bg-hover-soft disabled:cursor-not-allowed disabled:opacity-45"
                onClick={() => { setAllowNewAfterUnknown(false); void run(() => accountActions.get(item.id)); }}
              >
                <span className="font-medium text-ink">{forms.find(form => form.action === item.action)?.label ?? item.action}</span>
                <span className="flex items-center gap-3">
                  <StateBadge state={item.state} />
                  <span className="text-13 text-ink-3">{formatDateTime(item.createdAt)}</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>}
    {showWorkspace && <div className="grid min-w-0 items-start gap-6 lg:grid-cols-2">
      <form className="min-w-0" aria-labelledby="ofapi-action-form-title" onSubmit={event => { event.preventDefault(); void prepare(); }}>
        <DisclosureCard
          key={String(writeOff === null)}
          defaultOpen={writeOff === null}
          headingId="ofapi-action-form-title"
          title={<>Новое действие<OfapiOffBadge ofapi={ofapi} /></>}
        >
          <fieldset disabled={writeOff !== null} className="min-w-0">
            <div className="ui-card__body space-y-4">
              <p className="ui-card__desc">Сначала Hub проверит действие и покажет оценку, выполнение — отдельной кнопкой.</p>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="Раздел">
                  {(control) => (
                    <Select
                      {...control}
                      value={section}
                      disabled={busy}
                      onChange={event => { const item = event.target.value; setSection(item); reset(forms.find(entry => entry.section === item)!.action); }}
                    >
                      {sectionGroups.map(group => <optgroup key={group.label} label={group.label}>{group.sections.map(item => <option key={item} value={item}>{item}</option>)}</optgroup>)}
                    </Select>
                  )}
                </Field>
                <Field label="Действие">
                  {(control) => (
                    <Select {...control} value={action} disabled={busy} onChange={event => reset(event.target.value)}>
                      {forms.filter(item => item.section === section).map(item => <option key={item.action} value={item.action}>{item.label}</option>)}
                    </Select>
                  )}
                </Field>
              </div>
              <p className="text-14 text-ink-2">{form.description}</p>
              <ActionFields fields={mainFields} values={values} disabled={busy} update={editDraft} />
              {advancedFields.length > 0 && (
                <Disclosure key={action} summary={`Дополнительные параметры (${advancedFields.length})`}>
                  <div className="space-y-4"><ActionFields fields={advancedFields} values={values} disabled={busy} update={editDraft} /></div>
                </Disclosure>
              )}
            </div>
            <div className="ui-card__foot">
              <Button
                variant="primary"
                type="submit"
                disabled={busy || !pageId || pending !== null || collection.isError || writeOff !== null}
                title={writeOff ?? undefined}
              >
                {busy ? "Обрабатываем…" : "Проверить действие"}
              </Button>
            </div>
          </fieldset>
        </DisclosureCard>
      </form>
      {intent ? (
        <Card
          aria-label="Результат действия"
          title={reviewedForm?.label ?? intent.action}
          description={intent.pageLabel}
          actions={<span role="status"><StateBadge state={intent.state} /></span>}
        >
          <div className="space-y-4">
            {errorNotice}
            {reviewedForm?.description && <p className="text-14 text-ink-2">{reviewedForm.description}</p>}
            {!matches && <Notice tone="warning">Здесь сохранён ранее проверенный запрос. Изменения в черновике слева в него не входят.</Notice>}
            {!bindingMatches && <Notice tone="danger" role="alert">Привязка аккаунта изменилась. Выполнение этого запроса недоступно.</Notice>}
            <p className="text-14 text-ink">Резерв запроса: {credits(intent.estimatedCredits)}. Фактический расход: {intent.actualCredits === null ? "ещё не сообщён" : credits(intent.actualCredits)}.</p>
            <CommandReview command={intent.command as unknown as FormValues} fields={reviewedForm?.fields ?? []} />
            {intent.state === "prepared" && !pending && (
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="primary"
                  disabled={busy || !bindingMatches || collection.isError || writeOff !== null}
                  title={writeOff ?? undefined}
                  onClick={() => mutateIntent("dispatch")}
                >
                  Выполнить сохранённый запрос
                </Button>
                <Button disabled={busy || writeOff !== null} title={writeOff ?? undefined} onClick={() => mutateIntent("cancel")}>
                  Отменить до отправки
                </Button>
              </div>
            )}
            {intent.state === "indeterminate" && <Notice tone="warning">Проверьте состояние в OnlyFans перед созданием нового действия. Этот запрос повторно не отправляется.</Notice>}
            {intent.state === "confirmed" && (intent.action.startsWith("campaign_") || intent.action.startsWith("queue_") || intent.action === "payout_withdrawal_request" || "scheduledDate" in intent.command) && <p className="cell-second">OnlyFans API подтвердил запрос. Доставка рассылки, публикация по расписанию и перевод выплаты могут завершиться позже.</p>}
            {intent.errorCode && <p className="text-14 text-ink">Причина: {intent.errorCode}</p>}
            <div className="flex flex-wrap gap-2">
              <Button size="sm" disabled={busy} onClick={() => void run(() => accountActions.get(intent.id))}>Обновить сохранённый результат</Button>
              {intent.responseObservationId !== null && (intent.state === "indeterminate" || intent.accountingState === "pending") && (
                <Button
                  size="sm"
                  disabled={busy || pending !== null || writeOff !== null}
                  title={writeOff ?? undefined}
                  onClick={() => mutateIntent("repair")}
                >
                  Обработать сохранённый ответ ещё раз
                </Button>
              )}
            </div>
            <Disclosure summary={intent.responseData !== null ? "Подробнее · ответ OnlyFans" : "Подробнее"}>
              {intent.responseData !== null && <div className="max-h-96 overflow-auto text-14 text-ink"><Value value={intent.responseData} /></div>}
              {intent.responseMeta !== null && <div className="text-13 text-ink-2"><p>Продолжение списка</p><Value value={intent.responseMeta} /></div>}
              <p className="break-all">Аккаунт OnlyFans API: {intent.accountId}</p>
              <p className="break-all">ID запроса: {intent.id}{intent.remoteId ? ` · ID у OnlyFans API: ${intent.remoteId}` : ""}</p>
            </Disclosure>
            {canStartNew && (
              <div className="space-y-2 border-t border-line-soft pt-4">
                {intent.state === "indeterminate" && (
                  <Checkbox
                    className="text-14"
                    label="Я проверил результат в OnlyFans и хочу подготовить отдельное новое действие."
                    checked={allowNewAfterUnknown}
                    disabled={busy}
                    onChange={setAllowNewAfterUnknown}
                  />
                )}
                <Button
                  size="sm"
                  disabled={busy || writeOff !== null || (intent.state === "indeterminate" && !allowNewAfterUnknown)}
                  onClick={() => { admission.current.startNew(intent.command); setIntent(null); setAllowNewAfterUnknown(false); }}
                >
                  Подготовить ещё одно такое действие
                </Button>
              </div>
            )}
          </div>
        </Card>
      ) : (
        <Card hidden={ofapi.status === "off" && !error} aria-label="Результат действия">
          {errorNotice}
          <EmptyState compact title="Здесь появится проверка">
            Заполните поля и проверьте действие. Перед выполнением здесь появятся аккаунт, выбранные параметры и оценка запроса.
          </EmptyState>
        </Card>
      )}
    </div>}
  </div>;
}
