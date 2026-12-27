import { Ban, Copy, History, MenuSquare, Pencil, ScanFace, Shirt, Undo2, User, Video } from "lucide-react";
import { CalendarClock, Pause, Play } from "@agency_hub_core/ui/icons";
import { useState, type ReactNode } from "react";
import {
  CUSTOM_PAID_WORD_KINDS,
  customUndoOf, wantedParts,
  type CustomOrderAction, type CustomOrderActionBody, type CustomOrderDetailResponse, type CustomPaidWordKind,
} from "@agency_hub_core/contracts";
import {
  Button, Menu, Drawer, ErrorState, Field, Modal, Money, Notice, Select, Skeleton, TextInput, TimeMsk, toast,
} from "@agency_hub_core/ui";
import { hubErrorStatus } from "@agency_hub_core/ui/hubClient";
import { copyText, inExtensionFrame } from "@/shared/hub";
import {
  ASKS, Deliveries, EditCardModal, FanForm, RevisionWaits, StepModal, type Ask,
} from "./forms";
import { DOOR_WORDS, PAYMENT_KIND_WORDS, eventWords, fanWords, stepFailure, useCustomOrder, useCustomStep, useCustomTakers } from "./data";
import { PriceField, UndoButton } from "./facts-banners";
import { Timeline } from "./facts-steps";
import { FanChatLink } from "./facts-chat";
import { DeadlineForm } from "./facts-actions";
import { previewId } from "@/app/document";
import { Collapse } from "./facts-motion";
import { changeWords, dollarsOf, dueWords, fanName, millsOfDollars, moveWords } from "./facts-words";

/** Both an expanded card and an order outside the current list use the same detail, rights and corrections. */

type HistoryItem = CustomOrderDetailResponse["history"][number];

const who = (item: HistoryItem) => item.actor ?? (item.door === "system" ? "Hub сам" : DOOR_WORDS[item.door] ?? item.door);

/** Whether a step's evidence is still on the order: its sale still pays it, its delivery is not taken back. */
function appliedOf(detail: CustomOrderDetailResponse, item: HistoryItem): boolean | null {
  const ref = (key: string) => (typeof item.changes[key] === "string" || typeof item.changes[key] === "number" ? String(item.changes[key]) : null);
  if (item.event === "custom_order.payment" || item.event === "custom_order.recorded") {
    const sale = ref("transactionId");
    return sale === null ? null : detail.payments.some((payment) => payment.transactionRef === sale);
  }
  if (item.event === "custom_order.delivery") {
    const eventRef = ref("eventRef");
    const telegramRef = ref("telegramRef");
    return detail.messages.some((message) => message.kind === "delivery" && message.retractedAt === null
      && (eventRef !== null ? message.eventRef === eventRef : message.telegramRef === telegramRef));
  }
  return null;
}

/** The step the move asks for, as one button: the card to the model, «снято», «отдан фану». */
const MAIN_BY_STATE: Partial<Record<CustomOrderDetailResponse["order"]["state"], { action: CustomOrderAction; label: string }>> = {
  recorded: { action: "at_model", label: "Карточка у модели" },
  paid: { action: "at_model", label: "Карточка у модели" },
  checked: { action: "at_model", label: "Карточка у модели" },
  at_model: { action: "shot", label: "Снято" },
  partly: { action: "shot", label: "Снято" },
  revision: { action: "shot", label: "Снято" },
  shot: { action: "given", label: "Отдан фану" },
};

/** The fallback steps under «Исправить», in this order. */
const FIX_STEPS: ReadonlyArray<{ action: CustomOrderAction; label: string }> = [
  { action: "at_model", label: "Карточка у модели" },
  { action: "partly", label: "Сдано частично" },
  { action: "shot", label: "Снято" },
  { action: "refused", label: "Отказ модели" },
  { action: "card", label: "Карточка в Telegram" },
  { action: "close", label: "Закрыть" },
];

/** The owner's word on the payment: paid outside the platform, or shot without payment. */
function PaidWordModal({ detail, onClose }: { detail: CustomOrderDetailResponse; onClose: () => void }) {
  const step = useCustomStep(detail.order.code);
  const [kind, setKind] = useState<CustomPaidWordKind>(detail.order.paidWord?.kind ?? "off_platform");
  const [note, setNote] = useState(detail.order.paidWord?.note ?? "");
  const [failure, setFailure] = useState<string | null>(null);
  const run = (body: CustomOrderActionBody, done: string) => step.mutate(body, {
    onSuccess: () => {
      toast.success(done);
      onClose();
    },
    onError: (error) => setFailure(stepFailure(error)),
  });
  return (
    <Modal
      title="Оплата не через площадку"
      onClose={onClose}
      explicitCloseOnly={step.isPending}
      actions={(
        <>
          {detail.order.paidWord !== null && <Button variant="ghost" disabled={step.isPending} onClick={() => run({ action: "paid_word", word: null }, "Слово владельца убрано")}>Убрать слово</Button>}
          <Button onClick={onClose} disabled={step.isPending}>Отмена</Button>
          <Button variant="primary" loading={step.isPending} onClick={() => run({ action: "paid_word", word: { kind, ...(note.trim() ? { note: note.trim() } : {}) } }, "Сохранено")}>Сохранить</Button>
        </>
      )}
    >
      <div className="cf-form">
        <Field label="Оплата">{(control) => (
          <Select {...control} value={kind} onChange={(event) => setKind(CUSTOM_PAID_WORD_KINDS.find((one) => one === event.target.value) ?? "off_platform")}>
            <option value="off_platform">Оплачен не через площадку</option>
            <option value="gift">Без оплаты</option>
          </Select>
        )}</Field>
        <Field label="Заметка" hint="Например: оплатил переводом.">{(control) => <TextInput {...control} value={note} onChange={(event) => setNote(event.target.value)} />}</Field>
        {failure && <Notice tone="danger">{failure}</Notice>}
      </div>
    </Modal>
  );
}

/** «Сумма заказа»: the agreed total a person names or corrects (an agent never overwrites it then); empty — not named. */
function PriceModal({ detail, onClose }: { detail: CustomOrderDetailResponse; onClose: () => void }) {
  const step = useCustomStep(detail.order.code);
  const [amount, setAmount] = useState(detail.order.priceMills !== null ? dollarsOf(detail.order.priceMills) : "");
  const [failure, setFailure] = useState<string | null>(null);
  const priceMills = millsOfDollars(amount);
  const submit = () => {
    if (priceMills === undefined || step.isPending) return;
    step.mutate({ action: "edit", priceMills }, {
      onSuccess: () => {
        toast.success(priceMills === null ? "Сумма убрана" : "Сумма сохранена");
        onClose();
      },
      onError: (error) => setFailure(stepFailure(error)),
    });
  };
  return (
    <Modal
      title={`Сумма ${detail.order.code}`}
      onClose={onClose}
      explicitCloseOnly={step.isPending}
      actions={(
        <>
          <Button onClick={onClose} disabled={step.isPending}>Отмена</Button>
          <Button variant="primary" loading={step.isPending} disabled={priceMills === undefined} onClick={submit}>Сохранить</Button>
        </>
      )}
    >
      <div className="cf-form">
        {detail.order.card.price && <p className="cf-muted">В карточке: {detail.order.card.price}</p>}
        <PriceField value={amount} onChange={setAmount} />
        {failure && <Notice tone="danger">{failure}</Notice>}
      </div>
    </Modal>
  );
}

/**
 * «Принял» under «Исправить»: one of the page's chatters, or not named. The owner's and the check's leader's; a person's
 * choice is theirs — Hub's evidence (a card's author, a sale) never changes it again.
 */
function TakerSection({ detail }: { detail: CustomOrderDetailResponse }) {
  const { order } = detail;
  const step = useCustomStep(order.code);
  const takers = useCustomTakers(order.pageLabel, undefined);
  const [chosen, setChosen] = useState(order.acceptedBy ?? "");
  const options = takers.data?.takers ?? [];
  // The taker as stored, even when they no longer work the page: the list says so instead of hiding them.
  const stale = order.acceptedBy !== null && !options.some((taker) => taker.login === order.acceptedBy);
  const save = () => step.mutate({ action: "accepted_by", acceptedBy: chosen === "" ? null : chosen }, {
    onSuccess: () => toast.success(chosen === "" ? "Принявший убран" : "Принявший сохранён"),
    onError: (error) => toast.error(stepFailure(error)),
  });
  return (
    <Section title="Принял">
      <div className="cf-fix__row">
        <Field label="Кто принял заказ" hint="Он отвечает за то, чтобы отдать снятое фану.">{(control) => (
          <Select {...control} value={chosen} disabled={takers.isPending} onChange={(event) => setChosen(event.target.value)}>
            <option value="">Не указан</option>
            {stale && <option value={order.acceptedBy!}>{order.acceptedByName ?? order.acceptedBy} (не на странице)</option>}
            {options.map((taker) => <option key={taker.login} value={taker.login}>{taker.name}</option>)}
          </Select>
        )}</Field>
        <Button size="sm" loading={step.isPending} disabled={chosen === (order.acceptedBy ?? "")} onClick={save}>Сохранить</Button>
      </div>
    </Section>
  );
}

function Section({ title, aside, children }: { title: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="cf-sec">
      <h3 className="cf-sec__title">{title}{aside !== undefined && <span>{aside}</span>}</h3>
      {children}
    </section>
  );
}

export function OrderBody({ detail, viewerOwner, framed = inExtensionFrame(), inline = false }: {
  detail: CustomOrderDetailResponse; viewerOwner: boolean; framed?: boolean; inline?: boolean;
}) {
  const { order, history } = detail;
  const { card } = order;
  const may = (action: CustomOrderAction) => previewId === null && detail.actions.includes(action);
  const step = useCustomStep(order.code);
  const [ask, setAsk] = useState<Ask | null>(null);
  const [editing, setEditing] = useState(false);
  const [pricing, setPricing] = useState(false);
  const [paidWord, setPaidWord] = useState(false);
  const [panel, setPanel] = useState<"history" | "fix" | "taker" | "deadline" | null>(null);
  const toggle = (value: typeof panel) => setPanel(panel === value ? null : value);
  const move = moveWords(order);
  const due = dueWords(order);
  const main = MAIN_BY_STATE[order.state];
  const fan = fanWords(order);
  const run = (body: CustomOrderActionBody, done: string) => step.mutate(body, {
    onSuccess: () => toast.success(done),
    onError: (error) => toast.error(stepFailure(error)),
  });
  const copy = () => {
    void copyText(detail.cardText).then((copied) => {
      if (copied) toast.success("Карточка скопирована");
      else toast.error("Не удалось скопировать. Текст доступен в разделе «Исправить».");
    });
  };
  const taker = order.acceptedByName ?? order.acceptedBy;
  const more = [
    ...(main && may(main.action) && !order.holdReason ? [{ label: main.label, icon: Video, onSelect: () => setAsk(ASKS[main.action]!) }] : []),
    ...(may("hold") && !order.holdReason ? [{ label: "На паузу", icon: Pause, onSelect: () => setAsk(ASKS.hold!) }] : []),
    ...(may("edit") ? [{ label: "Изменить карточку", icon: Pencil, onSelect: () => setEditing(true) },
      { label: "Изменить сумму", onSelect: () => setPricing(true) }] : []),
    { label: "Исправить", icon: MenuSquare, onSelect: () => toggle("fix") },
    ...(may("cancel") ? [{ label: "Отменить заказ", icon: Ban, danger: true, onSelect: () => setAsk(ASKS.cancel!) }] : []),
  ];
  return (
    <div className="cf-body">
      {!inline && <p><b>{due.big}</b> {due.small} · {order.reason ?? order.stateWord}</p>}
      <Timeline detail={detail} />
      <div className="cf-what">
        <div>
          {order.burning && <p className="cf-tone-danger">{order.reason}</p>}
          {order.state === "partly" && <p>{order.reason}</p>}
          {order.holdReason && <p>На паузе · {order.holdReason}</p>}
          <RevisionWaits detail={detail} />
          <p>{card.task || order.what}</p>
          {card.photos && <p>Фото · {card.photos}</p>}
          {card.notes && <p>{card.notes}</p>}
          {(card.name || card.clothes || card.face) && (
            <ul className="cf-facts cf-spec">
              {card.name && <li>Имя · {card.name}</li>}
              {card.clothes && <li><Shirt />{card.clothes}</li>}
              {card.face && <li><ScanFace />Лицо · {card.face}</li>}
            </ul>
          )}
          {card.attachments?.map((link, index) => /^https?:\/\//iu.test(link) && (
            <p key={index}><a className="cf-tg" href={link} target="_blank" rel="noreferrer">Референс {index + 1}</a></p>
          ))}
        </div>
        <ul className="cf-facts">
          <li><User /><span className="cf-muted">Принял</span>{may("accepted_by")
            ? <button className="cf-link" type="button" aria-expanded={panel === "taker"} onClick={() => toggle("taker")}>{taker ?? "указать"}</button>
            : taker ?? "не указан"}</li>
          {order.givenBy && <li>Отдал · {order.givenBy}</li>}
          {move.onShift && <li>{move.onShift}</li>}
          {card.price && <li>В карточке · {card.price}</li>}
          {card.urgency && <li>Срочность · {card.urgency}</li>}
          {card.deadlineNote && <li>Срок · {card.deadlineNote}</li>}
          {!framed && order.fan && order.pageLabel && <li><FanChatLink fan={order.fan} page={order.pageLabel} chat={detail.conversationRef} /></li>}
        </ul>
      </div>
      <div className="cf-foot">
        {may("unhold") && <Button size="sm" icon={Play} loading={step.isPending} onClick={() => run({ action: "unhold" }, "Снят с паузы")}>Вернуть в работу</Button>}
        {may("ungive") && <Button size="sm" icon={Undo2} loading={step.isPending} onClick={() => run({ action: "ungive", ...(order.givenMessageRef ? { messageRef: order.givenMessageRef } : {}) }, `${order.code} снова снят`)}>Не отдан</Button>}
        {may("deadline") && <Button size="sm" icon={CalendarClock} aria-expanded={panel === "deadline"} onClick={() => toggle("deadline")}>Перенести срок</Button>}
        {may("revision") && <Button size="sm" icon={Pencil} onClick={() => setAsk(ASKS.revision!)}>Нужна правка</Button>}
        <Button size="sm" variant="ghost" icon={Copy} onClick={copy}>Скопировать</Button>
        <Button className="cf-history" size="sm" variant="ghost" icon={History} aria-expanded={panel === "history"} onClick={() => toggle("history")}>История</Button>
        <Menu label="Ещё" size="sm" items={more} />
      </div>
      <Collapse open={panel === "deadline" && may("deadline")}>
        <DeadlineForm detail={detail} onClose={() => setPanel(null)} />
      </Collapse>
      <Collapse open={panel === "taker" && may("accepted_by")}>
        <div className="cf-sub"><TakerSection key={taker} detail={detail} /></div>
      </Collapse>
      <Collapse open={panel === "history"}>
        <ol className="cf-log">
          {[...history].reverse().map((item) => {
            const undo = customUndoOf(item, order, appliedOf(detail, item), may);
            return (
              <li key={item.id}>
                <TimeMsk at={item.at} show="datetime" />
                <span>
                  {(item.event === "custom_order.deadline" && "to" in item.changes) || item.event === "custom_order.delivery" ? changeWords(item) : eventWords(item)}
                  <span className="cf-muted"> · {[who(item), item.onBehalfOf ? `за ${item.onBehalfOf}` : null].filter(Boolean).join(", ")}</span>
                  {undo && <UndoButton code={order.code} undo={undo} undoOf={item.id} />}
                </span>
              </li>
            );
          })}
        </ol>
      </Collapse>
      <Collapse open={panel === "fix"}>
        <div className="cf-fix">
          <Section title="Карточка целиком"><pre className="cf-card-text">{detail.cardText}</pre></Section>
          <Section title="Платежи" aside={order.payments > 0 ? <Money mills={order.paidGrossMills} /> : undefined}>
            {detail.payments.length === 0 ? <p className="cf-muted">Продажи не привязаны.</p> : (
              <ul className="cf-list">
                {detail.payments.map((payment) => (
                  <li key={payment.transactionRef} className="cf-list__row">
                    <span>{PAYMENT_KIND_WORDS[payment.kind] ?? payment.kind}</span>
                    <Money mills={payment.grossMills} />
                    <TimeMsk at={payment.at} />
                    {may("unpay") && <Button size="sm" variant="ghost" onClick={() => run({ action: "unpay", transactionRef: payment.transactionRef }, "Оплата убрана")}>Убрать</Button>}
                  </li>
                ))}
              </ul>
            )}
            {may("payment") && detail.paymentSuggestions.length > 0 && (
              <ul className="cf-list">
                {detail.paymentSuggestions.map((payment) => (
                  <li key={payment.transactionRef} className="cf-list__row">
                    <span>Это оплата? {PAYMENT_KIND_WORDS[payment.kind] ?? payment.kind}{payment.note ? <span className="cf-muted"> «{payment.note}»</span> : null}</span>
                    <Money mills={payment.grossMills} />
                    <TimeMsk at={payment.at} />
                    <Button size="sm" onClick={() => run({ action: "payment", transactionRef: payment.transactionRef }, "Оплата привязана")}>Да, это оплата</Button>
                  </li>
                ))}
              </ul>
            )}
            {viewerOwner && may("paid_word") && (
              <div className="cf-fix__row">
                <Button size="sm" onClick={() => setPaidWord(true)}>{order.paidWord !== null ? "Слово владельца об оплате" : "Оплата не через площадку / без оплаты"}</Button>
              </div>
            )}
          </Section>

          {may("given") && (
            <Section title="Отдали фану">
              {may("given") && <Deliveries detail={detail} onGiven={(messageRef) => run({ action: "given", messageRef }, `${order.code} отдан фану`)} pending={step.isPending} />}
              <div className="cf-fix__row">
                {may("given") && <Button size="sm" onClick={() => setAsk(ASKS.given!)}>Отдан, без сообщения</Button>}
              </div>
            </Section>
          )}

          {!fan.confirmed && may("fan") && (
            <Section title="Фан не подтверждён">
              <FanForm detail={detail} />
            </Section>
          )}

          <div className="cf-fix__row">
            {FIX_STEPS.filter((one) => may(one.action)).map((one) => <Button key={one.action} size="sm" onClick={() => setAsk(ASKS[one.action]!)}>{one.label}</Button>)}
            {may("issue_clear") && <Button size="sm" onClick={() => run({ action: "issue_clear" }, "Расхождение снято")}>Снять расхождение</Button>}
            {may("fan_asked_clear") && <Button size="sm" onClick={() => run({ action: "fan_asked_clear" }, "Отмечено: фану ответили")}>Фану ответили</Button>}
          </div>
        </div>
      </Collapse>

      {ask && <StepModal ask={ask} code={order.code} initial={ask.action === "deadline" ? order.deadlineOn ?? "" : ""} parts={wantedParts(order.card)} onClose={() => setAsk(null)} />}
      {editing && <EditCardModal detail={detail} onClose={() => setEditing(false)} />}
      {pricing && <PriceModal detail={detail} onClose={() => setPricing(false)} />}
      {paidWord && <PaidWordModal detail={detail} onClose={() => setPaidWord(false)} />}
    </div>
  );
}

export function OrderDrawer({ code, viewerOwner, framed = inExtensionFrame(), onClose }: { code: string; viewerOwner: boolean; framed?: boolean; onClose: () => void }) {
  const read = useCustomOrder(code);
  const detail = read.data;
  const status = read.isError ? hubErrorStatus(read.error) : null;
  const missing = status !== null && status >= 400 && status < 500;
  const order = detail?.order;
  return (
    <Drawer
      open
      onClose={onClose}
      title={order ? fanName(order) : code}
      subtitle={order ? [order.code, order.pageLabel ?? "страница не определена", order.card.duration].filter(Boolean).join(" · ") : undefined}
      actions={order ? (
        <span className="cf-drawer-price">
          <b>{order.priceMills !== null || order.paidGrossMills > 0 ? <Money mills={order.priceMills ?? order.paidGrossMills} /> : "—"}</b>
          {order.card.price && <small>{order.card.price}</small>}
        </span>
      ) : undefined}
    >
      {/* Keyed by the order: another order opened in the same drawer starts with no modal or typed text of the one before. */}
      {read.isPending ? <Skeleton height={320} />
        : missing ? <p className="cf-muted">Заказа {code} нет, или у вас нет доступа к его странице.</p>
        : read.isError || !detail ? <ErrorState onRetry={() => void read.refetch()} retrying={read.isFetching}>Заказ не загрузился: Hub не ответил.</ErrorState>
        : <OrderBody key={detail.order.code} detail={detail} viewerOwner={viewerOwner} framed={framed} />}
    </Drawer>
  );
}
