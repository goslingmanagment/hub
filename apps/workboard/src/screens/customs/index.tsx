import { useState } from "react";
import {
  waitedParts, wantedParts,
  type CustomOrderAction, type CustomOrderActionBody, type CustomOrderCard, type CustomOrderDetailResponse,
} from "@agency_hub_core/contracts";
import { Button, Field, KeyValue, Modal, Money, Notice, PageLabel, Select, Textarea, TextInput, TimeMsk, toast } from "@agency_hub_core/ui";
import { inExtensionFrame } from "@/shared/hub";
import { usePages } from "@/shared/usePages";
import { PART_WORDS, partsWords, stepFailure, useCustomCreate, useCustomStep, useCustomTakers, type CustomPart } from "./data";
import { PriceField, TakerField, takerChoice } from "./facts-banners";
import { millsOfDollars } from "./facts-words";
import "./customs.css";

/**
 * The forms of «Кастомы»: «Записать кастом» in the extension's frame (frame.tsx), and what an order's panel is made of
 * beside its facts (facts-order.tsx): a step's window, the card's fields, the fan, the delivery to pick, what a revision
 * still waits for.
 */

/**
 * «Записать кастом» for a fan of a page (`/frame/custom`, package R5): the page and the fan come from the extension's fan
 * panel, so no page list is read; with no fan named the person writes one.
 */
export function RecordFromSaleModal({ page, fan: initialFan, fanName, onRecorded, onClose }: {
  page: string;
  fan: string;
  /** How the fan panel names the fan: shown instead of his number. */
  fanName?: string;
  /** Recorded: the frame tells the extension, and the fan panel shows the order at once. */
  onRecorded: (code: string) => void;
  onClose: () => void;
}) {
  const create = useCustomCreate();
  const [task, setTask] = useState("");
  const [price, setPrice] = useState("");
  const [amount, setAmount] = useState("");
  const [fan, setFan] = useState(initialFan);
  const [taker, setTaker] = useState<string | null>(null);
  const takers = useCustomTakers(page, undefined);
  const [failure, setFailure] = useState<string | null>(null);
  const priceMills = millsOfDollars(amount);
  const ready = task.trim() !== "" && page !== "" && priceMills !== undefined;
  const submit = () => {
    if (!ready || create.isPending) return;
    const card: CustomOrderCard = { task: task.trim(), ...(price.trim() ? { price: price.trim() } : {}) };
    // The agreed total, when the person names it: what «оплачен» is measured by. «Принял»: the one chosen, else Hub's default.
    const acceptedBy = takerChoice(taker, takers.data);
    create.mutate({
      pageLabel: page,
      ...(fan.trim() ? { fan: fan.trim() } : {}),
      card,
      ...(priceMills !== null ? { priceMills } : {}),
      ...(acceptedBy === null ? {} : { acceptedBy }),
    }, {
      onSuccess: (detail) => {
        toast.success(`Записан ${detail.order.code}`);
        onRecorded(detail.order.code);
      },
      onError: (error) => setFailure(stepFailure(error)),
    });
  };
  return (
    <Modal
      title="Записать кастом"
      onClose={onClose}
      explicitCloseOnly={create.isPending || task !== ""}
      actions={(
        <>
          <Button onClick={onClose} disabled={create.isPending}>Отмена</Button>
          <Button variant="primary" loading={create.isPending} disabled={!ready} onClick={submit}>Записать</Button>
        </>
      )}
    >
      <div className="cus-form">
        <KeyValue items={[
          { label: "Страница", value: <PageLabel label={page} /> },
          ...(fan !== "" ? [{ label: "Фан", value: fanName ?? fan }] : []),
        ]} />
        {initialFan === "" && (
          <Field label="Фан" hint="Ссылка на профиль, ник или номер">{(control) => <TextInput {...control} value={fan} onChange={(event) => setFan(event.target.value)} />}</Field>
        )}
        <Field label="Что снять">{(control) => <Textarea {...control} rows={4} value={task} onChange={(event) => setTask(event.target.value)} />}</Field>
        <Field label="Цена, как договорились" hint="Например: 100$ тир Master + 50$">{(control) => <TextInput {...control} value={price} onChange={(event) => setPrice(event.target.value)} />}</Field>
        <PriceField value={amount} onChange={setAmount} />
        <TakerField takers={takers.data} pending={takers.isPending && page !== ""} value={taker} onChange={setTaker} />
        {failure && <Notice tone="danger">{failure}</Notice>}
      </div>
    </Modal>
  );
}

export const CARD_FIELDS: ReadonlyArray<{ key: keyof CustomOrderCard & string; label: string; long?: boolean }> = [
  { key: "price", label: "Оплата" },
  { key: "duration", label: "Длительность" },
  { key: "task", label: "Описание задания", long: true },
  { key: "photos", label: "Фото", long: true },
  { key: "clothes", label: "Одежда", long: true },
  { key: "face", label: "Лицо" },
  { key: "notes", label: "Заметки", long: true },
  { key: "name", label: "Имя в видео" },
  { key: "urgency", label: "Срочность" },
  { key: "deadlineNote", label: "Сроки словами" },
];

export type Ask = { action: CustomOrderAction; title: string; field?: "note" | "reason" | "telegram" | "date"; required?: boolean; confirm: string; hint?: string };

export const ASKS: Partial<Record<CustomOrderAction, Ask>> = {
  checked: { action: "checked", title: "Проверен", confirm: "Проверен", hint: "Карточка проверена, спорное решено: заказ уходит в съёмку." },
  given: { action: "given", title: "Отдан фану", confirm: "Отдан" },
  at_model: { action: "at_model", title: "Карточка у модели", field: "telegram", confirm: "У модели", hint: "Ссылка на карточку в группе модели, если есть: так сдачу найдут сами." },
  deadline: { action: "deadline", title: "Срок", field: "date", confirm: "Сохранить" },
  partly: { action: "partly", title: "Сдано частично", field: "note", confirm: "Сдано частично", hint: "Что пришло и что ещё ждём." },
  shot: { action: "shot", title: "Снято", confirm: "Снято" },
  revision: { action: "revision", title: "Правка", field: "note", confirm: "Отправить в правку", hint: "Что исправить." },
  refused: { action: "refused", title: "Отказ модели", field: "reason", required: true, confirm: "Отказ модели", hint: "Почему модель отказалась." },
  close: { action: "close", title: "Закрыть заказ", confirm: "Закрыть" },
  cancel: { action: "cancel", title: "Отменить заказ", field: "reason", confirm: "Отменить заказ", hint: "Оплаты вернутся в подсказки: их сможет взять другой заказ." },
  card: { action: "card", title: "Карточка в Telegram", field: "telegram", required: true, confirm: "Привязать" },
  hold: { action: "hold", title: "На паузу", field: "reason", required: true, confirm: "На паузу", hint: "Почему заказ ждёт: фан недоступен, ждём реквизит. На паузе заказ не горит." },
};

function bodyOf(ask: Ask, value: string, part: CustomPart | null): CustomOrderActionBody | null {
  const text = value.trim();
  if (ask.required && text === "") return null;
  switch (ask.action) {
    case "at_model": return text === "" ? { action: "at_model" } : { action: "at_model", telegramRef: text };
    case "card": return { action: "card", telegramRef: text };
    case "deadline": return { action: "deadline", deadlineOn: text === "" ? null : text };
    case "partly": return text === "" ? { action: "partly" } : { action: "partly", note: text };
    case "revision": return { action: "revision", ...(text === "" ? {} : { note: text }), ...(part === null ? {} : { part }) };
    case "refused": return { action: "refused", reason: text };
    case "cancel": return text === "" ? { action: "cancel" } : { action: "cancel", reason: text };
    case "shot": return { action: "shot" };
    case "checked": return { action: "checked" };
    // «Отдан» by the person's word: the message is named on the order when Hub suggests it (below).
    case "given": return { action: "given" };
    case "close": return { action: "close" };
    case "hold": return { action: "hold", reason: text };
    default: return null;
  }
}

/** `parts` — what the card orders: «Правка» of an order with two parts says which one it is about. */
export function StepModal({ ask, code, initial, parts, onClose }: { ask: Ask; code: string; initial: string; parts: readonly CustomPart[]; onClose: () => void }) {
  const step = useCustomStep(code);
  const [value, setValue] = useState(initial);
  const [part, setPart] = useState<CustomPart | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const body = bodyOf(ask, value, part);
  const submit = () => {
    if (body === null || step.isPending) return;
    step.mutate(body, {
      onSuccess: () => {
        toast.success(`${code}: ${ask.confirm.toLowerCase()}`);
        onClose();
      },
      onError: (error) => setFailure(stepFailure(error)),
    });
  };
  return (
    <Modal
      title={ask.title}
      size={ask.field ? "form" : "confirm"}
      onClose={onClose}
      explicitCloseOnly={step.isPending}
      actions={(
        <>
          <Button onClick={onClose} disabled={step.isPending}>Отмена</Button>
          <Button variant={ask.action === "cancel" || ask.action === "refused" ? "danger" : "primary"} loading={step.isPending} disabled={body === null} onClick={submit}>{ask.confirm}</Button>
        </>
      )}
    >
      <div className="cus-form">
        {ask.field === "date" && <Field label="До какого дня, по Москве">{(control) => <TextInput {...control} type="date" value={value} onChange={(event) => setValue(event.target.value)} />}</Field>}
        {ask.field === "telegram" && <Field label="Ссылка на сообщение в Telegram" hint={ask.hint}>{(control) => <TextInput {...control} placeholder="https://t.me/c/…" value={value} onChange={(event) => setValue(event.target.value)} />}</Field>}
        {(ask.field === "note" || ask.field === "reason") && <Field label={ask.field === "reason" ? "Причина" : "Что именно"} hint={ask.hint}>{(control) => <Textarea {...control} rows={3} value={value} onChange={(event) => setValue(event.target.value)} />}</Field>}
        {ask.action === "revision" && parts.length > 1 && (
          <Field label="О чём правка" hint="Заказ будет ждать новую сдачу только этой части. «Весь заказ» — ждать заново каждую.">{(control) => (
            <Select {...control} value={part ?? ""} onChange={(event) => setPart(parts.find((one) => one === event.target.value) ?? null)}>
              <option value="">Весь заказ</option>
              {parts.map((one) => <option key={one} value={one}>Только {PART_WORDS[one]}</option>)}
            </Select>
          )}</Field>
        )}
        {!ask.field && <p>Отметить заказ {code}: «{ask.confirm}»?</p>}
        {failure && <Notice tone="danger">{failure}</Notice>}
      </div>
    </Modal>
  );
}

export function EditCardModal({ detail, onClose }: { detail: CustomOrderDetailResponse; onClose: () => void }) {
  const step = useCustomStep(detail.order.code);
  const [draft, setDraft] = useState<Record<string, string>>(() => Object.fromEntries(CARD_FIELDS.map((field) => [field.key, String(detail.order.card[field.key] ?? "")])));
  const [failure, setFailure] = useState<string | null>(null);
  const submit = () => {
    const card: Record<string, unknown> = { ...detail.order.card };
    for (const field of CARD_FIELDS) {
      const value = (draft[field.key] ?? "").trim();
      if (value === "") delete card[field.key];
      else card[field.key] = value;
    }
    step.mutate({ action: "edit", card: card as CustomOrderCard }, {
      onSuccess: () => {
        toast.success("Карточка сохранена");
        onClose();
      },
      onError: (error) => setFailure(stepFailure(error)),
    });
  };
  return (
    <Modal
      title={`Карточка ${detail.order.code}`}
      size="wide"
      onClose={onClose}
      explicitCloseOnly
      actions={(
        <>
          <Button onClick={onClose} disabled={step.isPending}>Отмена</Button>
          <Button variant="primary" loading={step.isPending} onClick={submit}>Сохранить</Button>
        </>
      )}
    >
      <div className="cus-form cus-form--grid">
        {CARD_FIELDS.map((field) => (
          <Field key={field.key} label={field.label} className={field.long ? "cus-form__wide" : undefined}>
            {(control) => field.long
              ? <Textarea {...control} rows={field.key === "task" ? 6 : 3} value={draft[field.key] ?? ""} onChange={(event) => setDraft({ ...draft, [field.key]: event.target.value })} />
              : <TextInput {...control} value={draft[field.key] ?? ""} onChange={(event) => setDraft({ ...draft, [field.key]: event.target.value })} />}
          </Field>
        ))}
        {failure && <Notice tone="danger">{failure}</Notice>}
      </div>
    </Modal>
  );
}

export function FanForm({ detail }: { detail: CustomOrderDetailResponse }) {
  // In the extension's frame no page list is read (its token is refused it): the order's page stays as it is.
  const framed = inExtensionFrame();
  const pages = usePages({ enabled: !framed });
  const step = useCustomStep(detail.order.code);
  const [pageLabel, setPageLabel] = useState(detail.order.pageLabel ?? "");
  const [fan, setFan] = useState(detail.order.buyer ?? "");
  const [failure, setFailure] = useState<string | null>(null);
  const submit = () => step.mutate({ action: "fan", pageLabel, fan: fan.trim() }, {
    onSuccess: () => toast.success("Фан подтверждён"),
    onError: (error) => setFailure(stepFailure(error)),
  });
  return (
    <div className="cus-fan-form">
      {framed ? (
        <KeyValue items={[{ label: "Страница", value: pageLabel === "" ? <span className="cus-muted">не определена</span> : <PageLabel label={pageLabel} /> }]} />
      ) : (
        <Field label="Страница">{(control) => (
          <Select {...control} value={pageLabel} onChange={(event) => setPageLabel(event.target.value)}>
            <option value="">Выберите страницу</option>
            {(pages.data ?? []).map((page) => <option key={page.label} value={page.label}>{page.label}</option>)}
          </Select>
        )}</Field>
      )}
      <Field label="Фан" hint="Ссылка на профиль, ник или номер">{(control) => <TextInput {...control} value={fan} onChange={(event) => setFan(event.target.value)} />}</Field>
      <Button loading={step.isPending} disabled={pageLabel === "" || fan.trim() === ""} onClick={submit}>Подтвердить</Button>
      {failure && <Notice tone="danger">{failure}</Notice>}
    </div>
  );
}

export function Deliveries({ detail, onGiven, pending }: { detail: CustomOrderDetailResponse; onGiven: (messageRef: string) => void; pending: boolean }) {
  if (detail.deliverySuggestions.length === 0) return null;
  return (
    <ul className="cus-list">
      {detail.deliverySuggestions.map((message) => (
        <li key={message.messageRef} className="cus-list__row">
          <TimeMsk at={message.at} />
          <span>{message.mediaCount} медиа{message.priceMills ? <>, цена <Money mills={message.priceMills} /></> : ", бесплатно"}</span>
          <Button size="sm" variant="primary" loading={pending} onClick={() => onGiven(message.messageRef)}>Отдали: это он</Button>
        </li>
      ))}
    </ul>
  );
}

/**
 * «Правка»: what the order still waits for. A part is ready again only by a whole delivery newer than the last
 * request about it (Hub's round), so the parts not ready are named, with the requests not fixed.
 */
export function RevisionWaits({ detail }: { detail: CustomOrderDetailResponse }) {
  const { order } = detail;
  const waited = waitedParts(order);
  if (order.state !== "revision" || waited.length === 0) return null;
  const ready = wantedParts(order.card).filter((part) => !waited.includes(part));
  const open = detail.messages.filter((message) => message.kind === "revision" && message.doneAt === null);
  return (
    <Notice tone="warning" title={`Ждём после правки: ${partsWords(waited)}`}>
      {ready.length > 0 && <p className="cus-waits__line">Уже готово: {partsWords(ready)}.</p>}
      {open.length === 0 ? <p className="cus-waits__line">Запросы на правку закрыты, новая сдача ещё не записана.</p> : (
        <ul className="cus-waits">
          {open.map((message) => (
            <li key={`${message.eventRef ?? message.telegramRef}:${message.ordinal}`}>
              Не исправлено: {message.excerpt ? `«${message.excerpt}»` : "правка без текста"}
              {message.part !== null && <span className="cus-muted"> · {PART_WORDS[message.part]}</span>}
            </li>
          ))}
        </ul>
      )}
    </Notice>
  );
}
