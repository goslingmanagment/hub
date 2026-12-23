import { startTransition, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useSearchParams, Link } from "react-router";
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
import type { FanPulseList, FanPulsePages } from "@agency_hub_core/contracts";
import { carryParams } from "@/shared/links";
import { part } from "@/shared/part";
import { ScreenHeader } from "@/shared/ScreenHeader";
import { usePulsePages, useSourceLinks } from "@/shared/reactivation";
import { useMe } from "@/shared/useMe";
import { PageSelector, PageIdentity, Coverage, useOverview } from "./Selector.js";
import type { Figures } from "./figures.js";
import { usePulseDesk, type PulseDesk } from "./pageData.js";
import { hasBookmarks, useBookmarks, useMask } from "./bookmarks.js";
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

export const Sources = part(() =>
  import("../sources/index.js").then(({ ReactivationScreen }) => ({ default: ReactivationScreen })),
);

// Remember a recent page for the highlight only. A visit never skips the directory.
const lastPages = new Map<number, string>();

function Modes({ sources }: { sources: boolean }) {
  const [params] = useSearchParams();
  const next = carryParams(params);
  const label = params.get("pulsePage");
  const queue = requestedQueue(params);
  if (label) next.set("pulsePage", label);
  if (label && queue) next.set("queue", queue);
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
  const pages = usePulsePages(user?.id, canReactivate, true);
  const links = useSourceLinks(user?.id, canReactivate);
  const privacy = useMask();
  const overview = useOverview();
  const directory = pages.isError || pages.isPaused ? [] : (pages.data?.pages ?? []);
  const hasSources = !!links.data?.sources.length && !links.isError;
  const requested = params.has("pulsePage") || params.has("pulseModel");
  const source = params.has("source") || params.get("mode") === "sources" ||
    (!requested && pages.isSuccess && !pages.isPaused && !directory.length && hasSources);
  if (!canReactivate || !user) return <Sources />;
  if (source) return <Sources modes={directory.length ? <Modes sources /> : undefined} privacy={privacy} />;
  const page = directory.find((p) => p.pageLabel === params.get("pulsePage"));
  const refresh = () => {
    void pages.refetch();
    void links.refetch();
  };
  if (!params.has("pulsePage") && directory.length) {
    return (
      <PageSelector
        key={user.id}
        user={user.id}
        pages={directory}
        last={lastPages.get(user.id)}
        queue={requestedQueue(params)}
        overview={overview}
        controls={<>
          {hasSources && <Modes sources={false} />}
          <MaskControl {...privacy} />
        </>}
        reload={refresh}
      />
    );
  }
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
              <button onClick={() => setParams(carryParams(params), { replace: true })}>Все страницы</button>
            ) : (
              !pages.isPending && <button onClick={refresh}>Проверить ещё раз</button>
            )}
          </div>
        </div>
      </>
    );
  return (
    <Page
      key={user.id}
      params={params}
      page={page}
      pages={directory}
      user={user.id}
      hasSources={hasSources}
      {...privacy}
      reload={refresh}
    />
  );
}

function MaskControl({ mask, toggle }: { mask: boolean; toggle: () => void }) {
  const title = mask ? "Показать имена и текст" : "Скрыть имена и текст";
  return (
    <button aria-pressed={mask} aria-label={title} title={title} onClick={toggle}>
      {mask ? <EyeOff size={17} /> : <Eye size={17} />}
    </button>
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
  page: FanPulsePages["pages"][number];
  pages: FanPulsePages["pages"];
  user: number;
  hasSources: boolean;
  mask: boolean;
  toggle: () => void;
  reload: () => void;
}) {
  const pageLabel = page.pageLabel;
  const queue = requestedQueue(params);
  const desk = usePulseDesk(user, page, queue);
  useEffect(() => {
    document.title = "@" + page.account + " — Реактивация — Workboard";
    window.scrollTo(0, 0);
  }, [page.account, pageLabel]);
  const denied = accessLost(desk.error);
  const { board: data, figures } = desk;
  useEffect(() => {
    if (data) lastPages.set(user, pageLabel);
  }, [user, pageLabel, data]);
  const refresh = () => {
    reload();
    desk.refetch();
  };
  return (
    <div className="wb-content fp-content">
      <header className="fp-heading">
        <div className="fp-identity">
          <PageIdentity page={page} pages={pages} queue={queue} />
          {figures && <Coverage key={pageLabel} board={figures} page={pageLabel} />}
          {data && <small title={"Данные Hub на " + when(data.asOf) + " МСК"}>{clock(data.asOf)} МСК</small>}
        </div>
        <div className="fp-page">
          {hasSources && <Modes sources={false} />}
          {data && figures && <PulseStudy key={pageLabel} calibration={data.calibration} figures={figures} page={pageLabel} />}
          <MaskControl mask={mask} toggle={toggle} />
          <button
            title={data ? "Данные Hub на " + when(data.asOf) + " МСК" : "Обновить"}
            aria-label="Обновить данные"
            disabled={desk.fetching}
            onClick={refresh}
          >
            <RotateCw size={16} />
          </button>
        </div>
      </header>
      <div className="fp-desk">
        {data && figures ? (
          <Board key={pageLabel} params={params} desk={desk} board={data} figures={figures} mask={mask} user={user} />
        ) : (
          <div className="fp-blank" role="status">
            {desk.pending ? (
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

function Board({ params, desk, board, figures, mask, user }: {
  params: URLSearchParams; desk: PulseDesk; board: FanPulseList; figures: Figures; mask: boolean; user: number;
}) {
  const [, setParams] = useSearchParams();
  const { isOwner } = useMe();
  const [conditions, setConditions] = useState<{ view: Collection; filters: Filters; segment: number }>();
  const [marks, setMarks] = useBookmarks(user, board.page.pageLabel, board.rows, desk.whole);
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(60);
  const groups = useMemo(() => collections(board.rows, marks, board.asOf), [board.rows, board.asOf, marks]);
  const { view, whole, complete, switching } = desk;
  // Hub's figures while a part of the page is here; the marks of this tab are the browser's own.
  const size = (name: Collection) => {
    if (whole || name === "later" || name === "seen") return groups[name].rows.length;
    const marked = name === "shift" ? board.rows.filter((r) => r.shift && visible(r) && marks.has(markKey(r))).length : 0;
    return Math.max(0, (figures.counts[name] ?? 0) - marked);
  };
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
    () => (switching ? [] : (cut ? pool.filter(cut) : [...pool]).sort(compare(sort))),
    [pool, cut, sort, switching],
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
  const [chatStart, setChatStart] = useState<{ message?: string; fromList: boolean }>();
  const asked = params.get("member");
  // What the browser looks for among everyone: it is not to be found in the first part of a queue alone.
  const looking = !switching && !whole && ((!!asked && !board.rows.some((r) => String(r.member) === asked)) || !!key
    || (!complete && (narrowed || sort !== "priority" || view === "whaleRisk" || view === "sent")) || hasBookmarks(user, board.page.pageLabel));
  const { needEveryone } = desk;
  useEffect(() => {
    if (looking) needEveryone();
  }, [looking]);
  const searching = !whole && looking && !desk.everyoneFailed;
  const index = asked ? rows.findIndex((r) => String(r.member) === asked)
    : overlay ? rows.findIndex((r) => r.member === lastRead) : 0;
  const row = rows[index];
  // The reader nears the end of the part: the next one comes before it is asked for.
  const nearEnd = !!row && !narrowed && desk.hasMore && index >= rows.length - 3;
  const { more: readOn } = desk;
  useEffect(() => {
    if (nearEnd) readOn();
  }, [nearEnd, rows.length]);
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
    const selected = parent?.querySelector<HTMLButtonElement>(".fp-person[aria-current=true]");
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
  const update = (next: Collection, member?: number, replace = false, chat = false) => {
    const changed = new URLSearchParams(params);
    changed.set("pulsePage", board.page.pageLabel);
    changed.set("queue", next);
    if (member === undefined) changed.delete("member");
    else changed.set("member", String(member));
    if (chat) changed.set("chat", "1");
    else changed.delete("chat");
    setParams(changed, { replace, preventScrollReset: true });
  };
  const openChat = (fan: Row, messageId?: string) => {
    setChatStart({ message: messageId, fromList: overlay && !asked });
    update(view, fan.member, !!asked, true);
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
  const remaining = size("shift");
  const shiftTotal = remaining + done;
  const more = !main.some((v) => v === view);
  function step(delta: 1 | -1) {
    const selected = rows[index + delta];
    if (selected) update(view, selected.member, true);
    else if (delta > 0) desk.more();
  }
  // Of the queue as it is asked for: with nothing narrowed Hub knows how many follow the part shown.
  const total = narrowed || whole ? rows.length : Math.max(rows.length, size(view));
  const shownTo = Math.max(limit, index + 1);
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
              <b>{size(v)}</b>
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
                {groups[v].label} · {size(v)}
              </option>
            ))}
          </select>
        </label>
      </nav>
      <div className="fp-shortcuts" role="group" aria-label="Быстрые списки">
        {(["whaleRisk", "afterGoal", "whales", "written", "mine", "reviewed", "cohort", "upcoming", "later", "seen"] as const)
          .filter((name) => size(name) || name === view || name === "whaleRisk")
          .map((name) => <button key={name} onClick={() => select(name)} aria-pressed={view === name}>
            {name === "written" ? "Я писал лично" : name === "reviewed" ? "Разбор" : groups[name].label} <b>{size(name)}</b>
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
              list.current?.querySelector<HTMLButtonElement>(".fp-person[aria-current=true]")?.focus({ preventScroll: true }),
            );
          }}
        >
          <div className="fp-band">
            <h2>
              {groups[view].label} <small>{total}</small>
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
          {desk.everyoneFailed && looking && <div className="fp-moved" role="status">
            Не удалось просмотреть всю страницу. Показана только часть списка.
            <button onClick={desk.refetch}>Повторить</button>
          </div>}
          {asked && !row && !switching && !searching && <div className="fp-moved" role="status">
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
            <FilterButtons owner={isOwner} filters={filters} replace={refine} marks={marks} rows={cut ? found.filter(cut) : found}
              complete={whole || complete} onOpen={() => { if (!complete) needEveryone(); }} />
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
          <Segments view={view} rows={pool} complete={complete} active={segment} onChange={(i) => refine(filters, i)} />
          <div className="fp-columns">
            <span>Фан · траты</span>
            <span>{frozen ? "После среза" : "Диалог"}</span>
            <span>14 дней</span>
            <span title="Действие и кто писал лично">Действие · автор</span>
          </div>
          <div ref={list} className="fp-list" key={view + sort + key + JSON.stringify(conditions)}>
            {rows.slice(0, shownTo).map((r, i) => (
              <Person
                row={r}
                frozen={frozen}
                mask={mask}
                picked={i === index}
                asOf={board.asOf}
                key={r.member}
                mark={marks.get(markKey(r))}
                pick={() => { choose("review"); update(view, r.member, !!asked); }}
                openChat={() => openChat(r)}
              />
            ))}
            {!rows.length && (switching || searching) && <div className="fp-blank" role="status">{switching ? "Загружаем список…" : "Ищем по всей странице…"}</div>}
            {!rows.length && !switching && !searching && (
              <div className="fp-blank">
                {narrowed ? "По этим условиям никого не нашли" : view === "shift" && done ? "Все диалоги смены просмотрены" : "В этой группе пока пусто"}
                {narrowed ? (
                  <button onClick={() => select(view)}>Сбросить условия</button>
                ) : (
                  view !== "all" && <button onClick={() => select("all")}>Все видимые</button>
                )}
              </div>
            )}
            {(shownTo < rows.length || (desk.hasMore && rows.length > 0)) && (
              <button className="fp-earlier" disabled={shownTo >= rows.length && desk.loadingMore} onClick={() => {
                setLimit(shownTo + 60);
                if (shownTo + 60 > rows.length) desk.more();
              }}>
                {shownTo >= rows.length && desk.loadingMore ? "Загружаем…"
                  : shownTo >= rows.length && desk.moreFailed ? "Не загрузилось. Повторить"
                    : "Показать ещё" + (narrowed && !whole ? "" : " · " + (total - Math.min(shownTo, rows.length)))}
              </button>
            )}
          </div>
        </section>
        {row && (!overlay || asked) && (
          <Details
            tab={tab}
            choose={choose}
            overlay={overlay}
            chat={!!asked && params.get("chat") === "1" && !mask && row.hasChat}
            message={chatStart?.message}
            openChat={(id) => openChat(row, id)}
            closeChat={() => update(view, overlay && chatStart?.fromList ? undefined : row.member, true)}
            row={row}
            board={board}
            user={user}
            mask={mask}
            mark={marks.get(markKey(row))}
            setMark={mark}
            index={index}
            count={total}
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
  openChat,
}: {
  row: Row;
  frozen: boolean;
  mask: boolean;
  picked: boolean;
  asOf: string;
  mark: Mark | undefined;
  pick: () => void;
  openChat: () => void;
}) {
  const flow = frozen ? r.review?.checkpoint : null;
  const sender = mask ? "Команда" : r.author || "Страница";
  const recent = r.lastOut ? sender + " · " + elapsed(asOf, r.lastOut) : "Нет личных";
  const status = flow ? ({ fan: "Фан первым", team: "Команда первой", quiet: "Без личных реплик", ambiguous: "Нет точных данных" })[flow.first]
    : r.recentReturn ? "Вернулся" : signalLabel[r.signal];
  const canRead = !mask && r.hasChat;
  const indicator = mark === "seen" ? <Check size={16} aria-label="Просмотрено" />
    : mark === "later" ? <Clock3 size={15} aria-label="Отложено" /> : <ChevronRight size={16} />;
  return (
    <div className="fp-row">
      <button className="fp-person" data-lane={r.lane} aria-current={picked} onClick={canRead ? openChat : pick}
        aria-haspopup={canRead ? "dialog" : undefined} title={canRead ? "Открыть чат" : undefined}>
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
        {!canRead && indicator}
      </button>
      {canRead && <button className="fp-show-review" title="Открыть разбор" aria-label={"Разбор · " + r.name} onClick={pick}>
        {indicator}
      </button>}
    </div>
  );
}
