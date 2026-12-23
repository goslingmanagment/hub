import { Bot, Check, ChevronDown, Link2, Plus, Undo2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  CUSTOM_FINDING_DISMISS_REASONS,
  type CustomBoardOrder, type CustomFinding, type CustomOrderActionBody, type CustomOrderTakersResponse,
  type CustomUndo,
} from "@agency_hub_core/contracts";
import {
  Button, Confirm, cx, Field, Menu, Modal, Notice, Select, Textarea, TextInput, toast,
} from "@agency_hub_core/ui";
import { formatAgo, formatDateTime } from "@agency_hub_core/ui/format";
import { PasswordWayIn } from "@/shared/PasswordWayIn";
import { usePages } from "@/shared/usePages";
import { FanChatLink } from "./facts-chat";
import { Collapse, scrollBehavior } from "./facts-motion";
import { FanLabel } from "./facts-row";
import { tint } from "./facts-steps";
import { stepFailure, useAnyCustomStep, useCustomCreate, useCustomTakers, useFindingAct } from "./data";
import { dollarsOf, dotted, millsOfDollars, moneyWords, shortDay } from "./facts-words";

const SOURCE_WORDS: Record<CustomFinding["source"], string> = {
  sale: "из продаж", fan_chat: "из переписки", work_chat: "из рабочего чата", model_group: "из группы модели", shift_report: "из отчёта смены",
};
const REVIEW_WORDS: Record<NonNullable<CustomFinding["review"]>["verdict"], string> = {
  waiting: "Возможно, фан ждёт заказ",
  reply: "Фан ответил на файл",
  delivery: "Похоже, заказ отправили",
  order: "Возможно, это заказ",
  lead: "Пока обсуждают условия",
  unclear: "Не хватает данных",
};
const DISMISS_WORDS: Record<(typeof CUSTOM_FINDING_DISMISS_REASONS)[number], string> = {
  not_custom: "Не кастом", sexting: "Выбрал секстинг", unused: "Не воспользовался", duplicate: "Дубль", test: "Тест", not_asked: "Кастом не просил",
  delivered: "Уже выдали", not_agreed: "Не договорились",
};

export const findingFan = (finding: CustomFinding) => finding.fan?.username ?? finding.fan?.displayName ?? (finding.fan ? `фан ·${finding.fan.fanRef.slice(-4)}` : "Фан не определён");

interface Draft {
  task: string;
  duration: string;
  pageLabel: string;
  fan: string;
  amount: string;
  price: string;
  taker: string | null;
}

/** One draft per finding, scoped to this board. Folding or filtering does not discard what was typed. */
export type FindingDrafts = Map<number, Draft>;

export function RecordForm({ finding, drafts, page, initialFan, onDone, onClose }: {
  finding?: CustomFinding; drafts?: FindingDrafts; page?: string | null; initialFan?: string | null;
  onDone: (code: string | null) => void; onClose: () => void;
}) {
  const act = useFindingAct();
  const create = useCustomCreate();
  const form = useRef<HTMLFormElement>(null);
  const pages = usePages({ enabled: !finding?.pageLabel });
  const [draft, setDraft] = useState<Draft>(() => {
    const amount = finding?.amountMills ? dollarsOf(finding.amountMills) : "";
    return (finding && drafts?.get(finding.id)) ?? {
      task: "", duration: "", price: amount ? `${amount}$` : "", amount,
      pageLabel: finding?.pageLabel ?? page ?? "", fan: initialFan ?? "", taker: null,
    };
  });
  const change = (patch: Partial<Draft>) => {
    const next = { ...draft, ...patch };
    if (finding) drafts?.set(finding.id, next);
    setDraft(next);
  };
  const { task, duration, pageLabel, fan, price, amount, taker } = draft;
  const takers = useCustomTakers(pageLabel || null, finding?.source === "sale" && /^\d+$/u.test(finding.ref) ? finding.ref : undefined);
  const [failure, setFailure] = useState<string | null>(null);
  const priceMills = millsOfDollars(amount);
  const busy = act.isPending || create.isPending;
  const ready = !!task.trim() && !!pageLabel && priceMills !== undefined;
  useEffect(() => {
    const element = form.current;
    element?.querySelector<HTMLElement>("input,textarea,select")?.focus({ preventScroll: true });
    if (element && (element.getBoundingClientRect().top < 72 || element.getBoundingClientRect().top > window.innerHeight - 260)) {
      element.scrollIntoView({ block: "start", behavior: scrollBehavior() });
    }
  }, []);
  const submit = async () => {
    if (!ready || busy) return;
    const acceptedBy = takerChoice(taker, takers.data);
    const body = {
      card: { task: task.trim(), ...(duration.trim() && { duration: duration.trim() }), ...(price.trim() && { price: price.trim() }) },
      ...(priceMills ? { priceMills } : {}),
      ...(!finding?.pageLabel && { pageLabel }),
      ...(!finding?.fan && fan.trim() && { fan: fan.trim() }),
      ...(acceptedBy && { acceptedBy }),
    };
    try {
      const code = finding
        ? (await act.mutateAsync({ findingId: finding.id, body: { action: "record", ...body } })).finding.orderCode
        : (await create.mutateAsync(body)).order.code;
      if (finding) drafts?.delete(finding.id);
      toast.success(code ? `Записан ${code}` : "Заказ записан");
      onDone(code);
    } catch (error) {
      setFailure(stepFailure(error));
    }
  };
  return (
    <form className={cx("cf-record", !finding && "cf-card")} ref={form} onSubmit={(event) => { event.preventDefault(); void submit(); }}>
      <h2>{finding ? `Заказ для ${findingFan(finding)}` : "Новый кастом"}</h2>
      {finding?.source === "sale" && <p className="cf-muted">Продажа станет оплатой заказа.</p>}
      {!finding?.fan && (
        <Field label="Фан" className="cf-record__fan">{(control) => <TextInput {...control} placeholder="Ник, номер или ссылка" maxLength={300} value={fan} onChange={(event) => change({ fan: event.target.value })} />}</Field>
      )}
      {!finding?.pageLabel && (
        <Field label="Страница">{(control) => (
          <Select {...control} value={pageLabel} onChange={(event) => change({ pageLabel: event.target.value, taker: null })}>
            <option value="">Выбрать</option>
            {(pages.data ?? []).map((one) => <option key={one.label} value={one.label}>{one.label}</option>)}
          </Select>
        )}</Field>
      )}
      <Field label="Сумма заказа, $" {...(priceMills === undefined ? { error: "Укажите сумму в долларах" } : {})}>
        {(control) => <TextInput {...control} inputMode="decimal" value={amount} onChange={(event) => change({ amount: event.target.value })} />}
      </Field>
      <Field label="Что снять" className="cf-record__task">{(control) =>
        <Textarea {...control} rows={3} maxLength={3000} value={task} onChange={(event) => change({ task: event.target.value })} />}</Field>
      <Field label="Длина">{(control) =>
        <TextInput {...control} placeholder="5 минут" maxLength={200} value={duration} onChange={(event) => change({ duration: event.target.value })} />}</Field>
      <Field label="Условия оплаты">{(control) =>
        <TextInput {...control} placeholder="Тир + чаевые" maxLength={300} value={price} onChange={(event) => change({ price: event.target.value })} />}</Field>
      <TakerField takers={takers.data} pending={takers.isPending && !!pageLabel} value={taker} onChange={(login) => change({ taker: login })} />
      {failure && <Notice tone="danger">{failure}</Notice>}
      <div className="cf-foot">
        <Button type="submit" icon={Check} variant="primary" loading={busy} disabled={!ready}>Записать</Button>
        <Button variant="ghost" disabled={busy} onClick={() => { if (finding) drafts?.delete(finding.id); onClose(); }}>Отмена</Button>
      </div>
    </form>
  );
}

/** The login a record names as its taker: the one chosen, else Hub's default (the sale's one home, else the viewer); null — none. */
export function takerChoice(chosen: string | null, takers: CustomOrderTakersResponse | undefined): string | null {
  const login = chosen ?? takers?.suggested ?? null;
  return login === "" ? null : login;
}

/**
 * «Принял» of a record: one of the page's chatters; Hub's default first (the sale's one home, else the person recording when
 * a chatter of the page). With no default, «не указан» too. `value` null — untouched (the default stands).
 */
export function TakerField({ takers, pending, value, onChange }: {
  takers: CustomOrderTakersResponse | undefined; pending: boolean; value: string | null; onChange: (login: string) => void;
}) {
  const suggested = takers?.suggested ?? null;
  return (
    <Field className="cf-record__taker" label="Принял" hint="Проверит снятое целиком и отдаст фану.">{(control) => (
      <Select {...control} value={value ?? suggested ?? ""} disabled={pending || takers === undefined} onChange={(event) => onChange(event.target.value)}>
        {suggested === null && <option value="">Не указан</option>}
        {(takers?.takers ?? []).map((one) => <option key={one.login} value={one.login}>{one.name}</option>)}
      </Select>
    )}</Field>
  );
}

/**
 * «Сумма заказа»: the agreed total in dollars, what «оплачен» is measured by (the sales linked reach it); empty — not
 * named. A text that is no sum says so.
 */
export function PriceField({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const bad = millsOfDollars(value) === undefined;
  return (
    <Field label="Сумма заказа, $" hint="Вся договорённая сумма: по ней Hub видит, оплачен ли заказ." {...(bad ? { error: "Сумма в долларах, например 120 или 49.50" } : {})}>
      {(control) => <TextInput {...control} inputMode="decimal" placeholder="120" value={value} onChange={(event) => onChange(event.target.value)} />}
    </Field>
  );
}

/** «Это уже есть»: the finding belongs to an order on the board (its page's first), or one named by its code. */
function LinkFindingModal({ finding, orders, onClose }: { finding: CustomFinding; orders: readonly CustomBoardOrder[]; onClose: () => void }) {
  const act = useFindingAct();
  const candidates = [...orders].sort((left, right) => Number(right.pageLabel === finding.pageLabel) - Number(left.pageLabel === finding.pageLabel) || right.id - left.id);
  const [code, setCode] = useState("");
  const [failure, setFailure] = useState<string | null>(null);
  const submit = () => {
    if (code.trim() === "" || act.isPending) return;
    act.mutate({ findingId: finding.id, body: { action: "link", code: code.trim() } }, {
      onSuccess: (answer) => {
        toast.success(`Привязано к ${answer.finding.orderCode ?? code.trim()}`);
        onClose();
      },
      onError: (error) => setFailure(stepFailure(error)),
    });
  };
  return (
    <Modal
      title="Это уже есть"
      onClose={onClose}
      actions={(
        <>
          <Button onClick={onClose} disabled={act.isPending}>Отмена</Button>
          <Button variant="primary" loading={act.isPending} disabled={code.trim() === ""} onClick={submit}>Привязать</Button>
        </>
      )}
    >
      <div className="cf-form">
        <p className="cf-muted">{finding.source === "sale" ? "Продажа станет оплатой этого заказа." : "Находка закроется: заказ уже есть."}</p>
        <Field label="Заказ">{(control) => (
          <Select {...control} value={code} onChange={(event) => setCode(event.target.value)}>
            <option value="">Выберите заказ</option>
            {candidates.map((order) => (
              <option key={order.id} value={order.code}>
                {order.code} · {order.fan?.username ?? order.fan?.displayName ?? order.buyer ?? "фан не назван"}{order.pageLabel ? ` · ${order.pageLabel}` : ""}
              </option>
            ))}
          </Select>
        )}</Field>
        <Field label="Или код заказа" hint="K-123">{(control) => <TextInput {...control} value={code} onChange={(event) => setCode(event.target.value)} />}</Field>
        {failure && <Notice tone="danger">{failure}</Notice>}
      </div>
    </Modal>
  );
}

/** What the reader actually saved, with recent chat only for the open finding. */
export function FindingList({ items, modelOf, orders, focus, drafts, framed, onOpenOrder }: {
  items: CustomFinding[];
  framed: boolean;
  drafts: FindingDrafts;
  modelOf: (page: string | null) => string | null;
  orders: readonly CustomBoardOrder[];
  focus: number | null;
  onOpenOrder: (code: string) => void;
}) {
  const [picked, setPicked] = useState<number | null>(focus);
  const act = useFindingAct();
  const [recording, setRecording] = useState<number | null>(() => focus && drafts.has(focus) ? focus : null);
  const [linking, setLinking] = useState<CustomFinding | null>(null);
  const target = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (focus !== null) {
      setPicked(focus);
      target.current?.scrollIntoView({ block: "center", behavior: scrollBehavior() });
    }
  }, [focus]);
  const dismiss = (finding: CustomFinding, reason: (typeof CUSTOM_FINDING_DISMISS_REASONS)[number]) =>
    act.mutate({ findingId: finding.id, body: { action: "dismiss", reason } }, {
      onSuccess: () => toast.success(`${findingFan(finding)} · ${DISMISS_WORDS[reason].toLowerCase()}`),
      onError: (error) => toast.error(stepFailure(error)),
    });
  const reopen = (finding: CustomFinding) => act.mutate({ findingId: finding.id, body: { action: "reopen" } }, {
    onSuccess: () => toast.success(`${findingFan(finding)} снова на проверке`),
    onError: (error) => toast.error(stepFailure(error)),
  });
  return (
    <>
      <ul className="cf-sheet">
        {items.map((finding) => {
          const open = picked === finding.id;
          const name = findingFan(finding);
          const review = finding.review;
          const assessment = review && [REVIEW_WORDS[review.verdict], review.code].filter(Boolean).join(" ");
          const reason = finding.dismissReason && DISMISS_WORDS[finding.dismissReason];
          const model = modelOf(finding.pageLabel);
          return (
            <li key={finding.id} className={cx("cf-find", open && "cf-find--open")} ref={finding.id === focus ? target : null}>
              <div className="cf-row cf-row--find">
                <button className="cf-hit" type="button" aria-expanded={open} aria-label={`${name}, ${SOURCE_WORDS[finding.source]}`}
                  onClick={() => {
                    setPicked(open ? null : finding.id);
                    setRecording(drafts.has(finding.id) ? finding.id : null);
                  }} />
                <div className="cf-due"><b>{shortDay(finding.happenedAt)}</b><small>{formatAgo(finding.happenedAt).replace(/^1 день назад$/u, "вчера")}</small></div>
                <FanLabel name={name} model={model} info={finding.pageLabel ?? "Страница не определена"} />
                <div className="cf-stage">
                  <b>{finding.quote || "Без цитаты"}</b>
                  <small>{[SOURCE_WORDS[finding.source], assessment, reason, finding.resolvedByAgent].filter(Boolean).join(" · ")}</small>
                </div>
                <div className="cf-price">{finding.amountMills !== null && moneyWords(finding.amountMills)}</div>
                <ChevronDown size={16} className="cf-chev" aria-hidden />
              </div>
              <Collapse open={open} contentKey={recording === finding.id ? "record" : "actions"}>
                <div className="cf-body">
                  <div className="cf-what">
                    <div className={cx("cf-evidence", tint(model))}>
                      {finding.quote && <div className="cf-quote"><span className="cf-msg">{finding.quote}</span><Bot size={16} aria-label="Цитата из находки" /></div>}
                      {review?.file && (
                        <span className="cf-msg cf-msg--model">
                          {review.file.caption}
                          <small>Файл от страницы · {formatDateTime(review.file.at, { yearUnlessCurrent: true })}</small>
                        </span>
                      )}
                      {review?.proof && (review.file || review.proof !== finding.quote) && (
                        <span className="cf-msg">{review.proof}
                          {review.proofAt && <small>{formatDateTime(review.proofAt, { yearUnlessCurrent: true })}</small>}
                        </span>
                      )}
                      {!framed && finding.fan && finding.pageLabel && <FanChatLink fan={finding.fan} page={finding.pageLabel} preview after={review?.proofAt ?? review?.file?.at} />}
                    </div>
                    <div className="cf-muted">
                      {formatDateTime(finding.happenedAt, { yearUnlessCurrent: true })} · {SOURCE_WORDS[finding.source]}
                      {review && <p><b>{assessment}</b><br />Бот проверил {formatAgo(review.at)}</p>}
                      <p>{reason ? "Если бот ошибся, верните проверку. Бот повторно её не закроет."
                        : review?.file ? "Сверьте файл с заданием и проверьте, не просил ли фан переделку."
                        : finding.source === "sale" ? "Проверьте, за что заплатил фан и есть ли заказ."
                        : "Проверьте договорённость и оплату по переписке."}</p>
                    </div>
                  </div>
                  {framed
                    ? <PasswordWayIn text="Находка доступна только для просмотра." />
                    : recording === finding.id
                    ? <div className="cf-swap-in"><RecordForm key={finding.id} finding={finding} drafts={drafts} onClose={() => setRecording(null)}
                        onDone={(code) => { setRecording(null); if (code !== null) onOpenOrder(code); }} /></div>
                    : <div className="cf-foot">
                    {finding.status === "dismissed"
                      ? <Button size="sm" icon={Undo2} loading={act.isPending} onClick={() => reopen(finding)}>Вернуть</Button>
                      : <>
                        <Button size="sm" variant="primary" icon={Plus} disabled={act.isPending} onClick={() => setRecording(finding.id)}>Записать заказ</Button>
                        <Menu label="Закрыть проверку" trigger="button" triggerIcon={Check} size="sm" align="start"
                          items={CUSTOM_FINDING_DISMISS_REASONS.map((reason) => ({ label: DISMISS_WORDS[reason], disabled: act.isPending, onSelect: () => dismiss(finding, reason) }))} />
                        <Button size="sm" variant="ghost" icon={Link2} disabled={act.isPending} onClick={() => setLinking(finding)}>Заказ уже есть</Button>
                      </>}
                  </div>}
                </div>
              </Collapse>
            </li>
          );
        })}
      </ul>
      {!framed && linking && <LinkFindingModal finding={linking} orders={orders} onClose={() => setLinking(null)} />}
    </>
  );
}

/** The board's step that takes a self-change back, with the event it undoes. */
export function undoBody(undo: CustomUndo, undoOf: number, reason: string): CustomOrderActionBody {
  switch (undo.action) {
    case "unpay": return { action: "unpay", transactionRef: undo.transactionRef, undoOf };
    case "ungive": return { action: "ungive", undoOf, messageRef: undo.messageRef };
    case "retract": return { action: "retract", retracts: undo.retracts, reason, undoOf };
    case "deadline": return { action: "deadline", deadlineOn: undo.deadlineOn, undoOf };
  }
}

const UNDO_WORDS: Record<CustomUndo["action"], { title: string; message: string; confirm: string }> = {
  unpay: { title: "Убрать оплату с заказа?", message: "Продажа перестанет оплачивать заказ, и Hub больше не привяжет её сам.", confirm: "Убрать оплату" },
  ungive: { title: "Отменить «отдан»?", message: "Заказ снова «снят»; это сообщение Hub больше не засчитает сам.", confirm: "Отменить «отдан»" },
  retract: { title: "Отозвать сдачу?", message: "Сдача перестанет считаться.", confirm: "Отозвать" },
  deadline: { title: "Вернуть срок?", message: "Срок станет прежним.", confirm: "Вернуть срок" },
};

/** «Отменить» of one step the system or an agent took: a question first (a delivery: with its reason). */
export function UndoButton({ code, undo, undoOf, label = "Отменить" }: { code: string; undo: CustomUndo; undoOf: number; label?: string }) {
  const step = useAnyCustomStep();
  const [asking, setAsking] = useState(false);
  const [reason, setReason] = useState("");
  const [failure, setFailure] = useState<string | null>(null);
  const words = UNDO_WORDS[undo.action];
  const run = () => step.mutate({ code, body: undoBody(undo, undoOf, reason.trim()) }, {
    onSuccess: () => {
      toast.success(`${code}: отменено`);
      setAsking(false);
    },
    onError: (error) => setFailure(stepFailure(error)),
  });
  return (
    <>
      <Button size="sm" variant="ghost" onClick={(event) => { event.stopPropagation(); setFailure(null); setAsking(true); }}>{label}</Button>
      {asking && undo.action !== "retract" && (
        <Confirm
          title={words.title}
          message={undo.action === "deadline" ? `Срок станет ${undo.deadlineOn ? `до ${dotted(undo.deadlineOn)}` : "не назван"}.` : words.message}
          confirmLabel={words.confirm}
          tone="primary"
          isPending={step.isPending}
          error={failure}
          onConfirm={run}
          onClose={() => setAsking(false)}
        />
      )}
      {asking && undo.action === "retract" && (
        <Modal
          title={words.title}
          onClose={() => setAsking(false)}
          explicitCloseOnly={step.isPending}
          actions={(
            <>
              <Button onClick={() => setAsking(false)} disabled={step.isPending}>Отмена</Button>
              <Button variant="primary" loading={step.isPending} disabled={reason.trim() === ""} onClick={run}>{words.confirm}</Button>
            </>
          )}
        >
          <div className="cf-form">
            <Field label="Почему" hint="Например: это сдача другого заказа.">{(control) => <Textarea {...control} rows={3} value={reason} onChange={(event) => setReason(event.target.value)} />}</Field>
            {failure && <Notice tone="danger">{failure}</Notice>}
          </div>
        </Modal>
      )}
    </>
  );
}
