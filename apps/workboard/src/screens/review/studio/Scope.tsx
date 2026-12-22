import { useRef, useState, useSyncExternalStore, type RefObject } from "react";
import {
  ArrowUp,
  ArrowLeftRight,
  Undo2,
  ArrowDown,
  ArrowUpToLine,
  ChevronLeft,
  ChevronDown,
  ChevronUp,
  ChevronRight,
  X,
  Table2,
  ListFilter,
  MousePointer2,
  Minus,
  MoveHorizontal,
  ChevronsDownUp,
  ChevronsUpDown,
  Link2,
  Check,
} from "lucide-react";
import type { Pulse, Shift } from "./types";
import { windowStats, type Range } from "./Timeline";
import { useWorkspace } from "./Workspace";
import { clock, edgeClock, fmt, money, plural, secs, exactTime } from "@/studio/format";
import { SaveInterval } from "./IntervalCard";
import {
  type Conversations,
  portions,
  type Selection,
  type Filter,
  type Moment,
  medianPair,
  minuteOf,
} from "./conversation";
export type Update = (v: Selection) => void;
export type IntervalDetail = "summary" | "details" | "minutes" | "chat";
const shortWindow = "(max-width: 760px) and (max-height: 740px), (max-height: 600px)";
function subscribeToHeight(refresh: () => void) {
  const media = window.matchMedia(shortWindow);
  media.addEventListener("change", refresh);
  return () => media.removeEventListener("change", refresh);
}
const prefersReading = () => window.matchMedia(shortWindow).matches;
type Args = {
  clockButton: RefObject<HTMLButtonElement | null>;
  listFiltered: boolean;
  detail: IntervalDetail;
  setDetail: (value: IntervalDetail) => void;
  p: Pulse;
  s: Shift;
  c: Conversations;
  sel: Selection;
  change: Update;
  graph: () => void;
  width: number;
  where?: number;
  locked?: boolean;
  liveCount?: { chats: number; shown: number; mode: string };
  paceNote: string;
  onCompare: () => void;
  returnTo?: Range;
};
function Against({
  now,
  prior,
  format,
  invert,
  neutral,
}: {
  now: number | null | undefined;
  prior: number | null | undefined;
  format: (n: number) => string;
  invert?: boolean;
  neutral?: boolean;
}) {
  if (now == null || prior == null) return <span className="cQuiet">Нет сравнения</span>;
  const v = now - prior;
  if (Math.abs(v) < 0.00001)
    return (
      <span className="cQuiet">
        <Minus /> Без изменений
      </span>
    );
  return (
    <span className={neutral ? "cQuiet" : (invert ? v < 0 : v > 0) ? "cPositive" : "cNegative"}>
      {v > 0 ? <ArrowUp /> : <ArrowDown />}
      {format(Math.abs(v))}
    </span>
  );
}
function LinkButton() {
  const [copied, mark] = useState(false),
    { toast } = useWorkspace();
  return (
    <button
      className="cIco"
      title="Скопировать ссылку без текста переписки"
      aria-label="Скопировать ссылку"
      onClick={async () => {
        try {
          const url = new URL(location.href);
          url.searchParams.set("review", "chats");
          url.hash = "";
          await navigator.clipboard.writeText(url.href);
          mark(true);
          setTimeout(() => mark(false), 1700);
          toast("Ссылка скопирована. Доступна тем, кто видит смену");
        } catch {
          toast("Ссылку можно скопировать из адресной строки");
        }
      }}
    >
      {copied ? <Check /> : <Link2 />}
    </button>
  );
}
export function spanFromClock(p: Pulse, begin: string, finish: string): Range {
  const at = (s: string) => {
    const a = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(s);
    return a ? Number(a[1]) * 60 + Number(a[2]) : null;
  };
  const start = at(begin),
    end = at(finish),
    zero = at(clock(p.start));
  if (zero == null || start == null || end == null) return null;
  const a = (start - zero + 1440) % 1440;
  let b = (end - zero + 1440) % 1440;
  if (b <= a) b += 1440;
  return b > a && a < p.points.length && b <= p.points.length ? [a, b] : null;
}
function ClockEditor({ p, sel, change, clockButton }: Pick<Args, "p" | "sel" | "change" | "clockButton">) {
  const ref = useRef<HTMLDialogElement>(null);
  const [start, begin] = useState(""),
    [end, finish] = useState("");
  const span = spanFromClock(p, start, end);
  const a = sel.span?.[0] ?? 0,
    b = sel.span?.[1] ?? p.points.length;
  const from = clock(p.start + a * 60000),
    to = clock(p.start + b * 60000),
    until = edgeClock(Math.min(p.end, p.start + b * 60000));
  const preset = (size: number) => {
    const left = Math.max(0, Math.min(p.points.length - size, sel.span ? Math.round((a + b - size) / 2) : 0));
    begin(clock(p.start + left * 60000));
    finish(clock(p.start + (left + size) * 60000));
  };
  const apply = () => {
    if (span) {
      change({ ...sel, span, chat: undefined, msg: undefined, during: undefined });
      ref.current?.close();
    }
  };
  return (
    <>
      <button
        ref={clockButton}
        className="cClockTitle"
        title="Задать начало и конец отрезка"
        aria-label="Выбрать точное время"
        onClick={() => {
          begin(from);
          finish(to);
          ref.current?.showModal();
        }}
      >
        {sel.span ? from + "–" + until : "Переписки"}
        <ChevronDown size={13} />
      </button>
      <dialog
        className="cEditor"
        aria-label="Выделить время"
        ref={ref}
        onClick={(e) => {
          if (e.target === ref.current) ref.current.close();
        }}
      >
        <div>
          <header>
            <h2>Выделить время</h2>
            <button className="cIco" onClick={() => ref.current?.close()} aria-label="Закрыть выбор времени">
              <X />
            </button>
          </header>
          <p>
            {p.ongoing ? "Снимок смены" : "Смена"} с {clock(p.start)} до {edgeClock(p.end)} МСК
          </p>
          <div className="cClockInput">
            <label>
              Начало
              <input
                type="time"
                required
                value={start}
                aria-label="Начало отрезка"
                onChange={(e) => begin(e.target.value)}
              />
            </label>
            <label>
              Конец
              <input type="time" required value={end} aria-label="Конец отрезка" onChange={(e) => finish(e.target.value)} />
            </label>
          </div>
          <div className="cPresets">
            {[5, 10, 20, 30, 60].map((size) => (
              <button
                key={size}
                disabled={p.points.length < size}
                aria-pressed={span != null && span[1] - span[0] === size}
                onClick={() => preset(size)}
              >
                {size} мин
              </button>
            ))}
          </div>
          <p aria-live="polite">
            {span
              ? p.start + span[1] * 60000 > p.end
                ? "Последняя минута неполная. Данные до " + edgeClock(p.end)
                : span[1] - span[0] + " мин · конец отрезка не включён"
              : "Проверьте время в пределах смены"}
          </p>
          <footer>
            <button
              className="btn quiet"
              onClick={() => {
                change({ span: null, show: "all" });
                ref.current?.close();
              }}
            >
              Вся смена
            </button>
            <button className="btn primary" disabled={!span} onClick={apply}>
              Показать чаты
            </button>
          </footer>
        </div>
      </dialog>
    </>
  );
}
export function Scope({
  clockButton,
  listFiltered,
  detail,
  setDetail,
  s,
  p,
  c,
  sel,
  change,
  graph,
  width,
  where,
  locked,
  liveCount,
  paceNote,
  onCompare,
  returnTo,
}: Args) {
  const { span, show } = sel;
  const smallWindow = useSyncExternalStore(subscribeToHeight, prefersReading, () => false);
  const chatOnly = locked && span && detail === "chat";
  const compact = locked && span && smallWindow && detail === "summary";
  const table = detail === "minutes";
  const expanded = detail === "details" || table;
  const w = windowStats(p, s, span),
    prior = portions(p, span),
    base = prior ? windowStats(p, s, prior) : null;
  const original = returnTo ? windowStats(p, s, returnTo) : null;
  const period = base ? clock(base.from) + "–" + clock(base.to) : "";
  const note =
    show === "median" && base
      ? base.replies
        ? "Ранее " + exactTime(base.median) + " · " + base.replies + " " + plural(base.replies, "ответ", "ответа", "ответов")
        : "В прошлом отрезке не было ответов"
      : paceNote;
  const scaleTempo = (v: number) => (v * width) / 10;
  const queue = (b: number) => p.points[b - 1]![3] + p.points[b - 1]![4];
  const n = p.points.length;
  function shift(dx: number) {
    const z = Math.max(-w.a, Math.min(n - w.b, dx));
    change({ ...sel, span: [w.a + z, w.b + z], chat: undefined, msg: undefined, during: undefined });
  }
  function choose(f: Filter, feed = false) {
    change({ span, show: show === f && !!sel.feed === feed ? "all" : f, feed });
  }
  const numeric = (n: number) => fmt(n, 1);
  const small =
    table && span
      ? Array.from({ length: Math.ceil((w.b - w.a) / 5) }, (_, i) =>
          windowStats(p, s, [w.a + i * 5, Math.min(w.b, w.a + (i + 1) * 5)]),
        )
      : [];
  return (
    <>
      <div className={"cScope" + (chatOnly ? " cChatOnly" : compact ? " cCondensed" : "")}>
        <div className="cScopeTop">
          <div className="cNav">
            {span && (
              <button
                className="cIco"
                disabled={!w.a}
                aria-label="На 5 минут раньше"
                title="На 5 минут раньше"
                onClick={() => shift(-5)}
              >
                <ChevronLeft />
              </button>
            )}
            <ClockEditor p={p} sel={sel} change={change} clockButton={clockButton} />
            {span && (
              <button
                className="cIco"
                disabled={w.b >= n}
                aria-label="На 5 минут позже"
                title="На 5 минут позже"
                onClick={() => shift(5)}
              >
                <ChevronRight />
              </button>
            )}
          </div>
          {span && (
            <div className="dInterval">
              <span className="dDuration">
                {w.to % 60000 ? secs((w.to - w.from) / 1000) : w.b - w.a + " мин"}
              </span>
              <button
                type="button"
                className="dDetail"
                aria-expanded={expanded}
                title={base ? "Подробности и сравнение с " + period : "Подробности отрезка и разбивка по 5 минут"}
                onClick={() => setDetail(expanded ? "summary" : "details")}
              >
                {base ? <ArrowLeftRight size={15} /> : <ListFilter size={15} />}
                {base ? "Сравнение" : "Детали"}
                {base && !original && <span className="dAgainst">с {period}</span>}
                {expanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
              </button>
              {original && (
                <button className="cReopen" onClick={onCompare} aria-label="Вернуться к исходному отрезку">
                  <Undo2 size={13} />К {clock(original.from)}–{edgeClock(original.to)}
                </button>
              )}
            </div>
          )}
          {(liveCount || listFiltered || !span) && (
            <div className={"dAdvice" + (liveCount ? " dCount" : "") + (listFiltered ? " dListOnly" : "")}>
              {liveCount ? (
                <>
                  <MoveHorizontal size={15} />
                  <span>
                    Чатов в списке · {liveCount.chats}
                    {liveCount.mode ? " · " + liveCount.mode + " " + liveCount.shown : ""}
                  </span>
                </>
              ) : listFiltered ? (
                <span>Фильтр только в чатах · показатели по всем страницам</span>
              ) : (
                <span>Выделите время на графике, чтобы отфильтровать чаты</span>
              )}
            </div>
          )}
          {!listFiltered && where != null && sel.chat != null && (
            <span className="dAt">Реплика · {clock(p.start + where * 60000)}</span>
          )}
          <div className="cScopeTools">
            {locked && span && (
              <button
                type="button"
                className="dReading"
                aria-expanded={!chatOnly}
                aria-label={chatOnly ? "К графику" : "Больше чата"}
                title={chatOnly ? "Вернуть график и показатели" : "Скрыть график и показатели"}
                onClick={() => setDetail(chatOnly ? "summary" : "chat")}
              >
                {chatOnly ? <ChevronsUpDown size={15} /> : <ChevronsDownUp size={15} />}
                <span>{chatOnly ? "К графику" : "Больше чата"}</span>
              </button>
            )}
            {span && (
              <button className="cUnpick" title="Убрать выделение" onClick={() => change({ span: null, show: "all" })}>
                <X size={14} />
                Вся смена
              </button>
            )}
            {span && <SaveInterval p={p} s={s} c={c} span={span} width={width} />}
            <LinkButton />
            {!locked && (
              <button className="cTextButton" onClick={graph}>
                <ArrowUpToLine size={14} />К графику
              </button>
            )}
          </div>
        </div>
        {span && !chatOnly && (
          <>
            <div className={expanded ? "cKPIs" : "cKPIs dSummary"} aria-label="Статистика выделенного интервала">
              <button
                aria-pressed={show === "pace"}
                onClick={() => choose("pace")}
                title={"В среднем за " + width + " мин выбранного отрезка. Открыть исходящие без Hi"}
              >
                <span>
                  <i className="dot peach" />
                  Темп{" "}
                  <span className="dPeriod">
                    {compact ? "·" : "за"} {width} мин
                  </span>
                </span>
                <div>
                  <b>{numeric(scaleTempo(w.pace))}</b>
                  {base && <Against now={scaleTempo(w.pace)} prior={scaleTempo(base.pace)} format={numeric} />}
                </div>
                <small>
                  {w.sent} исх. без Hi{w.hi > 0 ? " · +" + w.hi + " Hi" : ""}
                </small>
              </button>
              <button
                aria-pressed={show === "median"}
                onClick={() => choose("median")}
                title="Медиана всех ответов в выделенном отрезке. Открыть ответы по длительности"
              >
                <span>
                  <i className="dot purple" />
                  Медиана <span className="dPeriod">ответа</span>
                </span>
                <div>
                  <b>{exactTime(w.median)}</b>
                  {base && base.median != null && w.median != null && (
                    <Against now={w.median} prior={base.median} format={exactTime} invert />
                  )}
                </div>
                <small>
                  {w.replies} {plural(w.replies, "ответ", "ответа", "ответов")} · {w.replies - w.within} дольше 10 мин
                </small>
              </button>
              <button
                aria-pressed={!!sel.feed && show === "all"}
                onClick={() => change({ span, show: "all", feed: !(sel.feed && show === "all") })}
                title="Все сообщения по времени"
              >
                <span>
                  <i className="cBlueDot" />
                  Входящие
                </span>
                <div>
                  <b>{w.incoming}</b>
                  {base && <Against now={w.incoming} prior={base.incoming} format={numeric} neutral />}
                </div>
                <small>
                  {base ? "Ранее " + base.incoming : "От фанов"} ·{" "}
                  {w.paused ? "паузы " + fmt(w.paused, 1) + " мин" : "без пауз"}
                </small>
              </button>
              <button
                aria-pressed={show === "queue"}
                onClick={() => choose("queue")}
                title="Кто ждал ответа в середине последней минуты отрезка"
              >
                <span>
                  <i className="dot mint" />
                  Ждали <span className="dPeriod">в {clock(p.start + (w.b - 1) * 60000)}</span>
                </span>
                <div>
                  <b>{queue(w.b)}</b>
                  {base && <Against now={queue(w.b)} prior={queue(base.b)} format={numeric} invert />}
                </div>
                <small>
                  Пик {w.maxQueue} · {p.points[w.b - 1]![5]} дольше 10 мин
                </small>
              </button>
              <button aria-pressed={show === "paid"} onClick={() => choose("paid")} title="Платные сообщения и покупки">
                <span>
                  <i className="cGoldDot" />
                  Продажи
                </span>
                <div>
                  <b>{money(w.sales)}</b>
                </div>
                <small>
                  {w.purchases.length} {plural(w.purchases.length, "покупка", "покупки", "покупок")}
                  {base ? " · ранее " + money(base.sales) : ""}
                </small>
              </button>
            </div>
            {expanded && (
              <div className="cCompare">
                <div className="cCompareMain">
                  {base && original && <span className="cPrior">Сравнение с {period}</span>}
                  {base && !original && (
                    <button
                      className="cPrior"
                      aria-label="Открыть предыдущий отрезок"
                      title="Открыть переписки за предыдущий отрезок"
                      onClick={onCompare}
                    >
                      <ArrowLeftRight size={13} />
                      Открыть {period}
                    </button>
                  )}
                  {note && base && <span className="cObservation">{note}</span>}
                  <span className="cRangeMeta">
                    Все страницы · {w.to % 60000 ? "последняя минута неполная" : w.b - w.a + " мин"}
                  </span>
                </div>
                <button aria-expanded={table} onClick={() => setDetail(table ? "details" : "minutes")}>
                  <Table2 size={13} />
                  {table ? "Свернуть" : "По 5 минут"}
                </button>
              </div>
            )}
            {table && (
              <div className="rFine cFine">
                <div>
                  {["Время", "Исх.", "Вх.", "Медиана", "Ждут", "Продажи"].map((h) => (
                    <span key={h}>{h}</span>
                  ))}
                </div>
                {small.map((x) => (
                  <button
                    key={x.a}
                    onClick={() => {
                      setDetail("summary");
                      change({ show: "all", span: [x.a, x.b] });
                    }}
                  >
                    <span>{clock(x.from)}</span>
                    <b>{x.sent}</b>
                    <span>{x.incoming}</span>
                    <span>{exactTime(x.median)}</span>
                    <span>{x.maxQueue}</span>
                    <span>{x.purchases.length ? money(x.sales) : "—"}</span>
                  </button>
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </>
  );
}
export function AnswerStrip({
  answers,
  all,
  choose,
  selected,
  p,
}: {
  answers: Moment[];
  all: number;
  choose: (item: Moment) => void;
  selected?: Moment;
  p: Pulse;
}) {
  const pair = medianPair(answers.length);
  if (!pair.length) return null;
  const v = pair.reduce((acc, i) => acc + answers[i]!.m.reply!, 0) / pair.length;
  return (
    <div className="cAnswerStrip">
      <div>
        <strong>
          {answers.length === all ? "Медиана" : "Медиана выборки"} · {exactTime(v)}
        </strong>
        <small>
          {answers.length} {plural(answers.length, "ответ", "ответа", "ответов")} по возрастанию
        </small>
      </div>
      <div className="cAnswerBtns">
        {pair.map((i) => (
          <button key={i} onClick={() => choose(answers[i]!)} aria-pressed={selected?.m === answers[i]!.m}>
            <span>№ {i + 1}</span> {secs(answers[i]!.m.reply)} <small>в {clock(answers[i]!.m.at)}</small>
          </button>
        ))}
      </div>
      <div className="cRug" aria-label="Ответы по длительности">
        {answers.map((a, i) => {
          const h = 12 + (88 * Math.log1p(a.m.reply!)) / Math.max(1, Math.log1p(answers[answers.length - 1]!.m.reply!));
          const label = "Ответ " + (i + 1) + " · " + secs(a.m.reply) + " · " + clock(p.start + minuteOf(p, a.m.at) * 60000);
          return (
            <button
              aria-label={label}
              data-mid={pair.includes(i)}
              aria-pressed={selected?.m === a.m}
              title={label}
              onClick={() => choose(a)}
              key={i}
              tabIndex={answers.length < 40 || pair.includes(i) ? 0 : -1}
            >
              <i style={{ height: h + "%" }} />
            </button>
          );
        })}
      </div>
      <MousePointer2 className="cCursor" size={14} />
    </div>
  );
}
