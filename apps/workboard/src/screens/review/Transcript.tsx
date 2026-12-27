import { useMemo, useRef, useState, useLayoutEffect, Fragment, type ReactNode, type RefObject } from "react";
import {
  Activity,
  ArrowUpRight,
  ChevronDown,
  ChevronUp,
  Clock3,
  Eye,
  EyeOff,
  Image as FileImage,
  CornerUpLeft,
} from "lucide-react";
import { PenLine, ReceiptText, Sparkles, Menu, ListOrdered, CircleCheck } from "@agency_hub_core/ui/icons";
import { platformWord } from "@agency_hub_core/look/words";
import { formatTimeOfDay } from "@agency_hub_core/look/format";
import { ruPlural } from "@agency_hub_core/look/plural";
import type { Pulse, Shift } from "./types";
import {
  fanLabel,
  bounds,
  duringWait,
  focusWait,
  isInSpan,
  spanOf,
  threadNote,
  waitFor,
  type Conversations,
  type Moment,
  type Row,
  type Selection,
  type Thread,
  type Utterance,
  type Wait,
} from "./conversation";
import { useWorkspace } from "./Workspace";
import { atSecond, money, secs, day, saleWords } from "@/shared/format";
import type { Update } from "./Scope";
import { messageSpan, moreMessages, spanWith, type MessageSpan } from "./listWindow";
import type { Reading } from "./pinned";
export function Highlight({ text, q }: { text: string; q: string }) {
  const term = q.trim();
  if (!term) return <>{text}</>;
  const s = text.toLocaleLowerCase(),
    needle = term.toLocaleLowerCase();
  let pos = 0,
    hit = s.indexOf(needle);
  const out: ReactNode[] = [];
  while (hit >= 0) {
    out.push(text.slice(pos, hit), <mark key={hit}>{text.slice(hit, hit + needle.length)}</mark>);
    pos = hit + needle.length;
    hit = s.indexOf(needle, pos);
  }
  return (
    <>
      {out}
      {text.slice(pos)}
    </>
  );
}
export const origin = (m: Utterance) => {
  if (m.mass) return "Рассылка";
  if (m.side === "auto") return "Авто";
  if (m.side === "other") return "Коллега";
  if (m.hi) return "Hi";
  if (m.ping) return "Ping";
  if (m.raw) return "ИИ без правки";
  if (m.copied) return "ИИ · вставка";
  if (m.origin === "ai") return m.edited ? "ИИ с правкой" : "На основе ИИ";
  if (m.origin === "fix") return "Fix";
  if (m.origin === "own") return "Вручную";
  if (m.side === "none") return "Без автора";
  return "";
};
export const sender = (m: Utterance, s: Shift) =>
  m.side === "fan"
    ? "Фан"
    : m.side === "me"
      ? s.personName
      : m.side === "other"
        ? "Коллега"
        : m.side === "auto"
          ? "Авто"
          : "Страница";
export const fallback = (m: Utterance) =>
  m.media
    ? "Вложение"
    : m.price !== undefined
      ? "Платное сообщение"
      : m.tip
        ? "Чаевые"
        : m.deleted
          ? "Удалено"
          : "Без текста";
export function Marks({ m }: { m: Utterance }) {
  if (m.price === undefined && !m.media && !m.tip && !m.deleted && !m.unarchived && !m.repeats && !m.marks?.length)
    return null;
  return (
    <div className="cMarks">
      {!!m.media && (
        <span>
          <FileImage />
          {m.media} {ruPlural(m.media, "файл", "файла", "файлов")}
        </span>
      )}
      {m.price !== undefined && (
        <span className={m.bought ? "cPositive" : ""}>
          <ReceiptText />
          PPV {m.price == null ? "" : money(m.price)} · {m.bought ? "куплено" : "не куплено"}
        </span>
      )}
      {m.tip != null && <span className="cPositive">Чаевые {money(m.tip)}</span>}
      {m.abandoned && (
        <span className="cAmber">
          Без касания{m.twice ? " · подряд" : ""}
          {m.after ? " · фан писал" : ""}
        </span>
      )}
      {!!m.repeats && (
        <span>
          {m.repeats + 1} {ruPlural(m.repeats + 1, "чат", "чата", "чатов")} с этим текстом
        </span>
      )}
      {m.marks?.map((k) => (
        <span className="cAmber" key={k}>
          {k === "dash" ? "Длинное тире" : k === "cyrillic" ? "Кириллица" : "Служебный текст"}
        </span>
      ))}
      {m.deleted && <span>{m.unseen ? "Быстро удалено · вне расчёта" : "Удалено"}</span>}
      {m.unarchived && <span>Вне архива</span>}
    </div>
  );
}
export const cSpan = (p: Pulse, w: Wait): Selection["span"] => spanOf(p, Math.max(p.start, w.from), Math.min(w.to, p.end));
export function WaitInfo({
  w,
  t,
  p,
  c,
  change,
  select,
}: {
  w: Wait;
  t: Thread;
  p: Pulse;
  c: Conversations;
  change: Update;
  select: (i: number) => void;
}) {
  const work = useMemo(() => duringWait(c.threads, t, w, p), [w, p, t, c]);
  const at = focusWait(t, w);
  const end = t.messages.findIndex((m) => m.at === w.to && m.side !== "fan");
  const from = Math.max(w.since, w.from),
    same = w.by === null;
  return (
    <div className="cWaitBox">
      <div className="cWaitHead">
        <Clock3 size={14} />
        <strong>
          {same ? (p.ongoing ? "Ожидание" : "Без ответа") : "До ответа"} · {secs(w.seconds)}
        </strong>
        <span>
          <button disabled={at < 0} onClick={() => select(at)} title="Перейти к сообщению фана">
            {atSecond(from)}
          </button>{" "}
          →{" "}
          <button disabled={end < 0} onClick={() => select(end)} title="Перейти к ответу">
            {atSecond(w.to)}
          </button>
        </span>
      </div>
      {w.his ? (
        <p>
          За это время{" "}
          {work.sent ? (
            <>
              <b>{work.sent}</b> {ruPlural(work.sent, "исходящее", "исходящих", "исходящих")} в {work.others}{" "}
              {ruPlural(work.others, "другой чат", "других чата", "других чатов")}
            </>
          ) : (
            "исходящих в другие чаты не было"
          )}
          {work.fan > 0 ? " · ещё " + work.fan + " " + ruPlural(work.fan, "входящее", "входящих", "входящих") : ""}
          {work.paused > 0 ? " · пауза " + secs(work.paused) : ""}.
        </p>
      ) : (
        <p>Ожидание относится к другому чаттеру.</p>
      )}
      {w.inherited && (
        <p>
          {w.fanWrote
            ? "Фан писал ещё до смены и вернулся. Ожидание учтено с начала работы на странице."
            : "Фан написал до смены и больше не писал. В медиану не входит."}
        </p>
      )}
      {w.back != null && w.by !== null && (
        <p>
          После перерыва фан написал в {atSecond(w.back)}. До ответа прошло {secs((w.to - w.back) / 1000)}.
        </p>
      )}
      {w.by === "other" && <p>Ответил коллега.</p>}
      {work.events > 0 && (
        <button
          className="cInline"
          onClick={() => change({ span: cSpan(p, w), during: [t.id, t.waits.indexOf(w)], show: "all", feed: true })}
        >
          <ListOrdered />
          Что происходило в других чатах
          <ArrowUpRight />
        </button>
      )}
    </div>
  );
}
function Proof({ m }: { m: Utterance }) {
  const button = m.button == null || m.button < 0 ? null : ["Вручную", "Ответ", "Fix", "Hi", "Ping", "Коуч"][m.button];
  if (!m.mine) return null;
  return (
    <div className="cProof">
      <strong>
        {m.origin === "own"
          ? "Свой текст"
          : m.origin === "fix"
            ? m.expanded
              ? "Черновик расширен через Fix"
              : "Черновик обработан через Fix"
            : m.origin === "ai"
              ? "На основе ответа ИИ"
              : "Без текстовой оценки"}
      </strong>
      <span>
        {[
          button ? "Отправка · " + button : "",
          m.share != null ? "совпало с ИИ " + m.share + "%" : "",
          m.part ? "часть " + m.part : "",
          m.edited ? "изменено перед отправкой" : "",
        ]
          .filter(Boolean)
          .join(" · ")}
      </span>
      {m.tail ? (
        <small>Ответ на входящее с прошлой смены исключён из медианы.</small>
      ) : m.mass || m.unseen || m.hi ? (
        <small>В темп не входит.</small>
      ) : (
        <small>Учтено в темпе{m.reply != null ? " и медиане ответа" : ""}.</small>
      )}
    </div>
  );
}
type Props = {
  p: Pulse;
  s: Shift;
  c: Conversations;
  row: Row;
  sel: Selection;
  change: Update;
  q: string;
  activeIx: number;
  draft: string | null;
  setDraft: (value: string | null) => void;
  hide: boolean;
  setHide: (v: boolean) => void;
  select: (ix: number) => void;
  graph: (moment: Moment) => void;
  back: () => void;
  mobile: boolean;
  total: number;
  selected: number;
  step: (n: number) => void;
  reading?: RefObject<Reading | null> | undefined;
};
function Bubble({
  item,
  s,
  p,
  sel,
  q,
  hide,
  active,
  onClick,
  children,
  examine,
}: {
  item: Moment;
  s: Shift;
  p: Pulse;
  sel: Selection;
  q: string;
  hide: boolean;
  active: boolean;
  onClick: () => void;
  children?: ReactNode;
  examine: boolean;
}) {
  const { m, ix } = item,
    own = m.side !== "fan",
    inRange = isInSpan(m, p, sel.span),
    detail = origin(m);
  return (
    <article
      data-ix={ix}
      className={"cBubble" + (own ? " cOut" : " cIn") + (active ? " cAct" : "") + (!inRange ? " cMuted" : "")}
    >
      <div className="cBubbleBody">
        <div className="cMsgHead">
          <b>{own ? sender(m, s) : "Фан"}</b>
          {detail && detail !== sender(m, s) && (
            <span className={m.origin === "ai" ? "cAiTag" : ""}>
              {m.origin === "ai" && <Sparkles />}
              {detail}
            </span>
          )}
          {m.reply != null && (
            <span
              className={"cReply " + (m.tail ? "" : m.reply > 600 ? "cNegative" : m.reply > 300 ? "cAmber" : "cPositive")}
            >
              {m.tail ? "С прошлой · " : ""}
              {secs(m.reply)}
            </span>
          )}
          <button
            className="cAt"
            onClick={onClick}
            title="Детали сообщения"
            aria-label={"Детали сообщения в " + atSecond(m.at)}
          >
            {atSecond(m.at)} <ChevronDown size={11} />
          </button>
        </div>
        <div
          className="cSpeech"
          onClick={(e) => {
            if (!window.getSelection()?.toString() && !(e.target as HTMLElement).closest("button")) onClick();
          }}
        >
          {m.text && (
            <span dir="auto" translate="no">
              {hide ? "Текст скрыт" : <Highlight text={m.text} q={q} />}
            </span>
          )}
          <Marks m={m} />
          {!m.text && !m.media && m.price === undefined && !m.tip && !m.deleted && <em>{fallback(m)}</em>}
        </div>
      </div>
      {active && examine && children}
    </article>
  );
}
const sources: Record<string, string> = {
  own: "Своя продажа",
  colleague_ppv: "PPV коллеги",
  no_author_ppv: "PPV без автора",
  other_wrote: "Последним писал коллега",
  nobody_wrote_48h: "Без переписки за 48 ч",
  post_tip: "Чаевые под постом",
  campaign: "Кампания",
};

export function Transcript({
  s,
  p,
  c,
  row,
  sel,
  change,
  q,
  activeIx,
  draft,
  setDraft,
  hide,
  setHide,
  select,
  graph,
  back,
  mobile,
  total,
  selected,
  step,
  reading,
}: Props) {
  const { t } = row;
  const { notes, write, toast, evidence, details } = useWorkspace(),
    key = threadNote(s.id, t.id);
  const noteInput = useRef<HTMLTextAreaElement>(null);
  const [all, setAll] = useState(false);
  const [chosen, reveal] = useState<number | null>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const { from, to } = bounds(p, sel.span);
  const selectedMessage = t.messages[activeIx],
    w = selectedMessage ? waitFor(t, selectedMessage) : undefined;
  const isWaiting = !row.events.length && !!row.during;
  const showInfo =
    chosen === activeIx ||
    (chosen == null &&
      !!w &&
      (!!sel.span || sel.show === "median" || sel.show === "queue" || sel.show === "waited" || sel.show === "unanswered"));
  const center = () => {
    const el = wrap.current;
    if (!el) return;
    const target = el.querySelector<HTMLElement>('[data-ix="' + activeIx + '"]') ?? el.querySelector<HTMLElement>(".cGap");
    if (target)
      el.scrollTop +=
        target.getBoundingClientRect().top - el.getBoundingClientRect().top - Math.min(el.clientHeight * 0.24, 104);
    else el.scrollTop = 0;
  };
  // The message that keeps its place on the screen through the next drawing: one clicked here is under the pointer
  // already, one taken over from the summary is being read.
  const still = useRef<{ ix: number; top: number } | null>(null);
  useLayoutEffect(() => {
    if (reading?.current?.focus === "dialog") wrap.current?.focus({ preventScroll: true });
    const read = reading?.current?.message;
    const ix = read ? t.messages.findIndex((m) => m.ref === read.ref) : -1;
    if (read && ix >= 0) still.current = { ix, top: read.top };
  }, [reading, t]);
  // A shift going on is read again every two minutes: who stands at the dialog's end sees the new messages there, who
  // reads above is not moved.
  const known = useRef(t);
  /** How much of the dialog is below the visible part, px. */
  const below = useRef(0);
  useLayoutEffect(() => {
    const el = wrap.current;
    if (known.current !== t) {
      known.current = t;
      if (el && below.current < 40) el.scrollTop = el.scrollHeight;
    } else if (still.current === null) center();
  }, [t, activeIx, sel.span, all, sel.show, hide, mobile]);
  const relevant = row.events.map((e) => e.ix);
  const lo = sel.span && !all ? Math.max(0, Math.min(activeIx, relevant[0] ?? activeIx) - 2) : 0;
  const hi =
    sel.span && !all ? Math.min(t.messages.length, Math.max(activeIx, relevant.at(-1) ?? activeIx) + 3) : t.messages.length;
  const list = t.messages.slice(lo, hi).map((m, i) => ({ m, ix: lo + i, thread: t }));
  const earlier = t.messages.findIndex((m) => !m.before);
  const start = list.findIndex((e) => e.m.at >= from);
  const stop = list.findIndex((e) => e.m.at >= to && to < p.end);
  const visible = !!(lo || hi < t.messages.length || all);
  const classNames = "cDialog" + (mobile ? " cMobileOpen" : "");
  // A long dialog is drawn from the chosen message outwards; the rest comes as the reader nears an edge (listWindow.ts).
  const [kept, keep] = useState<MessageSpan | null>(null);
  const drawn = messageSpan(kept, {
    key: t.id + ":" + lo + ":" + (hi < t.messages.length ? hi : "end"),
    from: lo,
    to: hi,
    at: activeIx >= 0 ? activeIx : start >= 0 ? lo + start : hi - 1,
  });
  if (drawn !== kept) keep(drawn);
  // Messages added above push nothing: the distance to the end is the same after them.
  const fromEnd = useRef<number | null>(null);
  const grow = (side: "above" | "below") => {
    const el = wrap.current;
    if (side === "above" && el) fromEnd.current = el.scrollHeight - el.scrollTop;
    keep(moreMessages(drawn, side, { from: lo, to: hi }));
  };
  useLayoutEffect(() => {
    const el = wrap.current;
    if (el && fromEnd.current !== null) el.scrollTop = el.scrollHeight - fromEnd.current;
    fromEnd.current = null;
  }, [drawn.from]);
  useLayoutEffect(() => {
    const at = still.current;
    if (at && at.ix >= lo && at.ix < hi && (at.ix < drawn.from || at.ix >= drawn.to)) {
      keep(spanWith(drawn, at.ix, { from: lo, to: hi }));
      return;
    }
    still.current = null;
    const el = wrap.current;
    const bubble = at && el?.querySelector<HTMLElement>('[data-ix="' + at.ix + '"]');
    if (!el || !bubble) return;
    el.scrollTop += bubble.getBoundingClientRect().top - at.top;
    // Its details open under it: what of them is below the edge is scrolled in, as far as the message itself stays seen.
    const frame = el.getBoundingClientRect(),
      place = bubble.getBoundingClientRect();
    if (place.bottom > frame.bottom)
      el.scrollTop += Math.max(0, Math.min(place.bottom - frame.bottom, place.top - frame.top));
  });
  const measure = () => {
    const el = wrap.current;
    if (el) below.current = el.scrollHeight - el.scrollTop - el.clientHeight;
  };
  useLayoutEffect(measure);
  const scrolled = () => {
    measure();
    const el = wrap.current;
    if (!el || fromEnd.current !== null) return;
    if (drawn.from > lo && el.scrollTop < 600) grow("above");
    else if (drawn.to < hi && below.current < 600) grow("below");
  };
  const click = (ix: number) => {
    const bubble = wrap.current?.querySelector('[data-ix="' + ix + '"]');
    if (bubble) still.current = { ix, top: bubble.getBoundingClientRect().top };
    reveal(ix === activeIx && showInfo ? -1 : ix);
    select(ix);
  };
  const onNote = () => {
    if (hide) {
      toast("Для заметки сначала покажите текст переписки");
      return;
    }
    if (draft != null) {
      noteInput.current?.focus({ preventScroll: true });
      return;
    }
    setDraft(notes[key] ?? "");
    requestAnimationFrame(() => noteInput.current?.focus({ preventScroll: true }));
  };
  const glance = t.reasons.find((r) => r.kind === "sample" || r.strong);
  const pending = t.unanswered ? t.waits.findLast((event) => event.by === null) : null;
  const pendingTime = pending ? " · " + formatTimeOfDay(pending.from) : "";
  const foot = t.unanswered
    ? t.noNeed
      ? "Последняя реплика могла не требовать ответа"
      : t.late
        ? "Фан написал в последние 10 минут"
        : p.ongoing
          ? "Без ответа на данный момент" + pendingTime
          : "Без ответа к концу смены" + pendingTime
    : t.silent
      ? "Фан не возвращался в эту смену"
      : t.kind === "colleague"
        ? "Диалог вёл коллега"
        : glance?.kind === "sample"
          ? "Обычный диалог для сравнения"
          : "";
  const eventPause = (w?: Wait) => (
    <div className="cGap">
      <Clock3 size={15} />
      <span>В этом отрезке сообщений не было{w ? " · фан ждал с " + formatTimeOfDay(w.from) : ""}</span>
    </div>
  );
  const payment = (sale: Thread["payments"][number]) => (
    <div key={sale.at + "-" + sale.kind} className="cPayment">
      <CircleCheck size={14} />
      <b>
        {formatTimeOfDay(sale.at)} · {saleWords(sale.kind)} {money(sale.net)}
      </b>
      <span>{sale.source ? sources[sale.source] : ""}</span>
      {sale.sentAt != null && sale.sentAt < p.start && <span>Отправлено до смены</span>}
    </div>
  );
  const detail = (entry: Moment) => (
    <div className="cExamine">
      {w && <WaitInfo w={w} t={t} p={p} c={c} change={change} select={select} />}
      {chosen === activeIx && <Proof m={entry.m} />}
      <div className="cExamTools">
        {entry.m.mine && !hide && <button onClick={() => evidence(t.key, entry.m.ref)}>Оригинал и правки</button>}
        {entry.m.mine && chosen !== activeIx && (
          <button onClick={() => reveal(activeIx)}>
            <Sparkles />
            Откуда текст
          </button>
        )}
        {!entry.m.before && (
          <button onClick={() => graph(entry)}>
            <Activity />
            На графике
          </button>
        )}
        <button onClick={() => reveal(-1)}>
          <ChevronUp />
          Свернуть
        </button>
      </div>
    </div>
  );
  return (
    <section className={classNames} aria-label="Переписка">
      <header className="cDialogHead">
        <button className="cIco cMobileBack" onClick={back} aria-label="К списку чатов">
          <Menu />
        </button>
        <div className="cThreadTitle">
          {hide ? (
            <strong>{fanLabel(t, true)}</strong>
          ) : (
            <button
              type="button"
              className="studioFan"
              onClick={() => details(t.key)}
              title="Траты, участники и карточка фана"
            >
              <strong>{fanLabel(t, false)}</strong>
              <ChevronDown size={14} />
            </button>
          )}
          <span>
            {t.page} · {platformWord(t.platform)}
            {t.net > 0 ? " · " + money(t.net) : ""}
          </span>
        </div>
        <div className="cDialogActions">
          <button
            title={hide ? "Показать текст" : "Скрыть текст для показа экрана"}
            className="cIco"
            onClick={() => setHide(!hide)}
            aria-label={hide ? "Показать сообщения" : "Скрыть текст"}
            aria-pressed={hide}
          >
            {hide ? <EyeOff /> : <Eye />}
          </button>
          <button
            title="Заметка о чате"
            className={"cIco" + (notes[key] ? " noted" : "")}
            onClick={onNote}
            aria-label="Заметка о чате"
            aria-expanded={draft != null && !hide}
          >
            <PenLine />
          </button>
          <i />
          <button
            className="cIco"
            onClick={() => step(-1)}
            title="Назад · K"
            disabled={selected <= 0}
            aria-label="Предыдущий чат"
          >
            <ChevronUp />
          </button>
          <span>
            {selected + 1} / {total}
          </span>
          <button
            className="cIco"
            onClick={() => step(1)}
            title="Далее · J"
            disabled={selected >= total - 1}
            aria-label="Следующий чат"
          >
            <ChevronDown />
          </button>
        </div>
      </header>
      {draft != null && !hide ? (
        <div className="cDraft">
          <textarea
            rows={2}
            ref={noteInput}
            maxLength={700}
            aria-label="Заметка к переписке до выхода из разбора"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="Что стоит обсудить при разборе…"
          />
          <div>
            <small>В этом окне до перезагрузки</small>
            <button onClick={() => setDraft(null)}>Отмена</button>
            <button
              className="cStrong"
              onClick={() => {
                write(key, draft.trim());
                setDraft(null);
                toast(draft.trim() ? "Заметка сохранена до выхода из смены" : "Заметка убрана");
              }}
            >
              Сохранить
            </button>
          </div>
        </div>
      ) : (
        notes[key] && (
          <button onClick={onNote} className="cMemo">
            <PenLine size={12} />
            {hide ? "Есть заметка" : notes[key]}
          </button>
        )
      )}
      <div className="cThreadStatus">
        <span>
          {foot ||
            [
              row.fan.length + " вх.",
              row.sent.length + " исх. без Hi",
              row.replies.length + " " + ruPlural(row.replies.length, "ответ", "ответа", "ответов"),
            ].join(" · ")}
        </span>
        {visible && <button onClick={() => setAll(!all)}>{all ? "К отрезку" : "Весь диалог"}</button>}
      </div>
      <div ref={wrap} className="cMessages" tabIndex={0} aria-label="Сообщения диалога" onScroll={scrolled}>
        {!list.length && (
          <div className="cNoMessages">
            {t.silent ? "Фан ждал до начала смены. Новых сообщений не было." : "Сообщений за смену нет."}
          </div>
        )}
        {drawn.from > 0 && (
          <button className="cExpand" onClick={() => (drawn.from > lo ? grow("above") : setAll(true))}>
            <ChevronUp />
            Ещё {drawn.from} выше
          </button>
        )}
        {list.slice(drawn.from - lo, drawn.to - lo).map((entry) => {
          const { ix, m } = entry,
            j = ix - lo,
            prev = list[j - 1]?.m;
          const payments = t.payments.filter((v) => (!prev || v.at > prev.at) && v.at <= m.at);
          const gap = prev && m.at - prev.at > 600000;
          const boundary = sel.span && (j === start || j === stop);
          const date = day(m.at) !== day(prev?.at ?? p.start);
          return (
            <Fragment key={ix}>
              {payments.map(payment)}
              {j === 0 && m.before && <div className="cDivider">Перед сменой · {day(m.at)}</div>}
              {ix === earlier && ix > 0 && !boundary && j > 0 && (
                <div className="cDivider">Начало смены · {formatTimeOfDay(p.start)}</div>
              )}
              {isWaiting && j === start && eventPause(row.during)}
              {sel.span && !isWaiting && j === start && j !== stop && (
                <div className="cDivider cBoundary">{formatTimeOfDay(from)} · Начало отрезка</div>
              )}
              {sel.span && !isWaiting && j === stop && <div className="cDivider">После {formatTimeOfDay(to)}</div>}
              {gap && !boundary && ix !== earlier && (
                <div className="cDivider">
                  {date && day(m.at) + " · "}
                  {secs((m.at - prev.at) / 1000)} без сообщений
                </div>
              )}
              <Bubble
                item={entry}
                s={s}
                p={p}
                sel={sel}
                hide={hide}
                active={ix === activeIx}
                q={q}
                examine={showInfo}
                onClick={() => click(ix)}
              >
                {ix === activeIx && detail(entry)}
              </Bubble>
            </Fragment>
          );
        })}
        {start < 0 && isWaiting && eventPause(row.during)}
        {drawn.to === hi && t.payments.filter((v) => !list.length || v.at > list[list.length - 1]!.m.at).map(payment)}
        {drawn.to < t.messages.length && (
          <button className="cExpand" onClick={() => (drawn.to < hi ? grow("below") : setAll(true))}>
            <ChevronDown />
            Дальше ещё {t.messages.length - drawn.to}
          </button>
        )}
      </div>
      <footer className="cThreadFooter">
        <button onClick={center}>
          <CornerUpLeft size={13} />К выбранному
        </button>
        <span>Только чтение · МСК</span>
        {selectedMessage && !selectedMessage.before && (
          <button onClick={() => graph({ thread: t, m: selectedMessage, ix: activeIx })}>
            <Activity size={13} />
            {formatTimeOfDay(selectedMessage.at)} на графике
          </button>
        )}
      </footer>
    </section>
  );
}
