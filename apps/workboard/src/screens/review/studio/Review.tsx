import { useState, useMemo, useRef, useLayoutEffect, useEffect, type ReactNode } from "react";
import { Link, useLocation, useSearchParams } from "react-router";
import { ArrowLeftRight, ChevronRight, FileText, PenLine, RefreshCw, TrendingUp } from "lucide-react";
import type { TeamShiftReviewResponse } from "@agency_hub_core/contracts";
import { Modal } from "@agency_hub_core/ui";
import { shiftSettling } from "@agency_hub_core/ui/shiftLive";
import { useMe } from "@/shared/useMe";
import { usePeopleIndex } from "@/shared/people";
import { BackLink, personPath, useBackState, type BackTarget } from "@/shared/links";
import { All, Empty, Head, Tabs } from "@/studio/ui";
import { Mix } from "@/studio/Mix";
import { day, time, money, clock } from "@/studio/format";
import { ReviewNotes } from "../Notes";
import { ReportBlock } from "../ReportBlock";
import { ShiftStepper } from "../ShiftStepper";
import { useShiftReview, type ReviewModel } from "../data";
import { useTodayNumbers } from "../../today/data";
import { Workspace } from "./Workspace";
import { project } from "./project";
import { Timeline, sum, type Range } from "./Timeline";
import { Desk } from "./Desk";
import { SaveInterval } from "./IntervalCard";
import { Overview, Quality, Distribution, Messages, PageTable, Ppv, Breaks, ShiftSales, inShift, splitOf } from "./Sections";
import type { Brush } from "./useBrush";
import { minuteOf, focusTime, parseReview, reviewQuery, type Selection, type Moment, type Filter } from "./conversation";
import type { Tab, ShiftSale } from "./types";
import "./review.css";
import "./desk.css";
import "./studio.css";

type Props = {
  data: TeamShiftReviewResponse;
  model: ReviewModel;
  back: BackTarget;
  refresh: () => void;
  fetching: boolean;
  error: boolean;
  description: ReactNode;
};

function tabFrom(q: URLSearchParams): Tab {
  const name = q.get("review");
  if (name === "chats" || name === "sales" || name === "quality" || name === "report") return name;
  if (!name && ["chat", "msg", "show", "span", "q"].some((k) => q.has(k))) return "chats";
  return "pulse";
}

function readWidth(q: URLSearchParams) {
  const n = Number(q.get("tempo"));
  return n === 5 || n === 30 ? n : 10;
}

export default function StudioReview(props: Props) {
  return (
    <div className="wb-content wb-studio review-workspace">
      <Workspace model={props.model}>
        <Review {...props} />
      </Workspace>
    </div>
  );
}

function Review({ data, model, back, refresh, fetching, error, description }: Props) {
  const { shift } = model.index;
  const me = useMe();
  const people = usePeopleIndex();
  const own = me.user?.id === shift.userId;
  const name = people.nameOf(shift.userId, shift.username);
  // The whole shift is projected once per answer. The person's name comes later, from the registry, and is one field:
  // it is put in beside, so `p` and `c` (and everything memoised on them) stay the same objects.
  const { s: bare, p, c } = useMemo(() => project(data, model, shift.username), [data, model, shift.username]);
  const s = useMemo(() => ({ ...bare, personName: name }), [bare, name]);
  const [query, writeQuery] = useSearchParams();
  const location = useLocation();
  const backHere = useBackState("Разбор смены");
  const [showNotes, notes] = useState(false);
  const [compare, wantComparison] = useState(false);
  const previous = useShiftReview(shift.userId, shift.previousAt ?? "", !!shift.previousAt && compare);
  const before = useMemo(
    () =>
      compare && previous.query.data && previous.model
        ? project(previous.query.data, previous.model, shift.username)
        : undefined,
    [compare, previous.query.data, previous.model, shift.username],
  );
  const prev = before?.p;
  const prior = useMemo(() => (before ? { ...before.s, personName: name } : undefined), [before, name]);
  const [width, setWidth] = useState<number>(() => readWidth(query));
  const [key, restart] = useState(0);
  const [pin, locate] = useState<number>();
  const studio = useRef<HTMLDivElement>(null);
  const plotHost = useRef<HTMLDivElement>(null);
  const [live, preview] = useState<Brush | null>(null);
  const [tab, setTab] = useState<Tab>(() => tabFrom(query));
  const [mode, setMode] = useState<"overview" | "pinned" | "free">(() =>
    tab === "chats" || (tab === "pulse" && query.has("span")) ? "pinned" : "overview",
  );
  const locked = mode === "pinned";
  const [align, requestAlign] = useState(() => (locked ? 1 : 0));
  const [selection, storeSelection] = useState(() => reviewQuery(parseReview(query, p, c), tab, p, c));
  const sel = useMemo(() => parseReview(selection, p, c), [selection, p, c]);
  const update = (v: Selection) => storeSelection(reviewQuery(v, tab, p, c));
  const account = useTodayNumbers(7, undefined, false, own && tab === "quality");
  const team = own ? account.data?.team : undefined;
  useEffect(() => {
    document.title = name + " · " + day(s.reportDate) + " — Разбор смены — Workboard";
  }, [name, s.reportDate]);
  useEffect(() => {
    const next = new URLSearchParams(query);
    for (const k of ["review", "chat", "msg", "page", "mode", "during", "part", "bin", "show", "span", "tempo", "q"])
      next.delete(k);
    for (const [k, v] of reviewQuery(sel, tab, p, c)) next.set(k, v);
    if (width !== 10) next.set("tempo", String(width));
    if (next.toString() !== query.toString())
      writeQuery(next, { replace: true, preventScrollReset: true, state: location.state as unknown });
  }, [tab, sel, width, p, c, location.state, query, writeQuery]);
  const range = sel.span;
  const projected = (v: Brush): Selection =>
    v.preserve
      ? { ...sel, span: v.span, chat: undefined, msg: undefined, during: undefined }
      : { span: v.span, show: "all" };
  const visible = live ? projected(live) : sel;
  const mark =
    !live && sel.chat && sel.msg != null ? c?.threads.find((t) => t.id === sel.chat)?.messages[sel.msg] : undefined;
  const messageAt = mark && !mark.before && p ? minuteOf(p, mark.at) : undefined;
  // Keep the time picker just below the sticky plot, even with an expanded plot,
  // extra landmarks, a larger font or a window resize.
  useLayoutEffect(() => {
    const root = studio.current;
    const plot = plotHost.current;
    if (!locked || !root || !plot) return;
    const size = () => root.style.setProperty("--plot-height", plot.getBoundingClientRect().height + "px");
    size();
    const observer = new ResizeObserver(size);
    observer.observe(plot);
    return () => observer.disconnect();
  }, [locked, tab]);
  // Align on entry only. Repeated drags update the desk without scrolling the document.
  useLayoutEffect(() => {
    if (!align) return;
    const handle = requestAnimationFrame(() => {
      if (!studio.current) return;
      const delta = studio.current.getBoundingClientRect().top;
      if (Math.abs(delta) > 3) window.scrollTo({ top: Math.max(0, window.scrollY + delta), behavior: "instant" });
    });
    return () => cancelAnimationFrame(handle);
  }, [align]);
  useEffect(() => {
    if (mode !== "overview" || tab !== "pulse" || !c || live) return;
    const check = () => {
      if (!studio.current || studio.current.querySelector(".rPlot[data-brushing]")) return;
      const rect = studio.current.getBoundingClientRect();
      if (rect.top <= 0 && rect.bottom > innerHeight * 0.5) setMode("pinned");
    };
    window.addEventListener("scroll", check, { passive: true });
    return () => window.removeEventListener("scroll", check);
  }, [mode, tab, c, live]);
  const pauseTotal = shift.pauseMinutes;
  const beyond = s.sales.filter((x) => !inShift(x.at, s));
  function dock(force = false) {
    if (mode === "free" && !force) return;
    if (!locked) setMode("pinned");
    // The title can be visible again after the reviewer scrolls to the shift tabs.
    // Bring back the reading area once, without re-scrolling an already pinned chart.
    const top = studio.current?.getBoundingClientRect().top ?? 0;
    if (force || !locked || top > 3) requestAlign((v) => v + 1);
  }
  function toggleLock() {
    if (!locked) dock(true);
    else {
      setMode("free");
      requestAlign((v) => v + 1);
    }
  }
  function move(t: Tab) {
    preview(null);
    if (t === "chats") dock(true);
    else if (t === "pulse") setMode("overview");
    setTab(t);
    if (t !== "pulse") locate(undefined);
  }
  function inspect(selection: Selection) {
    preview(null);
    update(selection);
    locate(undefined);
    restart((k) => k + 1);
    setTab("chats");
    dock(true);
  }
  function choose(span: Range, show: Filter = "all", feed = false) {
    preview(null);
    update({ span, show, feed });
    locate(undefined);
    if (span) dock();
  }
  function shiftSpan(v: Brush) {
    preview(null);
    locate(undefined);
    update(projected(v));
    dock();
  }
  function detailed(show: Filter) {
    inspect({ span: null, show });
  }
  function graph(m?: Moment) {
    if (p && m && !m.m.before) {
      const x = minuteOf(p, m.m.at);
      locate(x);
      if (!range || x < range[0] || x >= range[1]) {
        update({
          span: [Math.max(0, x - 10), Math.min(p.points.length, x + 11)],
          show: "all",
          chat: m.thread.id,
          msg: m.ix,
        });
      }
    } else locate(undefined);
    dock(true);
  }
  function pick(a: number, b: number) {
    if (!p) return;
    const end = Math.min(p.points.length, Math.ceil((b - p.start) / 60000) + 2);
    choose([Math.max(0, minuteOf(p, a) - 2), end], "all", true);
  }
  function saleThread(sale: ShiftSale) {
    const t = c.threads.find((thread) => thread.key === sale.chatKey);
    const at = Date.parse(sale.at);
    if (!t || !p.points.length) return;
    const i = minuteOf(p, at);
    inspect({
      span: [Math.max(0, i - 10), Math.min(p.points.length, i + 11)],
      show: "paid",
      chat: t.id,
      msg: Math.max(0, focusTime(t, at)),
    });
  }
  const status = [
    shift.kind === "visit" && "Короткий заход",
    !shift.ongoing && shiftSettling(shift, shift.serverNow) && "Данные ещё обновляются",
    shift.unarchived > 0 && "Ещё нет в архиве · " + shift.unarchived,
    shift.deleted > 0 && "Удалено после отправки · " + shift.deleted,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <div className="rReview">
      <div className="rReviewHeader">
        <div className="rSummaryName">
          <BackLink back={back} className="iconbtn rBack" />
          <div>
            <h1>
              {own ? (
                "Моя смена"
              ) : (
                <Link to={personPath(shift.userId, location.search)} state={backHere}>
                  {name}
                </Link>
              )}
              <span> · </span>
              {day(s.reportDate, false, true)}
            </h1>
            <div className="status">
              <span>
                {clock(p.start)}–{p.ongoing ? "сейчас" : clock(p.end)} МСК
              </span>
              <i className="sep" />
              <span>{time(p.workedMinutes)} в работе</span>
              {pauseTotal > 0 && (
                <>
                  <i className="sep" />
                  <span>{time(pauseTotal)} пауз</span>
                </>
              )}
              <i className="sep" />
              <span>{s.pages.join(", ")}</span>
              {status && <span className="rNotices">{status}</span>}
            </div>
          </div>
        </div>
        <div className="rReviewActions">
          <ShiftStepper shift={shift} />
          {!!p.points.length && <SaveInterval whole p={p} c={c} s={s} span={[0, p.points.length]} width={width} />}
          <button className="btn quiet" onClick={() => notes(true)}>
            <PenLine size={15} />
            Заметки
          </button>
          <button className="btn primary" onClick={() => move("report")}>
            <FileText size={16} />
            Отчёт
          </button>
        </div>
      </div>
      {showNotes && (
        <Modal title="Заметки о смене" onClose={() => notes(false)}>
          <ReviewNotes userId={shift.userId} at={new Date((p.start + p.end) / 2).toISOString()} />
        </Modal>
      )}
      <div className="review-toolbar">
        <Tabs<Tab>
          label="Раздел смены"
          active={tab}
          onChange={move}
          items={[
            ["pulse", "Обзор"],
            ["chats", <>Переписки{c && <span className="cNum">{c.threads.length}</span>}</>],
            ["quality", "Качество"],
            ["sales", "Продажи · " + s.sales.length],
            ["report", "Отчёт"],
          ]}
        />

        <div className="row gap8">
          {shift.previousAt && (tab === "pulse" || tab === "quality" || tab === "chats") && (
            <button
              className="all"
              aria-pressed={compare}
              onClick={() => {
                if (compare && previous.query.isError) void previous.query.refetch();
                else wantComparison(!compare);
              }}
            >
              <ArrowLeftRight size={15} />
              {compare
                ? previous.query.isError
                  ? "Повторить сравнение"
                  : prev
                    ? "Прошлая · " + day(prev.start)
                    : "Сравниваем…"
                : "Сравнить с прошлой"}
            </button>
          )}
          <button
            className="iconbtn"
            aria-label="Обновить смену"
            disabled={fetching}
            onClick={refresh}
            title={"Данные на " + clock(p.asOf) + " МСК"}
          >
            <RefreshCw size={16} />
          </button>
        </div>
      </div>
      {error && (
        <button className="all" onClick={refresh}>
          Не удалось обновить смену. Повторить
        </button>
      )}
      {p && tab === "pulse" && (
        <>
          <Overview
            s={s}
            p={p}
            prev={s.ongoing ? undefined : prev}
            prior={s.ongoing ? undefined : prior}
            jump={move}
            inspect={detailed}
          />
          {!range && beyond.length > 0 && (
            <button className="rOutside" onClick={() => move("sales")}>
              <TrendingUp size={15} />
              <span>
                На графике {s.sales.length - beyond.length} из {s.sales.length} покупок. Ещё{" "}
                {money(sum(beyond.map((x) => x.netMills)))} зачтено за пределами времени смены.
              </span>
              <ChevronRight size={14} />
            </button>
          )}
        </>
      )}
      {!!p.points.length && (tab === "pulse" || tab === "chats") && (
        <div ref={studio} className={"dStudio" + (locked ? " dLocked" : "") + (live ? " dLive" : "")}>
          <div className="cPlotHost" ref={plotHost}>
            <Timeline
              p={p}
              s={s}
              prev={prev}
              range={range}
              select={choose}
              width={width}
              setWidth={setWidth}
              locate={pin}
              messageAt={messageAt}
              locked={locked}
              toggleLock={toggleLock}
              onChats={() => dock(true)}
              preview={preview}
              shiftSpan={shiftSpan}
            />
          </div>
          <div className="cDeskHost">
            <Desk
              key={key}
              p={p}
              s={s}
              c={c}
              sel={visible}
              locked={locked}
              tracking={!!live}
              change={(v) => {
                preview(null);
                update(v);
                locate(undefined);
                if (v.span && (!locked || v.span !== range)) dock();
              }}
              width={width}
              graph={graph}
            />
          </div>
        </div>
      )}
      {p && tab === "pulse" && (
        <>
          <div className="rTwin">
            <div className="rStack">
              <Distribution s={s} p={p} range={range} onBin={(bin) => inspect({ span: range, show: "median", bin })} />
              <Ppv p={p} inspect={detailed} />
            </div>
            <div className="rStack">
              <PageTable s={s} p={p} onPage={(page) => inspect({ span: null, show: "all", page })} extra={c?.pages} />
              <Breaks p={p} c={c} choose={pick} />
            </div>
          </div>
          <p className="rSub rFootnote">
            {prev && !s.ongoing && prior ? "Сравнение со сменой " + day(prior.reportDate) + ". " : ""}Время московское.
            Данные Hub на {day(p.asOf)} в {clock(p.asOf)}.
          </p>
        </>
      )}
      {p && tab === "quality" && (
        <div className="rTwin">
          <div className="rStack">
            <Quality p={p} prior={prev} team={team} />
            <Ppv p={p} inspect={detailed} />
          </div>
          <div className="rStack">
            <Distribution s={s} p={p} range={null} onBin={(bin) => inspect({ span: null, show: "median", bin })} />
            <Messages p={p} inspect={detailed} />
          </div>
        </div>
      )}
      {tab === "sales" && <ShiftSales s={s} c={c} find={saleThread} description={description} />}
      {tab === "report" && (
        <div className="rTwin">
          <div className="rStack">
            <section className="card reportStudio">
              <ReportBlock
                userId={shift.userId}
                start={p.start}
                end={p.end}
                startedAt={shift.startedAt}
                label={name + ", " + day(s.reportDate)}
              />
            </section>
            <section className="card">
              <Head title="Заметки о смене" />
              {!showNotes && <ReviewNotes userId={shift.userId} at={new Date((p.start + p.end) / 2).toISOString()} />}
            </section>
          </div>
          <section className="card">
            <Head title="Состав продаж" extra={<All onClick={() => move("sales")}>Продажи</All>} />
            <Mix parts={splitOf(s.sales)} base={s.salesNetMills} />
          </section>
        </div>
      )}
      {!p.points.length && (tab === "pulse" || tab === "chats") && (
        <section className="card">
          <Empty title="Нет поминутного среза" text="Можно посмотреть продажи и отчёт." />
        </section>
      )}
    </div>
  );
}
