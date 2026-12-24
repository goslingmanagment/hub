import { startTransition, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useSearchParams, Link } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import {
  ArrowDownWideNarrow,
  FileSearch,
  Layers,
  MessageCircleReply,
  Radar,
  RotateCw,
  Clock3,
  ChevronDown,
  Eye,
  EyeOff,
  ListChecks,
  Radio,
  Search,
  X,
} from "lucide-react";
import type { FanPulseCounts, FanPulseList, FanPulsePages } from "@agency_hub_core/contracts";
import { carryParams } from "@/shared/links";
import { part } from "@/shared/part";
import { ScreenHeader } from "@/shared/ScreenHeader";
import { usePulseScreenPages, useSourceLinks } from "@/shared/reactivation";
import { useMe } from "@/shared/useMe";
import { PageSelector, PageIdentity, Coverage, useOverview } from "./Selector.js";
import type { Figures } from "./figures.js";
import { historiesKey, usePulseDesk, type PulseDesk } from "./pageData.js";
import { hasBookmarks, useBookmarks, useMask } from "./bookmarks.js";
import { PulseStudy } from "./PulseStudy.js";
import { Details } from "./Details.js";
import { Roster, type Column } from "./Roster.js";
import { accessLost, clock, when } from "../sources/model.js";
import {
  collections,
  compare,
  markKey,
  shortName,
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
  const { pages, counted, refresh: readAgain } = usePulseScreenPages(user?.id, canReactivate, params);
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
    readAgain();
    void links.refetch();
  };
  if (!params.has("pulsePage") && directory.length) {
    return (
      <PageSelector
        key={user.id}
        read={counted}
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
      known={counted.data?.pages.find((p) => p.pageLabel === page.pageLabel)?.counts}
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
  known,
  pages,
  user,
  hasSources,
  mask,
  toggle,
  reload,
}: {
  params: URLSearchParams;
  page: FanPulsePages["pages"][number];
  /** The people in each queue as the directory last had them. */
  known: FanPulseCounts | undefined;
  pages: FanPulsePages["pages"];
  user: number;
  hasSources: boolean;
  mask: boolean;
  toggle: () => void;
  reload: () => void;
}) {
  const pageLabel = page.pageLabel;
  const queue = requestedQueue(params);
  const desk = usePulseDesk(user, pageLabel, known, queue);
  useEffect(() => {
    document.title = "@" + page.account + " — Реактивация — Workboard";
    window.scrollTo(0, 0);
  }, [page.account, pageLabel]);
  const denied = accessLost(desk.error);
  const { board: data, figures, readAt } = desk;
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
          {readAt && <small title={"Данные Hub на " + when(readAt) + " МСК"}>{clock(readAt)} МСК</small>}
        </div>
        <div className="fp-page">
          {hasSources && <Modes sources={false} />}
          {data && figures && <PulseStudy key={pageLabel} calibration={data.calibration} figures={figures} page={pageLabel} user={user} mask={mask} />}
          <MaskControl mask={mask} toggle={toggle} />
          <button
            title={readAt ? "Данные Hub на " + when(readAt) + " МСК" : "Обновить"}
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
  pause: Clock3,
  check: FileSearch,
  all: Layers,
};
const tileName = {
  shift: "На смену",
  risk: "По сроку",
  answer: "Ответить",
  pause: "Пауза",
  check: "Проверить",
  all: "Все",
};
const main = ["shift", "risk", "answer", "check", "pause", "all"] as const;
const extra = ["reconnect", "return", "personal", "whaleRisk", "afterGoal", "whales", "important", "written", "planned", "upcoming", "returns", "soon", "tips", "tasks", "mine",
  "guard", "sent", "cohort", "reviewed", "later", "seen", "access", "channel", "other", "archive"] as const;
const options: readonly Collection[] = [...main, ...extra];
const requestedQueue = (params: URLSearchParams) => options.find((opt) => params.get("queue") === opt);
const defaultSort = (view: Collection): Sort =>
  view === "tips" ? "tip" : view === "written" ? "author" : view === "upcoming" || view === "pause" ? "due" : "priority";

function Board({ params, desk, board, figures, mask, user }: {
  params: URLSearchParams; desk: PulseDesk; board: FanPulseList; figures: Figures; mask: boolean; user: number;
}) {
  const [, setParams] = useSearchParams();
  const { isOwner } = useMe();
  const [conditions, setConditions] = useState<{ view: Collection; filters: Filters; segment: number }>();
  const [marks, setMarks] = useBookmarks(user, board.page.pageLabel, board.rows, desk.whole);
  const [query, setQuery] = useState("");
  const [lastRead, setLastRead] = useState<number>();
  const [limit, setLimit] = useState(60);
  const groups = useMemo(() => collections(board.rows, marks, board.asOf), [board.rows, board.asOf, marks]);
  const { view, whole, complete, switching } = desk;
  // Hub's figures while a part of the page is here; the marks of this tab are the browser's own.
  const { done, marked } = useMemo(() => {
    const shifts = (rows: Row[]) => rows.reduce((n, r) => r.shift ? n + 1 : n, 0);
    const done = shifts(groups.seen.rows);
    return { done, marked: done + shifts(groups.later.rows) };
  }, [groups]);
  const size = (name: Collection) => {
    if (whole || name === "later" || name === "seen") return groups[name].rows.length;
    return Math.max(0, (figures.counts[name] ?? 0) - (name === "shift" ? marked : 0));
  };
  const [order, setOrder] = useState<{ view: Collection; sort: Sort; reverse?: boolean }>();
  const sort = order?.view === view ? order.sort : defaultSort(view);
  const reverse = order?.view === view && !!order.reverse;
  const sortBy = (column: Column) => {
    const next = column === "last" && sort === "last" ? "gap" : column;
    setOrder({ view, sort: next, reverse: next === sort && !reverse });
    setLastRead(undefined);
    setLimit(60);
  };
  const key = mask ? "" : query.trim().toLowerCase();
  const { filters, segment } = conditions?.view === view ? conditions : { filters: initial, segment: 0 };
  const hasFilters = applied(filters).length > 0;
  const narrowed = !!key || segment > 0 || hasFilters;
  const segments = useMemo(() => segmentsFor(view, board.page.platform, board.page.pageLabel, Date.parse(board.asOf)),
    [view, board.page.platform, board.page.pageLabel, board.asOf]);
  const cut = segment ? segments[segment]?.[1] : undefined;
  const found = useMemo(
    () => key ? groups[view].rows.filter((r) => matches(r, key, mask)) : groups[view].rows,
    [groups, view, key, mask],
  );
  const pool = useMemo(
    () => hasFilters ? found.filter((r) => filtered(r, filters, marks)) : found,
    [found, filters, hasFilters, marks],
  );
  const rows = useMemo(() => {
    if (switching) return [];
    // The shift collection is already ordered by priority. Filtering keeps that order.
    if (view === "shift" && sort === "priority" && !reverse) return cut ? pool.filter(cut) : pool;
    return (cut ? pool.filter(cut) : [...pool]).sort(compare(sort, reverse));
  }, [pool, cut, view, sort, reverse, switching]);
  const { receipts, verified, uncertain } = useMemo(() => {
    const counts = { receipts: 0, verified: 0, uncertain: 0 };
    if (view !== "whaleRisk" && view !== "sent") return counts;
    const sent: Filters = { ...filters, state: "sent" };
    for (const r of found) {
      if (!filtered(r, sent, marks) || (cut && !cut(r))) continue;
      counts.receipts++;
      if (confirmed(r)) counts.verified++;
      if (reconcile(r)) counts.uncertain++;
    }
    return counts;
  }, [view, found, filters, marks, cut]);
  const asked = params.get("member");
  // What the browser looks for among everyone: it is not to be found in the first part of a queue alone.
  const looking = !switching && !whole && (view === "seen" || view === "later"
    || (!!asked && !board.rows.some((r) => String(r.member) === asked)) || !!key
    || (!complete && (narrowed || sort !== "priority" || view === "whaleRisk" || view === "sent")) || hasBookmarks(user, board.page.pageLabel));
  const { needEveryone } = desk;
  // Nothing of a fan's conversation outlives the desk.
  const client = useQueryClient();
  const { pageLabel } = board.page;
  useEffect(() => () => client.removeQueries({ queryKey: historiesKey(user, pageLabel) }), [client, user, pageLabel]);
  useEffect(() => {
    if (looking) needEveryone();
  }, [looking]);
  const searching = !whole && looking && !desk.everyoneFailed;
  const partialResult = !complete && !switching && (narrowed || sort !== "priority" || view === "seen" || view === "later");
  // Only an explicit member opens the reader. The last row is a return point, never a request for its history.
  const index = asked ? rows.findIndex((r) => String(r.member) === asked) : rows.findIndex((r) => r.member === lastRead);
  const row = asked ? rows[index] : undefined;
  // The reader nears the end of the part: the next one comes before it is asked for.
  const nearEnd = !!row && !narrowed && desk.hasMore && index >= rows.length - 3;
  const { more: readOn } = desk;
  useEffect(() => {
    if (nearEnd) readOn();
  }, [nearEnd, rows.length]);
  const missing = asked && !row ? board.rows.find((r) => String(r.member) === asked) : undefined;
  const elsewhere = useMemo(() => {
    if (!key || !whole) return [];
    const shown = new Set(rows);
    // These three disjoint groups cover the authorised roster, including profiles no longer visible to the page.
    return (["all", "other", "archive"] as const).flatMap((name) => {
      const count = groups[name].rows.filter((r) => !shown.has(r) && matches(r, key, mask)).length;
      return count ? [{ name, count }] : [];
    });
  }, [key, whole, rows, groups, mask]);
  const frozen = view === "reviewed" || view === "cohort";
  // While another queue is read, the people on the desk stay, pale and out of reach: the list does not collapse.
  const settled = useRef<{ rows: Row[]; shownTo: number; frozen: boolean }>(undefined);
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (list.current) list.current.scrollTop = 0;
  }, [view, sort, reverse, key, conditions]);
  useEffect(() => {
    if (row) setLastRead(row.member);
    else if (!asked && lastRead !== undefined) {
      // After stepping through several fans the original opener is no longer the return point.
      const current = list.current?.querySelector<HTMLButtonElement>(".fp-person[aria-current=true]");
      current?.focus({ preventScroll: true });
      current?.scrollIntoView({ block: "nearest" });
    }
  }, [row?.member, asked, lastRead]);
  const update = (next: Collection, member?: number, replace = false) => {
    const changed = new URLSearchParams(params);
    changed.set("pulsePage", board.page.pageLabel);
    changed.set("queue", next);
    if (member === undefined) {
      changed.delete("member");
      changed.delete("chat");
    } else {
      changed.set("member", String(member));
      changed.set("chat", "1");
    }
    setParams(changed, { replace, preventScrollReset: true });
  };
  const select = (next: Collection, member?: number, keepQuery = false) => {
    if (!keepQuery) setQuery("");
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
  const mark = (fan: Row, value: Mark) => {
    const updated = new Map(marks);
    const id = markKey(fan);
    if (updated.get(id) === value) updated.delete(id);
    else updated.set(id, value);
    startTransition(() => {
      setMarks(updated);
      if (row?.member !== fan.member) return;
      const next = rows[index + 1] ?? rows[index - 1];
      if (view === "shift" || view === "later" || view === "seen" || filters.mark !== "any") {
        update(view, next?.member, true);
      } else if (next && updated.has(id)) update(view, next.member, true);
    });
  };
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
  useLayoutEffect(() => {
    if (!switching) settled.current = { rows, shownTo, frozen };
  });
  const held = switching && settled.current?.rows.length ? settled.current : undefined;
  const shown = held ?? { rows, shownTo, frozen };
  return (
    <>
      <nav className="fp-groups" aria-label="Группы спендеров">
        {main.map((v) => {
          const Icon = tileIcon[v];
          return (
            <button
              key={v}
              title={groups[v].label}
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
        {(["access", "planned", "upcoming", "later", "whaleRisk", "afterGoal", "whales", "written", "mine", "reviewed", "cohort", "seen", "channel"] as const)
          .filter((name) => size(name) || name === view || name === "whaleRisk")
          .map((name) => <button key={name} onClick={() => select(name)} aria-pressed={view === name}>
            {name === "written" ? "Я писал лично" : name === "reviewed" ? "Разбор" : groups[name].label} <b>{size(name)}</b>
          </button>)}
      </div>
      <section className="fp-queue">
        <div className="fp-top">
          <div className="fp-band">
            <h2>
              {groups[view].label} <small aria-live="polite">
                {partialResult ? searching ? "Сверяем весь список…" : "Загружена часть · " + rows.length : total}
              </small>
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
          {view === "access" && <p className="fp-access-note">Часть списка «Вне доступа». Hub перепроверяет профили. Новые сообщения и оплаты идут первыми. Пока не пишите.</p>}
          {view === "channel" && <p className="fp-access-note">Профиль виден, но отправка через эту страницу не подтверждена.</p>}
          {view === "other" && <p className="fp-access-note">{board.page.platform === "fansly"
            ? "Страница не видит профиль. Публичный поиск не подтверждает ни блокировку, ни удаление."
            : "OnlyFans не вернул профиль или сообщил о блокировке либо удалении."}</p>}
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
                <button aria-label="Очистить поиск" onClick={() => { setLastRead(undefined); setQuery(""); }}>
                  <X size={15} />
                </button>
              )}
            </label>
            <FilterButtons owner={isOwner} filters={filters} replace={refine} marks={marks} rows={cut ? found.filter(cut) : found}
              complete={whole || complete} onOpen={() => { if (!complete) needEveryone(); }} />
            <span className="fp-sort" title="Сортировка" data-active={sort !== defaultSort(view) || undefined}>
              <ArrowDownWideNarrow size={17} />
              <select aria-label="Сортировка" value={reverse ? "reverse" : sort} onChange={(e) => {
                setLastRead(undefined);
                setLimit(60);
                setOrder({ view, sort: e.target.value as Sort });
              }}>
                {reverse && <option value="reverse" disabled>{sort === "seen" ? "Давно не заходили" : sort === "team" ? "Недавно писала команда" : sortLabels[sort] + " ↑"}</option>}
                {Object.entries(sortLabels).map(([v, label]) => (
                  <option key={v} value={v}>{label}</option>
                ))}
              </select>
            </span>
          </div>
        </div>
        {receipts > 0 && ["any", "confirmed", "reconcile"].includes(filters.state) &&
          <div className="fp-frozen fp-receipts" role="group" aria-label="Отправки из заданий">
            Задания за 48 ч · {receipts}
            <button disabled={!verified} aria-pressed={filters.state === "confirmed"}
              onClick={() => refine({ ...filters, state: filters.state === "confirmed" ? "any" : "confirmed" })}>
              Совпали с чатом · {verified}</button>
            <button disabled={!uncertain} aria-pressed={filters.state === "reconcile"}
              onClick={() => refine({ ...filters, state: filters.state === "reconcile" ? "any" : "reconcile" })}>
              Сверить отправку · {uncertain}</button>
          </div>}
        {view === "reconnect" && <div className="fp-frozen">
          Здесь часть чатов без дополнительных проверок. Все наступившие сроки видны во вкладке «По сроку».
        </div>}
        {view === "planned" && <div className="fp-frozen">
          Назначенные проверки видны всем, кто работает со страницей. После проверки снимите дату или выберите новую.
        </div>}
        {view === "pause" && <div className="fp-frozen">
          Пока ждём, повторно писать не нужно. В «Сверить сроки» видны просроченные задания и переносы за пределы кампании. Время по Москве.
        </div>}
        {view === "check" && <div className="fp-frozen">
          «Сегодня из 90+» делит давние чаты на 60 дней для ручной проверки. Все они остаются в «Давние 90+ д». Сначала сверьте переписку.
        </div>}
        {view === "afterGoal" && <div className="fp-frozen">
          После личного разговора отправили ссылку на сбор. Новое обращение можно проверить через неделю. На входящие отвечайте сразу.
        </div>}
        {frozen && <div className="fp-frozen">
          {view === "reviewed" ? "Исходы ручного разбора" : "Все киты на дату среза"} · {when(groups[view].rows[0]?.review?.checkpoint?.at ?? null)} МСК.
          В списке сохранены и те, кто уже вышел из риска.
        </div>}
        {desk.everyoneFailed && looking && <div className="fp-moved" role="status">
          Не удалось просмотреть всю страницу. Показана только часть списка.
          <button onClick={desk.refetch}>Повторить</button>
        </div>}
        {asked && !row && !switching && !searching && (!desk.everyoneFailed || missing) && <div className="fp-moved" role="status">
          {missing ? "Этот диалог теперь вне выборки." : "Диалог недоступен на этой странице."}
          {missing && <button onClick={() => select(visible(missing) ? "all" : missing.account === "legacy" ? "archive" : "other", missing.member)}>
            Открыть {shortName(missing, mask)}</button>}
          <button onClick={() => update(view, undefined, true)}>К списку</button>
        </div>}
        {elsewhere.length > 0 && <div className="fp-moved" role="status">
          Совпадения вне выборки
          {elsewhere.map(({ name, count }) => <button key={name} onClick={() => select(name, undefined, true)}>
            {groups[name].label} · {count}</button>)}
        </div>}
        <AppliedFilters filters={filters} replace={refine} />
        <Segments view={view} segments={segments} rows={pool} complete={complete} active={segment} onChange={(i) => refine(filters, i)} />
        {held && <p className="ui-sr-only" role="status">Загружаем список…</p>}
        <div ref={list} className="fp-list" inert={!!held} aria-busy={!!held || searching}>
          {shown.rows.length > 0 && <Roster user={user} pageLabel={board.page.pageLabel} searching={searching || !!held}
            rows={shown.rows.slice(0, shown.shownTo)} asOf={board.asOf} frozen={shown.frozen}
            mask={mask} marks={marks} picked={index} sort={sort} reverse={reverse} sortBy={sortBy}
            open={(r) => update(view, r.member, !!asked)} mark={mark} />}
          {!shown.rows.length && (switching || searching) && <div className="fp-blank" role="status">{switching ? "Загружаем список…" : "Ищем по всей странице…"}</div>}
          {!rows.length && !switching && !searching && !(desk.everyoneFailed && looking) && (
            <div className="fp-blank">
              {elsewhere.length ? "В этой выборке совпадений нет" : narrowed ? "По этим условиям никого не нашли" : view === "shift" && done ? "Все диалоги смены просмотрены" : "В этой группе пока пусто"}
              {narrowed ? (
                <button onClick={() => select(view)}>Сбросить условия</button>
              ) : (
                view !== "all" && <button onClick={() => select("all")}>Все видимые</button>
              )}
            </div>
          )}
          {(shownTo < rows.length || (!partialResult && desk.hasMore && rows.length > 0)) && (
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
      {row && <Details
        row={row}
        board={board}
        user={user}
        mask={mask}
        mark={marks.get(markKey(row))}
        setMark={(value) => mark(row, value)}
        index={index}
        ahead={rows[index + 1]}
        count={total}
        partialResult={partialResult}
        close={() => update(view, undefined, true)}
        step={step}
      />}
    </>
  );
}
