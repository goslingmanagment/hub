import { startTransition, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useSearchParams, Link } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import {
  ArrowDownWideNarrow,
  Layers,
  Radar,
  RotateCw,
  Clock3,
  ChevronDown,
  Eye,
  EyeOff,
  Radio,
  Search,
  X,
} from "lucide-react";
import { FileSearch, MessageCircleReply, ListChecks } from "@agency_hub_core/ui/icons";
import type { FanPulseCounts, FanPulsePages } from "@agency_hub_core/contracts";
import { pulseNeedsReview } from "@agency_hub_core/shared";
import { carryParams } from "@/shared/links";
import { part, PartPlace } from "@/shared/part";
import { ScreenHeader } from "@/shared/ScreenHeader";
import { usePulsePages, useSourceLinks } from "@/shared/reactivation";
import { useMe } from "@/shared/useMe";
import { useAnswer } from "@/shared/rows/useBuilt";
import { contactDesk } from "./contact/data.js";
import { PageSelector, PageIdentity, Coverage, useOverview } from "./Selector.js";
import { directoryFigures } from "./figures.js";
import { historiesKey, usePulseDesk } from "./pageData.js";
import { useBookmarks, useMask } from "./bookmarks.js";
import { PulseStudy } from "./PulseStudy.js";
import { Details } from "./Details.js";
import { Roster, type Column } from "./Roster.js";
import { accessLost, when } from "../sources/model.js";
import {
  compare,
  fanIdentity,
  marked,
  markKey,
  sortLabels,
  visible,
  type Collection,
  type Collections,
  type Mark,
  type PulseBoard,
  type Row,
  type Sort,
} from "./model.js";
import "./pulse.css";
import "./context.css";
import { AppliedFilters, FilterButtons, Segments } from "./FilterControls.js";
import { applied, fields, filtered, initial, matches, receiptKinds, segmentsFor, type Filters } from "./filters.js";

const receiptKeys = Object.keys(receiptKinds) as (keyof typeof receiptKinds)[];

export const Sources = part(() =>
  import("../sources/index.js").then(({ ReactivationScreen }) => ({ default: ReactivationScreen })),
);

// Remember a recent page for the highlight only. A visit never skips the directory.
const lastPages = new Map<number, string>();

const ContactScreen = part(() => import("./contact/index.js"));

function Modes({ sources, hasSources = true }: { sources: boolean; hasSources?: boolean }) {
  const [params] = useSearchParams();
  const current = sources ? "sources" : params.get("mode") ?? "spenders";
  const label = params.get("pulsePage");
  const queue = requestedQueue(params);
  const modes = { spenders: "Спендеры", contact: "Диалоги", compare: "Сравнить", sources: "Источники" };
  return <nav className="fp-modes" aria-label="Режим реактивации">
    {Object.entries(modes).map(([key, title]) => {
      if (key === "sources" && !hasSources) return null;
      if (key === current) return <span key={key} aria-current="page">{title}</span>;
      const next = carryParams(params);
      if (label) next.set("pulsePage", label);
      if (label && queue) next.set("queue", queue);
      if (key !== "spenders") next.set("mode", key);
      if (key === "compare" || key === "contact") {
        for (const field of ["section", "pair", "diff", "whales", "unseen", "mine"]) {
          if (params.get(field)) next.set(field, params.get(field)!);
        }
        if (key === "compare" && !next.has("pair") && queue && ["answer", "reconnect", "risk", "check", "pause"].includes(queue)) {
          next.set("pair", queue);
        }
      }
      return <Link key={key} to={{ search: next.toString() }}>{title}</Link>;
    })}
  </nav>;
}

export function PulseScreen() {
  const { user, canReactivate, query: { refetch: refreshMe } } = useMe();
  const [params, setParams] = useSearchParams();
  const pages = usePulsePages(canReactivate);
  const links = useSourceLinks(canReactivate);
  const privacy = useMask();
  const overview = useOverview();
  const directory = pages.data?.pages ?? [];
  const changed = !!pages.data && (pages.data.userId !== user?.id || pages.data.role !== user.role);
  useEffect(() => { if (changed) void refreshMe(); }, [changed, refreshMe]);
  const hasSources = !!links.data?.sources.length;
  const requested = params.has("pulsePage") || params.has("pulseModel");
  const source = params.has("source") || params.get("mode") === "sources" ||
    (!requested && pages.data !== undefined && !directory.length && hasSources);
  // Start the reader's actual data request alongside the lazy code for the two contact modes.
  const contact = params.get("mode") === "contact" || params.get("mode") === "compare";
  const label = params.get("pulsePage");
  const open = canReactivate && user && !changed && !source && contact && directory.length && (label === null || directory.some((p) => p.pageLabel === label));
  const conversations = useAnswer(contactDesk, open ? { labels: label ? [label] : directory.map((p) => p.pageLabel) } : null);
  if (changed) return <div className="fp-blank" role="status" aria-busy>Проверяем доступ…</div>;
  if (!canReactivate || !user) return <Sources />;
  if (source) return <Sources modes={directory.length ? <Modes sources /> : undefined} privacy={privacy} />;
  const page = directory.find((p) => p.pageLabel === label);
  const refresh = () => {
    void pages.refetch();
    void links.refetch();
  };
  if (open) {
    return <PartPlace fallback={<div className="fp-blank" role="status" aria-busy>Сверяем переписку и данные команды…</div>}>
      <ContactScreen key={user.id} data={conversations} pages={directory} user={user.id} mask={privacy.mask} refresh={refresh}
        controls={<><Modes sources={false} hasSources={hasSources} /><MaskControl {...privacy} /></>} />
    </PartPlace>;
  }
  if (!params.has("pulsePage") && directory.length) {
    return (
      <PageSelector
        key={user.id}
        busy={pages.isFetching}
        pages={directory}
        last={lastPages.get(user.id)}
        queue={requestedQueue(params)}
        overview={overview}
        mask={privacy.mask}
        controls={<>
          <Modes sources={false} hasSources={hasSources} />
          <MaskControl {...privacy} />
        </>}
        reload={refresh}
      />
    );
  }
  if (!page)
    return (
      <>
        <ScreenHeader title="Реактивация" tabs={<Modes sources={false} hasSources={hasSources} />} />
        <div className="wb-content">
          <div className="fp-blank" role="status" aria-busy={pages.isPending}>
            {pages.isPending
              ? "Проверяем доступ…"
              : pages.isError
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
  const desk = usePulseDesk(pageLabel, user, queue, params.has("member"));
  useEffect(() => {
    document.title = "@" + page.account + " — Реактивация — Workboard";
    window.scrollTo(0, 0);
  }, [page.account, pageLabel]);
  const denied = accessLost(desk.error);
  const { view, board: data, groups } = desk;
  const figures = desk.figures ?? directoryFigures(page);
  useEffect(() => {
    if (data) lastPages.set(user, pageLabel);
  }, [user, pageLabel, data]);
  const refresh = () => {
    reload();
    void desk.refetch();
  };
  return (
    <div className="wb-content fp-content">
      <header className="fp-heading">
        <div className="fp-identity">
          <PageIdentity page={page} pages={pages} queue={queue} mask={mask} />
          {figures && <Coverage key={pageLabel} board={figures} page={pageLabel} />}
        </div>
        <div className="fp-page">
          <Modes sources={false} hasSources={hasSources} />
          {data && figures && <PulseStudy key={pageLabel} calibration={data.calibration} figures={figures} page={pageLabel} pending={desk.pending} mask={mask} />}
          <MaskControl mask={mask} toggle={toggle} />
          <button
            title="Обновить"
            aria-label="Обновить данные"
            disabled={desk.fetching}
            onClick={refresh}
          >
            <RotateCw size={16} />
          </button>
        </div>
      </header>
      <div className="fp-desk">
        {data && groups ? (
          <Board key={pageLabel} params={params} view={view} board={data} unmarked={groups} mask={mask} user={user}
            onSearch={desk.onSearch} retry={desk.error ? refresh : undefined} />
        ) : (
          <div className="fp-blank" role="status" aria-busy={desk.pending}>
            {denied ? <>Доступ к странице изменился<button onClick={refresh}>Повторить</button></>
              : <OnTheWay retry={desk.pending ? undefined : refresh} />}
          </div>
        )}
      </div>
    </div>
  );
}

/** The page's people are not here yet; `retry` — they did not come. */
const OnTheWay = ({ retry }: { retry: (() => void) | undefined }) => retry
  ? <>Не удалось обновить данные<button onClick={retry}>Повторить</button></>
  : <><Radio size={24} />Сверяем диалоги и покупки…</>;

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

function Board({ params, view, board, unmarked, mask, user, retry, onSearch }: {
  params: URLSearchParams; view: Collection; board: PulseBoard; unmarked: Collections; mask: boolean; user: number;
  /** The whole list did not come. */
  retry: (() => void) | undefined;
  onSearch: (() => void) | undefined;
}) {
  const [, setParams] = useSearchParams();
  const { isOwner } = useMe();
  const [conditions, setConditions] = useState<{ view: Collection; filters: Filters; segment: number }>();
  const [marks, setMarks] = useBookmarks(user, board.page.pageLabel, board.rows);
  const [query, setQuery] = useState("");
  const [lastRead, setLastRead] = useState<number>();
  const [limit, setLimit] = useState(60);
  const groups = useMemo(() => marked(unmarked, marks), [unmarked, marks]);
  // The marks of this tab are the browser's own.
  const done = useMemo(() => unmarked.shift.rows.reduce((n, r) => marks.get(markKey(r)) === "seen" ? n + 1 : n, 0), [unmarked, marks]);
  // Before the whole list (`usePulseDesk`): how many are in each queue, but for the marks of this tab, and whether this one's people are here.
  const told: Partial<Record<Collection, number>> | undefined = board.counts satisfies FanPulseCounts | undefined;
  const here = !told || board.queue === view;
  const size = (name: Collection) => {
    if (told?.[name] === undefined || (here && name === view)) return groups[name].rows.length;
    // A fan marked in another queue may belong to the shift too. Every marked row is present in this short answer.
    const markedHere = name === "shift" ? unmarked.shift.rows.length - groups.shift.rows.length : 0;
    return Math.max(0, told[name] - markedHere);
  };
  // These two can change just by the clock, between a directory update and the complete read.
  const count = (name: Collection) => told && (name === "tips" || name === "upcoming") ? "≈" + size(name) : size(name);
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
  const hint = segments[segment]?.[2];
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
    // The shift collection is already ordered by priority. Filtering keeps that order.
    if (view === "shift" && sort === "priority" && !reverse) return cut ? pool.filter(cut) : pool;
    return (cut ? pool.filter(cut) : [...pool]).sort(compare(sort, reverse));
  }, [pool, cut, view, sort, reverse]);
  const receipts = useMemo(() => {
    const counts = { total: 0, confirmed: 0, unmatched: 0, unresolved: 0 };
    if (view !== "whaleRisk" && view !== "sent") return counts;
    const sent: Filters = { ...filters, state: "sent" };
    for (const r of found) {
      if (!filtered(r, sent, marks) || (cut && !cut(r))) continue;
      counts.total++;
      for (const key of receiptKeys) if (receiptKinds[key](r)) counts[key]++;
    }
    return counts;
  }, [view, found, filters, marks, cut]);
  const asked = params.get("member");
  // Nothing of a fan's conversation outlives the desk.
  const client = useQueryClient();
  const { pageLabel } = board.page;
  useEffect(() => () => client.removeQueries({ queryKey: historiesKey(user, pageLabel) }), [client, user, pageLabel]);
  // Only an explicit member opens the reader. The last row is a return point, never a request for its history.
  const index = asked ? rows.findIndex((r) => String(r.member) === asked) : rows.findIndex((r) => r.member === lastRead);
  const row = asked ? rows[index] : undefined;
  const waiting = !!told && (!here || (!!key && !rows.length) || (!!asked && !row));
  const missing = asked && !row ? board.rows.find((r) => String(r.member) === asked) : undefined;
  const movedTo = view === "shift" && missing && visible(missing)
    ? missing.lane === "answer" ? "answer" : pulseNeedsReview(missing) ? "check" : undefined
    : undefined;
  const elsewhere = useMemo(() => {
    if (!key) return [];
    const shown = new Set(rows);
    // These three disjoint groups cover the authorised roster, including profiles no longer visible to the page.
    return (["all", "other", "archive"] as const).flatMap((name) => {
      const count = groups[name].rows.filter((r) => !shown.has(r) && matches(r, key, mask)).length;
      return count ? [{ name, count }] : [];
    });
  }, [key, rows, groups, mask]);
  const frozen = view === "reviewed" || view === "cohort";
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
  }
  const shownTo = Math.max(limit, index + 1);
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
            {extra.filter((v) => v !== "reconnect" || view === v || size(v) !== remaining).map((v) => (
              <option key={v} value={v}>
                {groups[v].label} · {count(v)}
              </option>
            ))}
          </select>
        </label>
      </nav>
      <div className="fp-shortcuts" role="group" aria-label="Быстрые списки">
        {(["access", "planned", "upcoming", "later", "whaleRisk", "afterGoal", "whales", "written", "mine", "reviewed", "cohort", "seen", "channel"] as const)
          .filter((name) => size(name) || name === view || name === "whaleRisk")
          .map((name) => <button key={name} onClick={() => select(name)} aria-pressed={view === name}>
            {name === "written" ? "Я писал лично" : name === "reviewed" ? "Разбор" : groups[name].label} <b>{count(name)}</b>
          </button>)}
      </div>
      <section className="fp-queue">
        <div className="fp-top">
          <div className="fp-band">
            <h2>
              {groups[view].label} <small aria-live="polite">{here ? rows.length : count(view)}</small>
            </h2>
            {here && view === "shift" && shiftTotal > 0 && (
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
          <div className="fp-tools" inert={!here}>
            <label>
              <Search size={16} />
              <input
                aria-label="Поиск по списку"
                placeholder={mask ? "Имена скрыты" : "Фан, тема, # или ссылка"}
                onFocus={onSearch}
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
            <FilterButtons owner={isOwner} filters={filters} replace={refine} marks={marks} rows={cut ? found.filter(cut) : found} />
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
        {receipts.total > 0 && ["any", "sent", "reconcile", ...receiptKeys].includes(filters.state) &&
          <div className="fp-frozen fp-receipts" role="group" aria-label="Отправки">
            Задания за 48 ч и незавершённые отправки · {receipts.total}
            {receiptKeys.map((key) => <button key={key} disabled={!receipts[key]} aria-pressed={filters.state === key}
              onClick={() => refine({ ...filters, state: filters.state === key ? "any" : key })}>
              {fields.state[1][key]} · {receipts[key]}</button>)}
          </div>}
        {view === "reconnect" && <div className="fp-frozen">
          Здесь видны и те диалоги из «На смену», которые вы просмотрели или отложили. Давние чаты для сверки есть в «Проверить» → «Давние 90+ д».
        </div>}
        {view === "planned" && <div className="fp-frozen">
          Назначенные проверки видны всем, кто работает со страницей. После проверки снимите дату или выберите новую.
        </div>}
        {view === "pause" && <div className="fp-frozen">
          Пока ждём, повторно писать не нужно. В «Сверить сроки» видны просроченные задания и переносы за пределы кампании. Время по Москве.
        </div>}
        {view === "afterGoal" && <div className="fp-frozen">
          В чате есть ссылка на сбор. С тех пор личных сообщений в истории нет. Сверьте срок проверки. На входящие отвечайте сразу.
        </div>}
        {frozen && here && <div className="fp-frozen">
          {view === "reviewed" ? "Исходы ручного разбора" : "Все киты на дату среза"} · {when(groups[view].rows[0]?.review?.checkpoint?.at ?? null)} МСК.
          В списке сохранены и те, кто уже вышел из риска.
        </div>}
        {asked && !row && !told && <div className="fp-moved" role="status">
          {movedTo ? `Диалог теперь во вкладке «${groups[movedTo].label}».` : missing ? "Этот диалог теперь вне выборки." : "Диалог недоступен на этой странице."}
          {missing && <button onClick={() => select(movedTo ?? (visible(missing) ? "all" : missing.account === "legacy" ? "archive" : "other"), missing.member)}>
            Открыть {fanIdentity(missing, mask).label}</button>}
          <button onClick={() => update(view, undefined, true)}>К списку</button>
        </div>}
        {elsewhere.length > 0 && !told && <div className="fp-moved" role="status">
          Совпадения вне выборки
          {elsewhere.map(({ name, count }) => <button key={name} onClick={() => select(name, undefined, true)}>
            {groups[name].label} · {count}</button>)}
        </div>}
        <AppliedFilters filters={filters} replace={refine} />
        {here && <Segments view={view} segments={segments} rows={pool} active={segment} onChange={(i) => refine(filters, i)} />}
        {hint && <div className="fp-frozen" role="status">{hint}</div>}
        <div ref={list} className="fp-list">
          {here && rows.length > 0 && <Roster pageLabel={board.page.pageLabel}
            rows={rows} shownTo={shownTo} groupByPriority={view === "shift" || view === "answer" || view === "check"} asOf={board.asOf} frozen={frozen}
            mask={mask} marks={marks} picked={index} sort={sort} reverse={reverse} sortBy={sortBy}
            open={(r) => update(view, r.member, !!asked)} mark={mark} />}
          {told && !waiting && (!!key || retry) && <div className="fp-moved" role="status">
            {retry ? <OnTheWay retry={retry} /> : "Проверяем совпадения вне выборки…"}
          </div>}
          {waiting && <div className="fp-blank" role="status" aria-busy={!retry}><OnTheWay retry={retry} /></div>}
          {!rows.length && !waiting && (
            <div className="fp-blank">
              {elsewhere.length ? "В этой выборке совпадений нет" : narrowed ? "По этим условиям никого не нашли"
                : view !== "shift" ? "В этой группе пока пусто" : done ? "Все диалоги смены просмотрены" : "Пока нет чатов, готовых к реактивации"}
              {narrowed ? (
                <button onClick={() => select(view)}>Сбросить условия</button>
              ) : view === "shift" && size("check") > 0 ? (
                <button onClick={() => select("check")}>Перейти к проверкам · {size("check")}</button>
              ) : (
                view !== "all" && <button onClick={() => select("all")}>Все видимые</button>
              )}
            </div>
          )}
          {shownTo < rows.length && (
            <button className="fp-earlier" onClick={() => setLimit(shownTo + 60)}>
              Показать ещё · {rows.length - shownTo}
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
        count={rows.length}
        close={() => update(view, undefined, true)}
        step={step}
      />}
    </>
  );
}
