import { lazy, startTransition, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useSearchParams, Link, Navigate } from "react-router";
import { useQuery } from "@tanstack/react-query";
import {
  ArrowDownWideNarrow,
  FileSearch,
  Layers,
  MessageCircleReply,
  MessagesSquare,
  Radar,
  RotateCw,
  Undo2,
  Check,
  ChevronDown,
  ChevronRight,
  Clock3,
  Eye,
  EyeOff,
  ListChecks,
  Radio,
  Search,
  X,
} from "lucide-react";
import type { FanPulseList, FanPulsePage } from "@agency_hub_core/contracts";
import { carryParams } from "@/shared/links";
import { ScreenHeader } from "@/shared/ScreenHeader";
import { usePulsePages, useSourceLinks } from "@/shared/reactivation";
import { useMe } from "@/shared/useMe";
import { RestoredPeriod } from "@/shared/usePeriod";
import { PageSelector, Network, Coverage, pulseParams } from "./Selector.js";
import { pageQuery } from "./pageData.js";
import { useBookmarks, useMask } from "./bookmarks.js";
import { PulseStudy } from "./PulseStudy.js";
import { Details, ActivityBars, type DetailTab } from "./Details.js";
import { accessLost, clock, usd, when } from "../sources/model.js";
import {
  action,
  collections,
  compare,
  cues,
  elapsed,
  lanes,
  whale,
  markKey,
  risk,
  shortName,
  signalLabel,
  sortLabels,
  visible,
  type Collection,
  type Mark,
  type Row,
  type Sort,
} from "./model.js";
import "./pulse.css";
import "./context.css";
import { AppliedFilters, FilterButtons, Segments } from "./FilterControls.js";
import { applied, confirmed, filtered, initial, matches, reconcile, segmentsFor, type Filters } from "./filters.js";

const Sources = lazy(() =>
  import("../sources/index.js").then(({ ReactivationScreen }) => ({ default: ReactivationScreen })),
);

// Memory only. Check the last successful selection against this viewer's current directory on re-entry.
type Visit = { label: string; queue: Collection | undefined };
const lastVisits = new Map<number, Visit>();

function Modes({ sources, resume }: { sources: boolean; resume?: Visit | undefined }) {
  const [params] = useSearchParams();
  const next = resume ? pulseParams(params, resume.label, resume.queue) : carryParams(params);
  if (!sources) next.set("mode", "sources");
  const link = { search: next.toString() };
  return (
    <nav className="fp-modes" aria-label="Режим реактивации">
      {sources ? <Link to={link}>Спендеры</Link> : <span aria-current="page">Спендеры</span>}
      {sources ? <span aria-current="page">Источники</span> : <Link to={link}>Источники</Link>}
    </nav>
  );
}

export function PulseScreen() {
  const { user, canReactivate } = useMe();
  const [params, setParams] = useSearchParams();
  const restoringPeriod = useContext(RestoredPeriod) !== null;
  const pages = usePulsePages(user?.id, canReactivate, true);
  const links = useSourceLinks(user?.id, canReactivate);
  const privacy = useMask();
  const directory = pages.isError || pages.isPaused ? [] : (pages.data?.pages ?? []);
  const hasSources = !!links.data?.sources.length && !links.isError;
  const requested = params.has("pulsePage") || params.has("pulseModel");
  const source = params.has("source") || params.get("mode") === "sources" ||
    (!requested && pages.isSuccess && !pages.isPaused && !directory.length && hasSources);
  if (!canReactivate || !user) return <Sources />;
  const last = lastVisits.get(user.id);
  const resume = directory.some((p) => p.pageLabel === last?.label) ? last : undefined;
  if (source) return <Sources modes={directory.length ? <Modes sources resume={resume} /> : undefined} privacy={privacy} />;
  let resolved = params;
  if (!params.has("pulsePage") && directory.length) {
    // Resolve the old model links too. Back must return to this page even after a later switch.
    const model = params.get("pulseModel");
    const choices = model === null ? directory : directory.filter((p) => p.model === model);
    const scoped = params.get("page");
    const start = choices.find((p) => p.pageLabel === scoped) ?? choices.find((p) => p.pageLabel === resume?.label) ?? choices[0];
    if (start) {
      const queue = requestedQueue(params) ?? (start.pageLabel === resume?.label ? resume.queue : undefined);
      resolved = pulseParams(params, start.pageLabel, queue);
    }
  }
  const page = directory.find((p) => p.pageLabel === resolved.get("pulsePage"));
  const refresh = () => {
    void pages.refetch();
    void links.refetch();
  };
  if (!page)
    return (
      <>
        <ScreenHeader title="Реактивация" tabs={hasSources ? <Modes sources={false} /> : undefined} />
        <div className="wb-content">
          <div className="fp-blank" role="status">
            {pages.isPending
              ? "Проверяем доступ…"
              : pages.isError || pages.isPaused
                ? "Не удалось загрузить страницы"
                : directory.length
                  ? "Эта страница недоступна"
                  : "Нет доступных страниц"}
            {directory.length ? (
              <button onClick={() => setParams(carryParams(params), { replace: true })}>Открыть доступную страницу</button>
            ) : (
              !pages.isPending && <button onClick={refresh}>Проверить ещё раз</button>
            )}
          </div>
        </div>
      </>
    );
  return (
    <>
      {/* Keep the selected page and queue mounted while the shell and then this screen fill in the address. */}
      {!restoringPeriod && resolved !== params && <Navigate replace to={{ search: resolved.toString() }} />}
      <Page
        key={user.id}
        params={resolved}
        page={page}
        pages={directory}
        user={user.id}
        hasSources={hasSources}
        {...privacy}
        reload={refresh}
      />
    </>
  );
}

function Page({
  params,
  page,
  pages,
  user,
  hasSources,
  mask,
  toggle,
  reload,
}: {
  params: URLSearchParams;
  page: FanPulsePage;
  pages: FanPulsePage[];
  user: number;
  hasSources: boolean;
  mask: boolean;
  toggle: () => void;
  reload: () => void;
}) {
  const [, go] = useSearchParams();
  const [selection, reset] = useState(0);
  const pageLabel = page.pageLabel;
  const queue = requestedQueue(params);
  const fromOverview = (label: string, view?: Collection) => {
    // A total opens the whole group, even when this same page has a search or filters applied.
    if (label === pageLabel) reset((n) => n + 1);
    go(pulseParams(params, label, view));
  };
  const list = useQuery(pageQuery(user, pageLabel));
  useEffect(() => {
    document.title = "@" + page.account + " — Реактивация — Workboard";
    window.scrollTo(0, 0);
  }, [page.account, pageLabel]);
  const denied = accessLost(list.error);
  const data = list.isError || list.isPaused ? undefined : list.data;
  useEffect(() => {
    if (data) lastVisits.set(user, { label: pageLabel, queue });
  }, [user, pageLabel, queue, data]);
  const refresh = () => {
    reload();
    void list.refetch();
  };
  const maskTitle = mask ? "Показать имена и текст" : "Скрыть имена и текст";
  return (
    <div className="wb-content fp-content">
      <header className="fp-heading">
        <div className="fp-identity">
          <Network page={page} />
          <div>
            <h1>@{page.account}</h1>
            <span>{page.model} · {pageLabel}</span>
          </div>
          {data && <Coverage key={pageLabel} board={data} />}
          {data && <small title={"Данные Hub на " + when(data.asOf) + " МСК"}>{clock(data.asOf)} МСК</small>}
        </div>
        <div className="fp-page">
          {hasSources && <Modes sources={false} />}
          {data && <PulseStudy key={pageLabel} board={data} />}
          <button aria-pressed={mask} aria-label={maskTitle} title={maskTitle} onClick={toggle}>
            {mask ? <EyeOff size={17} /> : <Eye size={17} />}
          </button>
          <button
            title={data ? "Данные Hub на " + when(data.asOf) + " МСК" : "Обновить"}
            aria-label="Обновить данные"
            disabled={list.isFetching}
            onClick={refresh}
          >
            <RotateCw size={16} />
          </button>
        </div>
      </header>
      <div className="fp-workspace">
        {pages.length > 1 && (
          <PageSelector pages={pages} active={pageLabel} user={user} queue={queue} fromOverview={fromOverview} />
        )}
        <div className="fp-desk">
          {data ? (
            <Board key={pageLabel + ":" + selection} params={params} board={data} mask={mask} user={user} />
          ) : (
            <div className="fp-blank" role="status">
              {list.isPending && !list.isPaused ? (
                <>
                  <Radio size={24} />
                  Сверяем диалоги и покупки…
                </>
              ) : (
                <>
                  {denied ? "Доступ к странице изменился" : "Не удалось обновить данные"}
                  <button onClick={refresh}>Повторить</button>
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

const tileIcon = {
  shift: ListChecks,
  risk: Radar,
  answer: MessageCircleReply,
  return: Undo2,
  personal: MessagesSquare,
  check: FileSearch,
  all: Layers,
};
const tileName = {
  shift: "На смену",
  risk: "Риск потери",
  answer: "Ответить",
  return: "Вернуть",
  personal: "Личное",
  check: "Проверить",
  all: "Все",
};
const main = ["shift", "risk", "answer", "return", "personal", "check", "all"] as const;
const extra = ["whaleRisk", "afterGoal", "whales", "important", "written", "upcoming", "returns", "soon", "tips", "tasks", "mine",
  "guard", "sent", "cohort", "reviewed", "pause", "later", "seen", "other", "archive"] as const;
const options: readonly Collection[] = [...main, ...extra];
const requestedQueue = (params: URLSearchParams) => options.find((opt) => params.get("queue") === opt);
const defaultSort = (view: Collection): Sort =>
  view === "tips" ? "tip" : view === "written" ? "author" : view === "upcoming" ? "due" : "priority";

// The phone reader covers the list. Do not fetch a hidden conversation on entry.
const readerQuery = "(max-width: 1100px)";
function subscribeToReader(update: () => void) {
  const media = window.matchMedia(readerQuery);
  media.addEventListener("change", update);
  return () => media.removeEventListener("change", update);
}
const isOverlay = () => window.matchMedia(readerQuery).matches;

function Board({ params, board, mask, user }: { params: URLSearchParams; board: FanPulseList; mask: boolean; user: number }) {
  const [, setParams] = useSearchParams();
  const { isOwner } = useMe();
  const [conditions, setConditions] = useState<{ view: Collection; filters: Filters; segment: number }>();
  const [marks, setMarks] = useBookmarks(user, board.page.pageLabel, board.rows);
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(60);
  const groups = useMemo(() => collections(board.rows, marks, board.asOf), [board.rows, board.asOf, marks]);
  const view = requestedQueue(params) ?? (board.rows.some((r) => r.shift) ? "shift" : "all");
  const [order, setOrder] = useState<{ view: Collection; sort: Sort }>();
  const sort = order?.view === view ? order.sort : defaultSort(view);
  const key = mask ? "" : query.trim().toLowerCase();
  const { filters, segment } = conditions?.view === view ? conditions : { filters: initial, segment: 0 };
  const narrowed = !!key || segment > 0 || applied(filters).length > 0;
  const cut = segmentsFor(view)[segment]?.[1];
  const found = useMemo(
    () => groups[view].rows.filter((r) => matches(r, key, mask)),
    [groups, view, key, mask],
  );
  const pool = useMemo(
    () => found.filter((r) => filtered(r, filters, marks)),
    [found, filters, marks],
  );
  const rows = useMemo(
    () => (cut ? pool.filter(cut) : [...pool]).sort(compare(sort)),
    [pool, cut, sort],
  );
  const receipts = useMemo(() => {
    if (view !== "whaleRisk" && view !== "sent") return [];
    const sent: Filters = { ...filters, state: "sent" };
    return found.filter((r) => filtered(r, sent, marks) && (!cut || cut(r)));
  }, [view, found, filters, marks, cut]);
  const verified = receipts.filter(confirmed).length;
  const uncertain = receipts.filter(reconcile).length;
  const overlay = useSyncExternalStore(subscribeToReader, isOverlay);
  const [lastRead, setLastRead] = useState<number>();
  const [tab, choose] = useState<DetailTab>("review");
  const asked = params.get("member");
  const index = asked ? rows.findIndex((r) => String(r.member) === asked)
    : overlay ? rows.findIndex((r) => r.member === lastRead) : 0;
  const row = rows[index];
  const missing = asked && !row ? board.rows.find((r) => String(r.member) === asked) : undefined;
  const elsewhere = useMemo(() => {
    if (!key || view === "all") return [];
    const shown = new Set(rows);
    return groups.all.rows.filter((r) => !shown.has(r) && matches(r, key, mask));
  }, [key, view, rows, groups, mask]);
  const frozen = view === "reviewed" || view === "cohort";
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const parent = list.current;
    const selected = parent?.querySelector<HTMLButtonElement>(".fp-person[aria-pressed=true]");
    if (!parent || !selected) return;
    if (overlay) {
      if (asked) setLastRead(row?.member);
      else selected.scrollIntoView({ block: "nearest" });
      return;
    }
    const listBox = parent.getBoundingClientRect();
    const item = selected.getBoundingClientRect();
    if (item.top < listBox.top) parent.scrollTop += item.top - listBox.top;
    else if (item.bottom > listBox.bottom) parent.scrollTop += item.bottom - listBox.bottom;
  }, [row?.member, index, view, sort, conditions, asked, overlay]);
  const update = (next: Collection, member?: number, replace = false) => {
    const changed = new URLSearchParams(params);
    changed.set("pulsePage", board.page.pageLabel);
    changed.set("queue", next);
    if (member === undefined) changed.delete("member");
    else changed.set("member", String(member));
    setParams(changed, { replace, preventScrollReset: true });
  };
  const select = (next: Collection, member?: number, keepQuery = false) => {
    if (!keepQuery) setQuery("");
    choose("review");
    setLastRead(undefined);
    setLimit(60);
    setOrder(undefined);
    setConditions(undefined);
    update(next, member);
  };
  const refine = (value: Filters, nextSegment = segment) => {
    setConditions({ view, filters: value, segment: nextSegment });
    setLastRead(undefined);
    setLimit(60);
    if (asked) update(view, undefined, true);
  };
  const mark = (value: Mark) => {
    if (!row) return;
    const updated = new Map(marks);
    const id = markKey(row);
    if (updated.get(id) === value) updated.delete(id);
    else updated.set(id, value);
    const next = rows[index + 1] ?? rows[index - 1];
    startTransition(() => {
      setMarks(updated);
      if (view === "shift" || view === "later" || view === "seen" || filters.mark !== "any") {
        update(view, next?.member, true);
      } else if (next && updated.has(id)) update(view, next.member, true);
    });
  };
  const done = groups.seen.rows.filter((r) => r.shift).length;
  const remaining = groups.shift.rows.length;
  const shiftTotal = remaining + done;
  const more = !main.some((v) => v === view);
  function step(delta: 1 | -1) {
    const selected = rows[index + delta];
    if (selected) update(view, selected.member, true);
  }
  return (
    <>
      <nav className="fp-groups" aria-label="Группы спендеров">
        {main.map((v) => {
          const Icon = tileIcon[v];
          return (
            <button
              key={v}
              title={v === "personal" ? "Личное без продажи" : groups[v].label}
              aria-pressed={v === view}
              onClick={() => select(v)}
            >
              <Icon size={16} />
              <span>{tileName[v]}</span>
              <b>{groups[v].rows.length}</b>
            </button>
          );
        })}
        <label data-picked={more || undefined}>
          Ещё <ChevronDown size={15} />
          <select
            value={more ? view : ""}
            aria-label="Дополнительные группы"
            onChange={(e) => select(e.target.value as Collection)}
          >
            <option value="" disabled>
              Ещё группы
            </option>
            {extra.map((v) => (
              <option key={v} value={v}>
                {groups[v].label} · {groups[v].rows.length}
              </option>
            ))}
          </select>
        </label>
      </nav>
      <div className="fp-shortcuts" role="group" aria-label="Быстрые списки">
        {(["whaleRisk", "afterGoal", "whales", "written", "mine", "reviewed", "cohort", "upcoming", "later", "seen"] as const)
          .filter((name) => groups[name].rows.length || name === view || name === "whaleRisk")
          .map((name) => <button key={name} onClick={() => select(name)} aria-pressed={view === name}>
            {name === "written" ? "Я писал лично" : name === "reviewed" ? "Разбор" : groups[name].label} <b>{groups[name].rows.length}</b>
          </button>)}
      </div>
      <div className="fp-split" data-picked={(!!asked && !!row) || undefined}>
        <section
          className="fp-queue"
          onKeyDown={(event) => {
            if (
              event.target instanceof HTMLInputElement ||
              event.target instanceof HTMLSelectElement ||
              event.altKey ||
              event.metaKey ||
              event.ctrlKey
            )
              return;
            if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
            event.preventDefault();
            step(event.key === "ArrowUp" ? -1 : 1);
            requestAnimationFrame(() =>
              list.current?.querySelector<HTMLButtonElement>("[aria-pressed=true]")?.focus({ preventScroll: true }),
            );
          }}
        >
          <div className="fp-band">
            <h2>
              {groups[view].label} <small>{rows.length}</small>
            </h2>
            {view === "shift" && (
              <div className="fp-progress">
                Просмотрено{" "}
                <b>
                  {done} / {shiftTotal}
                </b>
                <progress value={done} max={Math.max(1, shiftTotal)} aria-label="Просмотрено за смену" />
              </div>
            )}
          </div>
          {receipts.length > 0 && ["any", "confirmed", "reconcile"].includes(filters.state) &&
            <div className="fp-frozen fp-receipts" role="group" aria-label="Отправки из заданий">
              Задания за 48 ч · {receipts.length}
              <button disabled={!verified} aria-pressed={filters.state === "confirmed"}
                onClick={() => refine({ ...filters, state: filters.state === "confirmed" ? "any" : "confirmed" })}>
                Совпали с чатом · {verified}</button>
              <button disabled={!uncertain} aria-pressed={filters.state === "reconcile"}
                onClick={() => refine({ ...filters, state: filters.state === "reconcile" ? "any" : "reconcile" })}>
                Сверить отправку · {uncertain}</button>
            </div>}
          {view === "afterGoal" && <div className="fp-frozen">
            После личного разговора отправили ссылку на сбор. Она не сбрасывает паузу в общении.
          </div>}
          {frozen && <div className="fp-frozen">
            {view === "reviewed" ? "Исходы ручного разбора" : "Все киты на дату среза"} · {when(groups[view].rows[0]?.review?.checkpoint?.at ?? null)} МСК.
            В списке сохранены и те, кто уже вышел из риска.
          </div>}
          {asked && !row && <div className="fp-moved" role="status">
            {missing ? "Этот диалог теперь вне выборки." : "Диалог недоступен на этой странице."}
            {missing && <button onClick={() => select(visible(missing) ? "all" : missing.account === "legacy" ? "archive" : "other", missing.member)}>
              Открыть {shortName(missing, mask)}</button>}
            <button onClick={() => update(view, undefined, true)}>К списку</button>
          </div>}
          <div className="fp-tools">
            <label>
              <Search size={16} />
              <input
                aria-label="Поиск по списку"
                placeholder={mask ? "Имена скрыты" : "Фан, тема, # или ссылка"}
                title={mask ? undefined : "Поиск по фану, чаттеру, теме, месту в рейтинге или ссылке на чат"}
                disabled={mask}
                value={mask ? "" : query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setLastRead(undefined);
                  setLimit(60);
                  if (asked) update(view, undefined, true);
                }}
              />
              {key && (
                <button aria-label="Очистить поиск" onClick={() => setQuery("")}>
                  <X size={15} />
                </button>
              )}
            </label>
            <FilterButtons owner={isOwner} filters={filters} replace={refine} marks={marks} rows={cut ? found.filter(cut) : found} />
            <span className="fp-sort" title={sortLabels[sort]} data-active={sort !== defaultSort(view) || undefined}>
              <ArrowDownWideNarrow size={17} />
              <select aria-label="Сортировка" value={sort} onChange={(e) => setOrder({ view, sort: e.target.value as Sort })}>
                {Object.entries(sortLabels).map(([v, label]) => (
                  <option key={v} value={v}>{label}</option>
                ))}
              </select>
            </span>
          </div>
          {elsewhere.length > 0 && <div className="fp-moved">
            За пределами списка найдено ещё {elsewhere.length}
            <button onClick={() => select("all", undefined, true)}>Искать по всей странице</button>
          </div>}
          <AppliedFilters filters={filters} replace={refine} />
          <Segments view={view} rows={pool} active={segment} onChange={(i) => refine(filters, i)} />
          <div className="fp-columns">
            <span>Фан · траты</span>
            <span>{frozen ? "После среза" : "Диалог"}</span>
            <span>14 дней</span>
            <span title="Действие и кто писал лично">Действие · автор</span>
          </div>
          <div ref={list} className="fp-list" key={view + sort + key + JSON.stringify(conditions)}>
            {rows.slice(0, Math.max(limit, index + 1)).map((r, i) => (
              <Person
                row={r}
                frozen={frozen}
                mask={mask}
                picked={i === index}
                asOf={board.asOf}
                key={r.member}
                mark={marks.get(markKey(r))}
                pick={() => update(view, r.member, !!asked)}
              />
            ))}
            {!rows.length && (
              <div className="fp-blank">
                {narrowed ? "По этим условиям никого не нашли" : view === "shift" && done ? "Все диалоги смены просмотрены" : "В этой группе пока пусто"}
                {narrowed ? (
                  <button onClick={() => select(view)}>Сбросить условия</button>
                ) : (
                  view !== "all" && <button onClick={() => select("all")}>Все видимые</button>
                )}
              </div>
            )}
            {Math.max(limit, index + 1) < rows.length && (
              <button className="fp-earlier" onClick={() => setLimit(Math.max(limit, index + 1) + 60)}>
                Показать ещё · {rows.length - Math.max(limit, index + 1)}
              </button>
            )}
          </div>
        </section>
        {row && (!overlay || asked) && (
          <Details
            tab={tab}
            choose={choose}
            overlay={overlay}
            row={row}
            board={board}
            user={user}
            mask={mask}
            mark={marks.get(markKey(row))}
            setMark={mark}
            index={index}
            count={rows.length}
            close={() => update(view, undefined, true)}
            step={(n) => step(n < 0 ? -1 : 1)}
          />
        )}
      </div>
    </>
  );
}

function Person({
  row: r,
  frozen,
  mask,
  picked,
  asOf,
  mark,
  pick,
}: {
  row: Row;
  frozen: boolean;
  mask: boolean;
  picked: boolean;
  asOf: string;
  mark: Mark | undefined;
  pick: () => void;
}) {
  const flow = frozen ? r.review?.checkpoint : null;
  const sender = mask ? "Команда" : r.author || "Страница";
  const recent = r.lastOut ? sender + " · " + elapsed(asOf, r.lastOut) : "Нет личных";
  const status = flow ? ({ fan: "Фан первым", team: "Команда первой", quiet: "Без личных реплик", ambiguous: "Нет точных данных" })[flow.first]
    : r.recentReturn ? "Вернулся" : signalLabel[r.signal];
  return (
    <button className="fp-person" data-lane={r.lane} aria-pressed={picked} onClick={pick}>
      <span className="fp-name">
        <span className="fp-face" data-swatch={r.member % 6} aria-hidden>
          {mask ? "·" : r.name.trim().slice(0, 1).toLocaleUpperCase() || "?"}
        </span>
        <span>
          <b>{shortName(r, mask)}</b>
          <small>
            {usd(r.grossMills)} {whale(r) && <i title="Кит от $600">◆</i>}
          </small>
          {r.fundraiser?.afterDialogue && <small className="fp-goal-tag" title={"Ссылка на сбор · " + when(r.fundraiser.at) + " МСК"}>
            Сбор · {elapsed(asOf, r.fundraiser.at)}
          </small>}
        </span>
      </span>
      <span>
        <b data-risk={risk(r) || undefined}>{status}</b>
        <small>
          {flow ? (r.lane === "archive" ? "Вне очереди" : signalLabel[r.signal]) : r.lastIn ? elapsed(asOf, r.lastIn) + (r.median ? " · обычно " + r.median + " д" : "") : "Без входящих"}
        </small>
      </span>
      <ActivityBars row={r} />
      <span>
        <b className="fp-lane" title={lanes[r.lane] + " · " + action(r)}>{action(r)}</b>
        {!mask && r.cue && <small className="fp-cue" title={cues[r.cue].next}>{cues[r.cue].title}</small>}
        <small title={recent}>{r.queue?.mine ? "Моё задание" : recent}</small>
        <small className="fp-mobile-gap">{flow ? status : r.lastIn ? "Фан · " + elapsed(asOf, r.lastIn) : "Без входящих"}</small>
      </span>
      {mark === "seen" ? (
        <Check size={16} aria-label="Просмотрено" />
      ) : mark === "later" ? (
        <Clock3 size={15} aria-label="Отложено" />
      ) : (
        <ChevronRight size={14} />
      )}
    </button>
  );
}
