import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import {
  ChevronDown,
  ArrowLeft,
  ArrowUpToLine,
  Repeat2,
  Search,
  X,
  Clock3,
  StickyNote,
  ArrowRight,
  Inbox,
} from "lucide-react";
import { MessagesSquare, ListOrdered, MessageCircle, SlidersHorizontal, Sparkles } from "@agency_hub_core/ui/icons";
import { formatTimeOfDay } from "@agency_hub_core/look/format";
import type { Pulse, Shift } from "./types";
import { useWorkspace } from "./Workspace";
import { atSecond, edgeClock, money, secs } from "@/shared/format";
import {
  bounds,
  type Conversations,
  type Filter,
  type Selection,
  type Moment,
  type Row,
  activityPart,
  waitingWindow,
  parts,
  partNames,
  partHelp,
  tempoParts,
  tempoChange,
  type Thread,
  fanLabel,
  answerOrder,
  badgeTone,
  binNames,
  bucketOf,
  focused,
  opensAt,
  indexed,
  isSend,
  labels,
  matchesText,
  medianPair,
  minuteOf,
  sortedRows,
  threadNote,
  filters,
} from "./conversation";
import { Scope, AnswerStrip, type IntervalDetail, type Update } from "./Scope";
import { Transcript, Highlight, sender, fallback } from "./Transcript";
import { ROWS_WHOLE, rowSpans } from "./listWindow";
import type { Reading } from "./pinned";
type Props = {
  p: Pulse;
  s: Shift;
  c: Conversations;
  sel: Selection;
  change: Update;
  width: number;
  locked?: boolean;
  tracking?: boolean;
  graph: (m?: Moment) => void;
  reading?: RefObject<Reading | null> | undefined;
};
/** `ix` — the message the row shows, `opens` — the one its chat opens at. */
type ListItem = { row: Row; ix: number; opens: number; event?: Moment; order?: number };
const help: Record<Filter, string> = {
  all: "Чаты с сообщениями или ожиданием ответа в выбранное время.",
  look: "До 12 чатов с поводом для разбора и до двух обычных диалогов для сравнения. Подборка Hub за смену.",
  paid: "Платные предложения, покупки и чаевые в переписке.",
  waited: "В этом отрезке фан ждал ответа. Полное ожидание в смене превысило 10 минут.",
  unanswered: "Фан писал в эту смену и к её концу или к текущему моменту остался без ответа.",
  queue: "Кто ждал ответа в середине последней минуты отрезка. Тихие ожидания из прошлой смены исключены.",
  pace: "Личные исходящие без Hi и рассылок, которые вошли в темп.",
  median: "Только ответы в расчёте медианы. Выберите столбик, чтобы увидеть исходное сообщение.",
  raw: "Тексты ИИ, отправленные без редактирования.",
  repeat: "Этот же текст отправляли и в другие чаты.",
  saved: "Заметки к перепискам до выхода из разбора.",
  handover: "Диалоги, в которых ожидание началось ещё до работы на странице.",
  abandoned:
    "PPV не купили, до конца работы на странице был как минимум час, а за предложением не последовало личное сообщение.",
};
function Reason({ row, show, span, ix, p }: { row: Row; show: Filter; span: Selection["span"]; ix: number; p: Pulse }) {
  const { t, late, longest, queue, during } = row;
  const m = t.messages[ix];
  const { to } = bounds(p, span);
  const note = t.reasons.find((r) => r.strong || r.kind === "sample");
  if (show === "queue" && queue)
    return (
      <span className="cAmber">
        Ждал{" "}
        {secs(
          Math.max(0, (Math.min(p.end - 1, p.start + ((span?.[1] ?? p.points.length) - 0.5) * 60000) - queue.from) / 1000),
        )}
      </span>
    );
  if (!row.events.length && during && span)
    return (
      <span className="cAmber">
        <Clock3 />
        Ждёт с {formatTimeOfDay(during.from)}
      </span>
    );
  if (show === "waited" && longest) return <span className="cAmber">Ожидание {secs(longest.seconds)}</span>;
  if (show === "abandoned") return <span className="cAmber">Без касания</span>;
  if (show === "handover") return <span>С прошлой смены</span>;
  if (show === "repeat" && m?.repeats)
    return (
      <span>
        <Repeat2 />
        {m.repeats + 1} чатов
      </span>
    );
  if (show === "paid" && t.net > 0) return <span className="cPositive">{money(t.net)} за смену</span>;
  if (show === "raw")
    return (
      <span className="cAI">
        <Sparkles />
        Без правки
      </span>
    );
  if (show === "look" && note?.kind === "sample") return <span>Для сравнения</span>;
  if (show === "pace") return <span>{row.sent.length} исх.</span>;
  if (show === "unanswered" || (late && late.to <= to))
    return (
      <span className={t.noNeed || t.late ? "" : "cNegative"}>
        {t.noNeed ? "Короткий ответ" : t.late ? "В конце смены" : p.ongoing ? "Ещё ждёт" : "Без ответа"}
        {late ? " · " + secs(late.seconds) : ""}
      </span>
    );
  if (m?.reply != null)
    return (
      <span className={m.tail ? "" : m.reply > 600 ? "cNegative" : m.reply > 300 ? "cAmber" : ""}>
        {m.tail ? "С прошлой · " : "Ответ за "}
        {secs(m.reply)}
      </span>
    );
  if (t.net > 0 && !span) return <span className="cPositive">{money(t.net)} за смену</span>;
  if (t.silent) return <span>До смены</span>;
  if (t.kind === "colleague") return <span>У коллеги</span>;
  if (note?.kind === "ai") return <span className="cAI">ИИ без правки</span>;
  if (note?.kind === "repeat") return <span>Повтор</span>;
  return (
    <span>
      {row.fan.length} вх. · {row.sent.length} исх.
    </span>
  );
}
function ListEntry({
  item,
  selected,
  onPick,
  sel,
  p,
  s,
  q,
  hide,
  saved,
  central,
}: {
  item: ListItem;
  selected: boolean;
  onPick: () => void;
  sel: Selection;
  p: Pulse;
  s: Shift;
  q: string;
  hide: boolean;
  saved: boolean;
  central: boolean;
}) {
  const { row, ix, event, order } = item,
    { t } = row;
  const m = t.messages[ix],
    at = m?.at ?? row.payment?.at ?? row.during?.from;
  const timing = event || sel.show === "median";
  const noReply = sel.span && !row.events.length && row.during;
  return (
    <button
      className={"cListRow" + (timing ? " cFeedRow" : "")}
      tabIndex={selected ? 0 : -1}
      aria-current={selected ? "true" : undefined}
      onClick={onPick}
      data-focus={selected || undefined}
    >
      {timing ? (
        <span className={"cFeedTime" + (central ? " cCenterTime" : "")}>
          {at != null && atSecond(at)}
          <small>{order ? "№ " + order : m ? sender(m, s) : ""}</small>
        </span>
      ) : (
        <span className={"cDisc " + badgeTone(t.id)}>{String(t.id).padStart(2, "0")}</span>
      )}
      <span className="cListText">
        <span>
          <b>{fanLabel(t, hide)}</b>
          {saved && <StickyNote size={12} />}
          <span>{t.page}</span>
          {!timing && at != null && <time>{formatTimeOfDay(at)}</time>}
        </span>
        <em>
          {noReply ? (
            "Без сообщений в отрезке"
          ) : hide ? (
            "Текст скрыт"
          ) : m ? (
            <>
              <span>{timing ? "" : sender(m, s) + " · "}</span>
              <Highlight text={m.text || fallback(m)} q={q} />
            </>
          ) : t.silent ? (
            "Фан не возвращался"
          ) : (
            "Нет текста"
          )}
        </em>
        {(!timing || sel.show === "median") && (
          <small>
            <Reason row={row} show={sel.show} p={p} ix={ix} span={sel.span} />
            {central && <span className="cAI">В центре</span>}
          </small>
        )}
      </span>
    </button>
  );
}
/**
 * The list of the desk. A long one keeps in the page only the rows around the visible ones and the selected one
 * (`rowSpans`): the rows are of one height, so the space of the rest is exact and the scroll stays where it was. It
 * holds its own scroll state: the desk is not drawn anew while the list moves.
 */
function ThreadList({ items, index, tracking, place, label, entry, reading, children }: {
  items: ListItem[];
  /** The selected row. */
  index: number;
  tracking: boolean;
  /** Whatever changes the list as a whole: the selected row is brought into view again. */
  place: readonly unknown[];
  label: string;
  entry: (item: ListItem, at: number) => ReactNode;
  reading?: RefObject<Reading | null> | undefined;
  children?: ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ top: 0, height: 800, row: 0 });
  // The row that held the focus may leave the page together with the choice (it was scrolled away): the browser then
  // drops the focus to the body, and the list must still hand it to the new row.
  const held = useRef(false);
  // Taken over from the summary, the list stands where it stood there; in a long one that takes the rows' height first.
  const taken = useRef<Reading | null>(null);
  useLayoutEffect(() => {
    taken.current = reading?.current ?? null;
    if (taken.current?.focus === "list") held.current = true;
  }, [reading]);
  // While a pointer is held, paint just the neighbourhood visible in the list.
  // Counts, search, ordering and the median always use the entire selection.
  const sample = tracking && items.length > 88;
  const firstItem = sample ? Math.max(0, index - 18) : 0;
  const long = !sample && items.length > ROWS_WHOLE;
  const spans = sample
    ? [{ from: firstItem, to: Math.min(items.length, index + 32) }]
    : rowSpans({ count: items.length, selected: index, ...view });
  const scrolled = () => {
    const top = box.current?.scrollTop ?? 0;
    // The overscan covers small movements. Scrolling needs no geometry reads from individual rows.
    setView((was) => top !== was.top && (top === 0 || Math.abs(top - was.top) >= Math.max(was.row, 40) * 4)
      ? { ...was, top } : was);
  };
  useLayoutEffect(() => {
    const el = box.current;
    if (!long || !el) return;
    // The selected row stays mounted even when it scrolls offscreen. Its height follows mode and font changes.
    const selected = el.querySelector<HTMLElement>("[data-focus]");
    const measure = () => {
      const row = selected?.getBoundingClientRect().height ?? 0;
      const height = el.clientHeight;
      setView((was) => height === was.height && Math.abs(row - was.row) < 0.5 ? was : { ...was, height, row });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    if (selected) observer.observe(selected);
    return () => observer.disconnect();
  }, [long, index, items]);
  useLayoutEffect(() => {
    const el = box.current,
      entry = el?.querySelector<HTMLElement>("[data-focus]");
    if (!el || !entry) return;
    const active = document.activeElement;
    if (entry !== active && (el.contains(active) || (held.current && active === document.body))) entry.focus({ preventScroll: true });
    const frame = el.getBoundingClientRect(),
      target = entry.getBoundingClientRect();
    if (taken.current) {
      const { list, row } = taken.current;
      if (row === null) el.scrollTop = list;
      else el.scrollTop += target.top - row;
      if (!long || view.row > 0) taken.current = null;
    } else if (index === 0) el.scrollTop = 0;
    else if (target.top < frame.top || target.bottom > frame.bottom)
      el.scrollTop += target.top - frame.top - (frame.height - target.height) / 2;
    // The rows around it are drawn before the paint, not on the scroll event after it.
    if (long) scrolled();
  }, [index, sample, view.row, ...place]);
  const space = (rows: number, key: string) => long && rows > 0 && <div key={key} aria-hidden style={{ height: rows * view.row }} />;
  return (
    <div
      ref={box}
      className="cThreadList"
      aria-label={label}
      onScroll={long ? scrolled : undefined}
      onFocus={() => { held.current = true; }}
      onBlur={() => { held.current = false; }}
    >
      {spans.flatMap(({ from, to }, i) => [
        space(from - (spans[i - 1]?.to ?? 0), "space-" + i),
        ...items.slice(from, to).map((item, at) => entry(item, from + at)),
      ])}
      {space(items.length - (spans.at(-1)?.to ?? 0), "space-end")}
      {children}
    </div>
  );
}
export function Desk({ p, s, c, sel, change, width, graph, locked = false, tracking = false, reading }: Props) {
  const { notes } = useWorkspace();
  const { show } = sel;
  // Changing the selected message also reparses the address. Keep the same interval for the heavy reads.
  const from = sel.span?.[0], to = sel.span?.[1];
  const span = useMemo<Selection["span"]>(() => from === undefined || to === undefined ? null : [from, to], [from, to]);
  const [query, search] = useState(() => new URLSearchParams(location.search).get("q") ?? "");
  const [detail, setDetail] = useState<IntervalDetail>("summary");
  const chatOnly = locked && !!span && detail === "chat";
  const [drafts, writeDraft] = useState<Record<number, string>>({});

  const { hideMessages: hide = false, setHideMessages: conceal } = useWorkspace();
  const [mobile, open] = useState(!!(span || sel.chat || show !== "all"));
  const needle = query.trim().toLocaleLowerCase();
  const qref = useRef<HTMLInputElement>(null);
  const clockButton = useRef<HTMLButtonElement>(null);
  const parent = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (reading?.current?.focus === "search") qref.current?.focus({ preventScroll: true });
  }, [reading]);
  const [filterSlots, setFilterSlots] = useState(6);
  useLayoutEffect(() => {
    const desk = parent.current;
    if (!desk) return;
    // The Workboard rail can change width without resizing the window.
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      const { width } = entry.contentRect;
      setFilterSlots(width < 445 ? 2 : width < 640 ? 3 : width < 740 ? 4 : width < 890 ? 5 : 6);
    });
    observer.observe(desk);
    return () => observer.disconnect();
  }, []);
  const page = sel.page == null ? undefined : p.pages[sel.page]?.pageLabel;
  const rows = useMemo(() => indexed(c.threads, p, span, notes), [c.threads, p, span, notes]);
  const { base, matches, counts } = useMemo(() => {
    const names = new Set<number>();
    const matches = (e: Moment) => !needle || names.has(e.thread.id) || matchesText(e.m.text, needle);
    const counts = Object.fromEntries(filters.map((f) => [f, 0])) as Record<Filter, number>;
    const base: Row[] = [];
    for (const row of rows) {
      const t = row.t;
      if (page && page !== t.page) continue;
      if (needle) {
        const name = fanLabel(t, hide) + " " + (hide ? "" : (t.username ?? "")) + " " + t.page;
        if (matchesText(name, needle)) names.add(t.id);
        else if (!row.events.some(matches)) continue;
      }
      base.push(row);
      for (const f of filters) if (f !== "median" && row.matches[f]) counts[f]++;
      if (!needle || names.has(t.id)) counts.median += row.replies.length;
      else for (const e of row.replies) if (matches(e)) counts.median++;
    }
    return { base, matches, counts };
  }, [rows, page, needle, hide]);
  const byTime = show !== "median" && !!sel.feed;
  const trail = useRef<Array<{ sel: Selection; q: string }>>([]);
  const duringId = sel.during?.[0], duringIndex = sel.during?.[1];
  const wait = useMemo(() => duringId === undefined || duringIndex === undefined ? null :
    waitingWindow({ during: [duringId, duringIndex], feed: byTime, show, span }, c, p),
  [duringId, duringIndex, byTime, show, span, c, p]);

  const mix = useMemo(() => tempoParts(c, p, span), [c, p, span]);
  const [comparison, setComparison] = useState<{
    source: Selection;
    query: string;
    at: [number, number];
    reading: boolean;
  }>();
  const backTo = comparison && span && span[0] === comparison.at[0] && span[1] === comparison.at[1] ? comparison : undefined;
  const part = show === "pace" ? sel.part : undefined;
  // The median tab alone needs the sorted answers. Searching or narrowing a bin preserves this order.
  const allAnswers = useMemo(() => show === "median" ? answerOrder(rows) : [], [show, rows]);
  const answers = useMemo(() => allAnswers.filter((e) => (!page || page === e.thread.page) && matches(e)
    && (sel.bin == null || bucketOf(e.m.reply!) === sel.bin)), [allAnswers, page, matches, sel.bin]);
  const items = useMemo<ListItem[]>(() => {
    if (show === "median") {
      const byThread = new Map(base.map((r) => [r.t.id, r]));
      return answers.map((e, i) => ({ row: byThread.get(e.thread.id)!, ix: e.ix, opens: e.ix, event: e, order: i + 1 }));
    }
    const partMatch = (e: Moment) => !part || activityPart(e) === part;
    const ranked = sortedRows(base, show).filter((r) => !part || r.sent.some(partMatch));
    if (byTime) {
      const concurrent = (e: Moment) => !wait || (e.thread.id !== wait.t.id && e.m.at >= wait.from && e.m.at < wait.to);
      return ranked.flatMap((row) => row.events
        .filter((e) => concurrent(e) && matches(e) && (show !== "pace" || (isSend(e.m) && partMatch(e))))
        .map((e) => ({ row, ix: e.ix, opens: e.ix, event: e })))
        .sort((a, b) => a.event.m.at - b.event.m.at);
    }
    return ranked.map((row) => {
      const hit = part ? row.sent.find(partMatch) : needle && row.events.find((e) => matchesText(e.m.text, needle));
      return { row, ix: hit ? hit.ix : focused(row, show), opens: hit ? hit.ix : opensAt(row, show, span) };
    });
  }, [show, span, base, part, byTime, answers, wait, matches, needle]);
  const pair = medianPair(answers.length);
  let index = items.findIndex((v) => v.row.t.id === sel.chat && (!v.event || v.ix === sel.msg));
  if (index < 0) index = items.findIndex((v) => v.row.t.id === sel.chat);
  if (index < 0) index = show === "median" ? (pair[0] ?? 0) : 0;
  const item = items[index];
  const active = item?.row.t;
  const currentIx =
    active && active.id === sel.chat && sel.msg != null && active.messages[sel.msg] ? sel.msg : (item?.opens ?? -1);
  const current = active?.messages[currentIx],
    selected = active && current ? { m: current, thread: active, ix: currentIx } : undefined;
  const where = current && !current.before ? minuteOf(p, current.at) : undefined;
  const focus = (thread: Thread, ix: number) => {
    open(true);
    change({ ...sel, chat: thread.id, msg: ix });
  };
  const pick = (at: number) => {
    const entry = items[at];
    if (entry) focus(entry.row.t, entry.opens);
  };
  const next = (d: number) => pick(index + d);
  const openParallel = (v: Selection) => {
    if (v.during) {
      trail.current.push({ sel: { ...sel, chat: active?.id, msg: currentIx }, q: query });
      search("");
      open(false);
    }
    change(v);
  };
  const compareSlice = () => {
    if (backTo) {
      change(backTo.source);
      search(backTo.query);
      open(backTo.reading);
      setComparison(undefined);
    } else if (mix.prior && span) {
      setComparison({ source: { ...sel, chat: active?.id, msg: currentIx }, query, at: mix.prior, reading: mobile });
      search("");
      open(false);
      change({ span: mix.prior, show, feed: byTime, part, page: sel.page, bin: sel.bin });
    }
  };
  const goBack = () => {
    if (!wait) return;
    const to = trail.current.pop();
    search(to?.q ?? "");
    change(to?.sel ?? { span: sel.span, show: "all", chat: wait.t.id, msg: Math.max(0, wait.ix) });
    open(true);
  };
  const setFilter = (f: Filter) => {
    open(true);
    change({ span, show: show === f && f !== "all" ? "all" : f, page: sel.page });
  };
  const clean = () => {
    search("");
    change({ span, show: "all" });
    open(false);
  };
  const showFeed = (feed: boolean) => {
    open(false);
    change({ ...sel, show: show === "median" ? "all" : show, bin: undefined, feed, chat: active?.id, msg: currentIx });
  };
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (
        e.defaultPrevented ||
        e.metaKey ||
        e.ctrlKey ||
        e.altKey ||
        document.querySelector('dialog[open],[role="dialog"][aria-modal="true"]')
      )
        return;
      const target = e.target as Element;
      if (target.closest?.("input,textarea,select,[contenteditable=true]")) return;
      // A slider keeps its own keys (arrows, Home, End, Enter, Escape); the letters step through the chats from it too.
      if (e.key.length > 1 && target.closest?.("[role=slider]")) return;
      const rect = parent.current?.getBoundingClientRect();
      if (!rect || rect.top > innerHeight * 0.65 || rect.bottom < innerHeight * 0.3) return;
      if (e.key === "/" || e.key === "?") {
        e.preventDefault();
        open(false);
        qref.current?.focus();
        return;
      }
      if (e.key === "Escape") {
        if (mobile && window.matchMedia("(max-width: 760px)").matches) open(false);
        else if (needle) search("");
        else if (wait) goBack();
        else if (span && detail !== "summary") setDetail("summary");
        else if (span) change({ show: "all", span: null });
        return;
      }
      const arrow = target.closest?.(".cThreadList") || target === document.body;
      if (arrow && (e.key === "Home" || e.key === "End") && target !== document.body) {
        e.preventDefault();
        pick(e.key === "Home" ? 0 : items.length - 1);
        return;
      }
      const down = ["j", "о"].includes(e.key.toLowerCase()) || (arrow && e.key === "ArrowDown");
      const up = ["k", "л"].includes(e.key.toLowerCase()) || (arrow && e.key === "ArrowUp");
      if (down || up) {
        e.preventDefault();
        next(down ? 1 : -1);
      }
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  });
  const shortcuts: Filter[] = span
    ? ["all", "median", "waited", "unanswered", "paid"]
    : ["all", "look", "median", "unanswered", "waited", "paid"];
  const main: Filter[] = filterSlots === 2 ? ["all", "unanswered"] : shortcuts.slice(0, filterSlots);
  if (!main.includes(show)) {
    if (main.length >= filterSlots) main.pop();
    main.splice(1, 0, show);
  }
  const extra = filters.filter((f) => !main.includes(f));
  const atEnd = formatTimeOfDay(p.start + ((span?.[1] ?? p.points.length) - 1) * 60000);
  const filterLabel = (f: Filter) => {
    if (f === "all" && span && (filterSlots > 2 || show === "all")) return "Все чаты";
    return f === "queue" ? "Ждали в " + atEnd : labels[f];
  };
  const notesExist = useMemo(() => c.threads.some((t) => !!notes[threadNote(p.id, t.id)]), [c.threads, notes, p.id]);
  const defaultLabel = part ? partNames[part] : show === "all" ? (span ? "Чаты в отрезке" : "Все чаты") : labels[show];
  const suggestion = show !== "all" || sel.page != null || needle || byTime;
  const selectedTime = wait
    ? atSecond(wait.from) + "–" + atSecond(wait.to)
    : span
      ? formatTimeOfDay(bounds(p, span).from) + "–" + edgeClock(bounds(p, span).to)
      : "вся смена";
  return (
    <section
      ref={parent}
      className={"ui-card cDesk" + (mobile && active ? " cReading" : "")}
      aria-label="Чаты и сообщения смены"
    >
      {wait ? (
        <div className="cParallel">
          <button className="cReturn" onClick={goBack} title="Вернуться к исходному диалогу">
            <ArrowLeft size={16} />К {wait.w.by === null ? "ожиданию" : "ответу"}
          </button>
          <div>
            <b>
              Пока {fanLabel(wait.t, hide)} ждал · {secs(wait.w.seconds)}
            </b>
            <small>
              {selectedTime} · {wait.t.page}
            </small>
          </div>
          <span>
            В других чатах · <b>{wait.work.sent}</b> исх. без Hi · <b>{wait.work.fan}</b> вх.
          </span>
          {!locked && (
            <button className="cTextButton" onClick={() => graph()}>
              <ArrowUpToLine size={14} />К графику
            </button>
          )}
        </div>
      ) : (
        <>
          <Scope
            clockButton={clockButton}
            listFiltered={!!(page || needle)}
            detail={detail}
            setDetail={setDetail}
            s={s}
            p={p}
            c={c}
            sel={sel}
            change={(selection) => {
              if (!selection.span) setDetail("summary");
              change(selection);
            }}
            width={width}
            graph={() => graph()}
            where={where}
            locked={locked}
            liveCount={
              tracking
                ? {
                    chats: new Set(items.map((x) => x.row.t.id)).size,
                    shown: items.length,
                    mode: show === "median" ? "ответов" : byTime ? "сообщений" : "",
                  }
                : undefined
            }
            paceNote={show === "all" || show === "pace" ? tempoChange(mix) : ""}
            onCompare={compareSlice}
            returnTo={backTo?.source.span}
          />
          {!chatOnly && (show === "pace" || (span && detail !== "summary" && show === "all")) && (
            <div className="cSourceRow" aria-label="Из чего сложился темп">
              <div>
                <b>Исходящие</b>
                <small>{mix.before ? "Было → стало" : "Без Hi и рассылок"}</small>
              </div>
              {parts
                .filter((k) => k !== "tail" || mix.now.tail || mix.before?.tail)
                .map((k) => (
                  <button
                    key={k}
                    title={partHelp[k]}
                    aria-pressed={part === k}
                    disabled={!mix.now[k] && part !== k}
                    onClick={() => {
                      search("");
                      if (k === part) change({ show: "all", span });
                      else change({ span, show: "pace", feed: true, part: k });
                      open(false);
                    }}
                  >
                    <span>
                      <i data-part={k} />
                      {partNames[k]}
                    </span>
                    <b>
                      {mix.before && <small>{mix.before[k]} → </small>}
                      {mix.now[k]}
                    </b>
                  </button>
                ))}
            </div>
          )}
          <div className="cFilters">
            <div className="cFacets">
              {main.map((f) => (
                <button key={f} title={help[f]} aria-pressed={show === f} onClick={() => setFilter(f)}>
                  <span>{filterLabel(f)}</span>
                  <b>{counts[f]}</b>
                </button>
              ))}
              <label className="cMore">
                <SlidersHorizontal size={13} />
                <span>Ещё</span>
                <ChevronDown size={12} />
                <select
                  aria-label="Дополнительные фильтры"
                  value=""
                  onChange={(e) => {
                    if (e.target.value) setFilter(e.target.value as Filter);
                  }}
                >
                  <option value="" disabled>
                    Другие группы
                  </option>
                  {extra.map((f) => (
                    <option key={f} value={f}>
                      {filterLabel(f)} · {counts[f]}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <div className="cMode">
              <button
                aria-label="Список переписок"
                title="Список переписок"
                aria-pressed={!byTime && show !== "median"}
                onClick={() => showFeed(false)}
              >
                <MessagesSquare />
                Чаты
              </button>
              <button
                aria-label="Лента сообщений"
                title="Все сообщения по порядку"
                aria-pressed={!!byTime}
                onClick={() => showFeed(true)}
              >
                <ListOrdered />
                Лента
              </button>
            </div>
          </div>
          {show === "median" && (
            <AnswerStrip
              p={p}
              all={allAnswers.length}
              answers={answers}
              choose={(a) => focus(a.thread, a.ix)}
              selected={selected}
            />
          )}
        </>
      )}
      <div className="cLayout">
        <aside className="cRoster" aria-label="Список диалогов">
          <div className="cRosterTools">
            <label className="cSearch">
              <Search size={15} />
              <input
                ref={qref}
                aria-label="Найти сообщение"
                value={query}
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    e.preventDefault();
                    search("");
                  }
                  if (e.key === "Enter" && item) pick(index);
                }}
                onChange={(e) => {
                  search(e.target.value);
                  if (sel.chat) change({ ...sel, chat: undefined, msg: undefined });
                }}
                placeholder="Найти сообщение"
              />
              {query ? (
                <button
                  aria-label="Очистить поиск"
                  onClick={() => {
                    search("");
                    qref.current?.focus();
                  }}
                >
                  <X size={14} />
                </button>
              ) : (
                <kbd>/</kbd>
              )}
            </label>
            <label className="cSelect">
              {page ?? "Страницы"}
              <ChevronDown size={13} />
              <select
                aria-label="Страница диалога"
                value={sel.page ?? ""}
                onChange={(e) =>
                  change({
                    ...sel,
                    page: e.target.value === "" ? undefined : Number(e.target.value),
                    chat: undefined,
                    msg: undefined,
                  })
                }
              >
                <option value="">Все страницы</option>
                {p.pages.map((v, i) => (
                  <option value={i} key={v.pageLabel}>
                    {v.pageLabel}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="cListContext">
            <span title={help[show]}>
              {sel.bin != null ? binNames[sel.bin] : byTime ? "По времени" : defaultLabel} · {items.length}
            </span>
            {needle || sel.page != null || sel.bin != null ? (
              <button
                onClick={() => {
                  if (wait) {
                    search("");
                    change({ ...sel, page: undefined });
                  } else clean();
                }}
              >
                Сбросить <X size={11} />
              </button>
            ) : notesExist ? (
              <button onClick={() => setFilter("saved")}>
                <StickyNote size={12} />
                {counts.saved}
              </button>
            ) : (
              <small>↑ ↓ · J K</small>
            )}
          </div>
          <ThreadList
            items={items}
            index={index}
            tracking={tracking}
            place={[mobile, show, byTime, needle, span, detail]}
            label={byTime ? "Сообщения по времени" : "Чаты смены"}
            reading={reading}
            entry={(entry, at) => (
              <ListEntry
                item={entry}
                key={entry.row.t.id + "-" + entry.ix}
                selected={at === index}
                onPick={() => pick(at)}
                sel={sel}
                p={p}
                s={s}
                q={query}
                hide={hide}
                saved={!!notes[threadNote(s.id, entry.row.t.id)]}
                central={pair.includes(at)}
              />
            )}
          >
            {!items.length && (
              <div className="cNothing">
                <Inbox />
                <b>{query ? "Совпадений нет" : byTime ? "Здесь никто не писал" : "Нет подходящих чатов"}</b>
                <span>
                  {wait
                    ? "Показаны только другие чаты с сообщениями за время ожидания."
                    : query || page
                      ? "Попробуйте убрать поиск или фильтр страницы."
                      : show === "median"
                        ? sel.bin != null
                          ? "В этой группе нет ответов. Выберите другую длительность или покажите все чаты."
                          : "За это время не было ответов для расчёта медианы."
                        : byTime
                          ? "В списке чатов видны и те, кто в это время ждал."
                          : help[show]}
                </span>
                {wait ? (
                  <button onClick={goBack}>Вернуться в диалог</button>
                ) : suggestion ? (
                  <button onClick={clean}>
                    Все чаты за {span ? selectedTime : "смену"}
                    <ArrowRight size={14} />
                  </button>
                ) : (
                  <button onClick={() => change({ span: null, show: "all" })}>Вся смена</button>
                )}
              </div>
            )}
          </ThreadList>
        </aside>
        {active ? (
          <Transcript
            key={active.id}
            c={c}
            p={p}
            s={s}
            row={item.row}
            sel={sel}
            change={openParallel}
            activeIx={currentIx}
            draft={drafts[active.id] ?? null}
            setDraft={(value) =>
              writeDraft((prev) => {
                const next = { ...prev };
                if (value == null) delete next[active.id];
                else next[active.id] = value;
                return next;
              })
            }
            select={(ix) => focus(active, ix)}
            graph={(message) => {
              if (chatOnly) setDetail("summary");
              graph(message);
            }}
            q={query}
            hide={hide}
            setHide={conceal}
            mobile={mobile}
            back={() => open(false)}
            total={items.length}
            selected={index}
            step={next}
            reading={reading}
          />
        ) : (
          <div className="cNothing cNoDialog">
            <MessageCircle />
            <strong>{wait ? "Других сообщений за время ожидания нет" : "Переписок для этого выбора нет"}</strong>
            <span>
              {selectedTime} · {labels[show]}
            </span>
            {span && !wait && <button onClick={() => clockButton.current?.click()}>Изменить отрезок</button>}
          </div>
        )}
      </div>
    </section>
  );
}
