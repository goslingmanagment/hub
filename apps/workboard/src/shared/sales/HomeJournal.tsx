import { Fragment, memo, useRef, type ReactNode } from "react";
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, ChevronUp, X } from "lucide-react";
import { RowGlide } from "@agency_hub_core/ui";
import { formatDuration, formatTimeOfDay } from "@agency_hub_core/look/format";
import { ReportNoteLine } from "@/shared/ReportNote";
import { noteParts } from "@/shared/reportNotes";
import { reviewAhead } from "@/shared/reviewRead";
import type { TeamNorms } from "@/shared/shiftNorms";
import { Badge } from "@/shared/ui/ui";
import { day, duration, fmt, money, pct, secs } from "@/shared/format";
import { journalDates, qualityFlags, type JournalItem } from "./salesDays";
import { changeOrder, journalOrder, type SortKey } from "./journalOrder";
import { Spark } from "@/shared/ui/Spark";

export type ChatFocus = "pace" | "median" | "unanswered" | "raw";
export type OpenShift = (s: JournalItem, target?: "sales" | ChatFocus) => void;
const portion = 50;
const columns: [SortKey, string, string][] = [
  ["person", "Чаттер", "По имени чаттера"],
  ["date", "Смена", "По началу смены"],
  ["worked", "В работе", "Отработанное время без пауз"],
  ["sales", "Продажи", "Продажи в смене после комиссии площадки"],
  ["hour", "В час", "Продажи в смене за час работы"],
  ["pace", "Темп / 10 мин", "Личные сообщения в среднем за 10 минут без приветствий и рассылок"],
  ["reply", "Медиана", "Медианное время ответа на сообщения фанов"],
  ["wait", "Без ответа", "Фаны, оставшиеся без ответа к концу смены или к моменту среза"],
  ["ai", "ИИ без правки", "Доля текстовых сообщений, отправленных без правки текста ИИ"],
];
function measure(s: JournalItem, k: SortKey) {
  switch (k) {
    case "person":
      return s.personName;
    case "date":
      return Date.parse(s.startedAt);
    case "worked":
      return s.workedMinutes;
    case "sales":
      return s.salesNetMills;
    case "hour":
      return s.perHourMills;
    case "reply":
      return s.quality?.replyMedianSeconds ?? null;
    case "wait":
      return s.quality?.unansweredAtEnd ?? null;
    case "ai":
      return s.quality?.aiUneditedShare ?? null;
    case "pace":
      return s.pace ?? null;
  }
}

const JournalLine = memo(function JournalLine({
  s,
  personal,
  usual,
  open,
}: {
  s: JournalItem;
  personal: boolean;
  usual: TeamNorms;
  open: OpenShift;
}) {
  const pace = s.pace;
  const dates = journalDates(s);
  const words = (s.ongoing ? "На смене · " : "") + s.personName + " · " + dates + ", " + formatTimeOfDay(s.startedAt);
  const when = formatTimeOfDay(s.startedAt) + "–" + (s.ongoing ? "сейчас" : formatTimeOfDay(s.endedAt));
  const elapsed = duration(s.startedAt, s.endedAt);
  const marked = qualityFlags(s.quality, usual);
  const hint = !personal ? "Обычно у команды за этот период " : "Обычно у вас за этот период ";
  const details = () => open(s);
  const chat = (show: ChatFocus) => open(s, show);
  const labels = s.pages.join(", ");
  const ai = s.quality?.aiUneditedShare;
  const noted = s.note !== undefined && noteParts(s.note).length > 0;
  return (
    <div className={"dailyShift" + (noted ? " dailyShift--noted" : "")} role="listitem" {...reviewAhead(s.userId, s.startedAt, s.ongoing)}>
      <button className="dsPerson" onClick={details} title={"Открыть разбор смены"} aria-label={"Разбор смены · " + words}>
        <span className="dsLabel">
          {s.ongoing && <i className="dot mint" />}
          {!personal ? s.personName : dates}
        </span>
        <small title={labels}>
          {s.pages.map((page, index) => (
            <Fragment key={page}>
              {index > 0 && ", "}
              <span>{page}</span>
            </Fragment>
          ))}
        </small>
      </button>
      <button className="dsDate" onClick={details} title={dates + " · " + when + " МСК · В продажах за " + day(s.date)}>
        {!personal && <span>{dates}</span>}
        <small className={s.ongoing ? "dsLive" : ""}>{when}</small>
        {s.pause && <small>{s.pause}</small>}
      </button>
      <button
        className="dsWorked"
        onClick={details}
        title={elapsed > s.workedMinutes ? formatDuration(elapsed) + " с паузами" : "Время работы"}
      >
        <small>В работе</small>
        {formatDuration(s.workedMinutes)}
      </button>
      <button className="dsSales" onClick={() => open(s, "sales")} title={"Продажи · " + words}>
        <small>Продажи</small>
        <strong>{money(s.salesNetMills)}</strong>
      </button>
      <button className="dsHourly" onClick={details}>
        <small>В час</small>
        {money(s.perHourMills)}
      </button>
      <button className="dsPace" onClick={() => chat("pace")} title={"Темп и исходящие сообщения · " + words}>
        <small>Темп / 10 мин</small>
        {pace == null ? (
          "—"
        ) : (
          <span>
            {s.paceSeries && s.paceSeries.length > 1 && <Spark values={s.paceSeries} ink="var(--ui-series-1)" />}
            {fmt(pace, 1)}
          </span>
        )}
      </button>
      <button className="dsReply" onClick={() => chat("median")} title={"Медиана ответа · " + words}>
        <small>Медиана</small>
        {marked.reply ? (
          <span className="dsMark" title={hint + secs(usual.replyMedianSeconds)}>
            {secs(s.quality?.replyMedianSeconds)}
          </span>
        ) : (
          secs(s.quality?.replyMedianSeconds)
        )}
      </button>
      <button className="dsWait" onClick={() => chat("unanswered")} title={"Диалоги без ответа · " + words}>
        <small>Без ответа</small>
        {marked.waiting ? (
          <span className="dsMark" title={hint + fmt(usual.unansweredAtEnd!, 1)}>
            {s.quality?.unansweredAtEnd}
          </span>
        ) : (
          (s.quality?.unansweredAtEnd ?? "—")
        )}
      </button>
      <button className="dsAI" onClick={() => chat("raw")} title={"ИИ без правки · " + words}>
        <small>ИИ без правки</small>
        {ai == null ? (
          "—"
        ) : marked.ai ? (
          <span className="dsMark" title={hint + pct(usual.aiUneditedShare! * 100)}>
            {pct(ai * 100, 0)}
          </span>
        ) : (
          pct(ai * 100, 0)
        )}
      </button>
      <button className="dsOpen" onClick={details} aria-label={"Открыть · " + words}>
        <ChevronRight size={16} />
      </button>
      {noted && (
        <button className="dsNote" onClick={() => open(s, "sales")}>
          <ReportNoteLine placed={s.note!} own={personal} />
        </button>
      )}
    </div>
  );
});

type Props = {
  items: JournalItem[];
  caption: string;
  note: string;
  reset: () => void;
  page: string;
  search: URLSearchParams;
  update: (patch: Record<string, string>) => void;
  personal: boolean;
  open: OpenShift;
  usual: TeamNorms;
  status?: ReactNode;
};
export function HomeJournal({
  items,
  caption,
  note,
  reset,
  page,
  search,
  update,
  personal,
  status,
  open,
  usual,
}: Props) {
  const lines = useRef<HTMLDivElement>(null);
  const current = journalOrder(search, personal);
  const { sort, ascending } = current;
  const full = search.get("all") !== "0";
  const expand = (on: boolean) => update({ all: on ? "" : "0", journalRows: "" });
  const unusual = search.get("above") === "1";
  const rows = Number(search.get("journalRows"));
  const Arrow = ascending ? ArrowUp : ArrowDown;
  const headers = !personal ? columns : columns.slice(1);
  const order = (key: SortKey) => {
    update(changeOrder(current, key));
    const journal = document.getElementById("home-journal");
    if (journal && journal.getBoundingClientRect().top < 0) journal.scrollIntoView({ block: "start" });
  };
  const peek = !personal ? 3 : 2;
  const expandedRows = Number.isSafeInteger(rows) && rows > portion && rows % portion === 0 ? rows : portion;
  const limit = full ? expandedRows : peek;
  const marked = items.filter((s) => qualityFlags(s.quality, usual).any);
  const filtered = unusual && marked.length > 0;
  const list = filtered ? marked : items;
  const visible = list
    .map((x) => ({ x, n: measure(x, sort) }))
    .sort((a, b) => {
      if (a.n == null || b.n == null) return a.n == null ? (b.n == null ? 0 : 1) : -1;
      const diff = typeof a.n === "string" ? a.n.localeCompare(String(b.n), "ru") : a.n - Number(b.n);
      return (ascending ? 1 : -1) * diff || b.x.startedAt.localeCompare(a.x.startedAt);
    })
    .slice(0, limit);
  return (
    <section className="dailyJournal card" id="home-journal" aria-label="Журнал смен" tabIndex={-1}>
      <header>
        <h2>
          Журнал смен <Badge>{filtered ? marked.length + " из " + items.length : items.length}</Badge>
        </h2>
        {status}
        {caption && (
          <button className="dsReset" onClick={reset} title="Сбросить выбор в журнале">
            {caption}
            <X size={14} />
          </button>
        )}
        {marked.length > 0 && (
          <button
            className="dsUnusual"
            aria-pressed={filtered}
            title="Показать смены с высокой медианой ответа, числом фанов без ответа или долей ИИ без правки"
            onClick={() => update({ above: filtered ? "" : "1", journalRows: "" })}
          >
            <i aria-hidden />
            Выше обычного{filtered ? <X size={13} /> : " · " + marked.length}
          </button>
        )}
        {list.length > peek && (
          <button
            className="all dsAll"
            onClick={() => expand(!full)}
            aria-expanded={full}
          >
            {full ? "Свернуть" : list.length > portion ? "Развернуть" : filtered || caption ? "Показать все" : "Все смены"}
            {full ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
          </button>
        )}
      </header>
      {note && <p className="dailyNote">{note}</p>}
      {filtered && (
        <p className="dailyNote">
          {!personal ? "Обычно у команды" : "Обычно у вас"} за этот период{" · "}
          ответ {secs(usual.replyMedianSeconds)} · без ответа{" "}
          {usual.unansweredAtEnd == null ? "—" : fmt(usual.unansweredAtEnd, 1)} · ИИ без правки{" "}
          {usual.aiUneditedShare == null ? "—" : pct(usual.aiUneditedShare * 100, 1)}.
        </p>
      )}
      {page && (
        <p className="dailyNote">
          Продажи и сумма в час по {page}. Время, качество ответов и разбор относятся ко всей смене.
        </p>
      )}
      {items.length > 0 && (
        <>
          <div className="dailyHeads">
            {headers.map(([key, title, desc]) => (
              <button
                onClick={() => order(key)}
                className={"dsOrder dsOrder-" + key}
                title={desc}
                key={key}
                aria-pressed={key === sort}
              >
                {key === "pace" ? (
                  <span>
                    Темп<span className="dailyUnit"> / 10 мин</span>
                  </span>
                ) : (
                  title
                )}
                {key === sort && <Arrow size={13} />}
              </button>
            ))}
          </div>
          <div className="dsSortSmall">
            <select
              aria-label="Сортировка смен"
              className="rSelect"
              onChange={(e) => order(e.target.value as SortKey)}
              value={sort}
            >
              {headers.map(([k, t]) => (
                <option key={k} value={k}>
                  {k === "date" ? "По дате" : t}
                </option>
              ))}
            </select>
            <button
              className="iconbtn"
              title={ascending ? "По убыванию" : "По возрастанию"}
              onClick={() => order(sort)}
            >
              <Arrow size={15} />
            </button>
          </div>
          <RowGlide of={lines} order={visible.map(({ x }) => x.key).join()} />
          <div role="list" ref={lines}>
            {visible.map(({ x }) => (
              <JournalLine key={x.key} s={x} usual={usual} open={open} personal={personal} />
            ))}
          </div>
          {full && list.length > peek && (
            <div className="dsMore">
              <span>
                {visible.length} из {list.length}
              </span>
              {limit < list.length && (
                <button className="all" onClick={() => update({ journalRows: String(limit + portion) })}>
                  Показать ещё {Math.min(list.length - limit, portion)}
                  <ChevronDown size={15} />
                </button>
              )}
              <button
                className="all"
                onClick={() => {
                  expand(false);
                  document.getElementById("home-journal")?.scrollIntoView({ block: "start" });
                }}
              >
                Свернуть
                <ChevronUp size={15} />
              </button>
            </div>
          )}
        </>
      )}
      {!items.length && <p className="dailyNote">За выбранный период смен нет.</p>}
    </section>
  );
}
