import { lazy, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams, Link } from "react-router";
import { useQuery } from "@tanstack/react-query";
import {
  ArrowLeft,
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
import { ScreenHeader } from "@/shared/ScreenHeader";
import { usePulsePages, useSourceLinks } from "@/shared/reactivation";
import { useMe } from "@/shared/useMe";
import { Selector, Inventory } from "./Selector.js";
import { pageQuery } from "./pageData.js";
import { useBookmarks, useMask } from "./bookmarks.js";
import { Details, ActivityBars } from "./Details.js";
import { accessLost, usd, when } from "../sources/model.js";
import {
  collections,
  compare,
  elapsed,
  lanes,
  lastIsFan,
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
import { AppliedFilters, FilterButtons, Segments } from "./FilterControls.js";
import { applied, filtered, initial, matches, segmentsFor, type Filters } from "./filters.js";

const Sources = lazy(() =>
  import("../sources/index.js").then(({ ReactivationScreen }) => ({ default: ReactivationScreen })),
);

function Modes({ sources }: { sources: boolean }) {
  return (
    <nav className="fp-modes" aria-label="Режим реактивации">
      <Link to="/reactivation" aria-current={!sources ? "page" : undefined}>
        Спендеры
      </Link>
      <Link to="/reactivation?mode=sources" aria-current={sources ? "page" : undefined}>
        Источники
      </Link>
    </nav>
  );
}

export function PulseScreen() {
  const { user, canReactivate } = useMe();
  const [params, setParams] = useSearchParams();
  const pages = usePulsePages(user?.id, canReactivate, true);
  const links = useSourceLinks(user?.id, canReactivate);
  const privacy = useMask();
  const directory = pages.isError || pages.isPaused ? [] : (pages.data?.pages ?? []);
  const hasSources = !!links.data?.sources.length && !links.isError;
  const source =
    params.has("source") || params.get("mode") === "sources" || (!pages.isPending && !directory.length && hasSources);
  if (!canReactivate || !user) return <Sources />;
  if (source) return <Sources modes={directory.length ? <Modes sources /> : undefined} privacy={privacy} />;
  if (!params.has("pulsePage") && directory.length) {
    return <Selector directory={directory} user={user.id} extra={hasSources && <Modes sources={false} />} />;
  }
  const page = directory.find((p) => p.pageLabel === params.get("pulsePage"));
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
              <button onClick={() => setParams({})}>К доступным страницам</button>
            ) : (
              !pages.isPending && <button onClick={refresh}>Проверить ещё раз</button>
            )}
          </div>
        </div>
      </>
    );
  return (
    <Page
      key={user.id + ":" + page.pageLabel}
      page={page}
      pages={directory}
      user={user.id}
      hasSources={hasSources}
      {...privacy}
      reload={refresh}
    />
  );
}

function Page({
  page,
  pages,
  user,
  hasSources,
  mask,
  toggle,
  reload,
}: {
  page: FanPulsePage;
  pages: FanPulsePage[];
  user: number;
  hasSources: boolean;
  mask: boolean;
  toggle: () => void;
  reload: () => void;
}) {
  const [, setParams] = useSearchParams();
  const pageLabel = page.pageLabel;
  const list = useQuery(pageQuery(user, pageLabel));
  useEffect(() => {
    document.title = "@" + page.account + " — Пульс — Workboard β";
    window.scrollTo(0, 0);
  }, [page.account]);
  const denied = accessLost(list.error);
  const data = list.isError || list.isPaused ? undefined : list.data;
  const refresh = () => {
    reload();
    void list.refetch();
  };
  const names = [...new Set(pages.map((p) => p.model))];
  const maskTitle = mask ? "Показать имена и текст" : "Скрыть имена и текст";
  return (
    <div className="wb-content fp-content pulse-shell">
      <div className="desktitle">
        <div className="deskidentity">
          <div className="bread">
            <button onClick={() => setParams({})}>
              <ArrowLeft size={15} />
              Модели
            </button>
            <ChevronRight size={13} />
            <button onClick={() => setParams({ pulseModel: page.model })}>{page.model}</button>
          </div>
          <div className="deskname">
            <span className={"neticon " + page.platform} aria-hidden>
              {page.platform === "fansly" ? "F" : "OF"}
            </span>
            <h1>@{page.account}</h1>
            <label className="switchpage">
              {pageLabel}
              <ChevronDown size={14} />
              <select
                value={pageLabel}
                aria-label="Сменить страницу"
                onChange={(event) => setParams({ pulsePage: event.target.value })}
              >
                {names.map((name) => (
                  <optgroup key={name} label={name}>
                    {pages
                      .filter((p) => p.model === name)
                      .map((p) => (
                        <option key={p.pageLabel} value={p.pageLabel}>
                          {p.platform === "fansly" ? "Fansly" : "OnlyFans"} · @{p.account} · {p.pageLabel}
                        </option>
                      ))}
                  </optgroup>
                ))}
              </select>
            </label>
            {data && <Coverage board={data} />}
          </div>
        </div>
        <div className="fp-page">
          {hasSources && <Modes sources={false} />}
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
      </div>
      {data ? (
        <Board board={data} mask={mask} user={user} />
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
  );
}

function Coverage({ board }: { board: FanPulseList }) {
  const active = board.rows.filter(visible);
  return (
    <details className="fp-coverage">
      <summary>
        Spenders {board.loaded} · видны {active.length}
        <ChevronDown size={14} />
      </summary>
      <div>
        <b>Сверка с рейтингом</b>
        <Inventory board={board} />
        <p>Данные Hub на {when(board.asOf)} МСК</p>
      </div>
    </details>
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
const tileTone = {
  shift: "shift",
  risk: "risk",
  answer: "answer",
  return: "now",
  personal: "care",
  check: "check",
  all: "all",
};
const main = ["shift", "risk", "answer", "return", "personal", "check", "all"] as const;
const extra = ["whales", "soon", "tips", "tasks", "mine", "pause", "later", "seen", "other", "archive"] as const;
const options: readonly Collection[] = [...main, ...extra];

function Board({ board, mask, user }: { board: FanPulseList; mask: boolean; user: number }) {
  const [params, setParams] = useSearchParams();
  const { isOwner } = useMe();
  const [conditions, setConditions] = useState<{ view: Collection; filters: Filters; segment: number }>();
  const [marks, setMarks] = useBookmarks(user, board.page.pageLabel, board.rows);
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<Sort>("priority");
  const [limit, setLimit] = useState(60);
  const groups = useMemo(() => collections(board.rows, marks, board.asOf), [board.rows, board.asOf, marks]);
  const view = options.find((opt) => params.get("queue") === opt) ?? (groups.shift.rows.length ? "shift" : "all");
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
  const asked = params.get("member");
  const index = Math.max(
    0,
    rows.findIndex((r) => String(r.member) === asked),
  );
  const row = rows[index];
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const parent = list.current;
    const selected = parent?.querySelector<HTMLButtonElement>(".fp-person[aria-pressed=true]");
    if (!parent || !selected) return;
    const listBox = parent.getBoundingClientRect();
    const item = selected.getBoundingClientRect();
    if (item.top < listBox.top) parent.scrollTop += item.top - listBox.top;
    else if (item.bottom > listBox.bottom) parent.scrollTop += item.bottom - listBox.bottom;
  }, [row?.member, index, view, sort, conditions]);
  const update = (next: Collection, member?: number, replace = false) => {
    const changed = new URLSearchParams(params);
    changed.set("pulsePage", board.page.pageLabel);
    changed.set("queue", next);
    if (member === undefined) changed.delete("member");
    else changed.set("member", String(member));
    setParams(changed, { replace, preventScrollReset: true });
  };
  const select = (next: Collection) => {
    setQuery("");
    setLimit(60);
    setSort(next === "tips" ? "tip" : "priority");
    setConditions(undefined);
    update(next);
  };
  const refine = (value: Filters, nextSegment = segment) => {
    setConditions({ view, filters: value, segment: nextSegment });
    setLimit(60);
    if (asked) update(view, undefined, true);
  };
  const mark = (value: Mark) => {
    if (!row) return;
    const updated = new Map(marks);
    const id = markKey(row);
    if (updated.get(id) === value) updated.delete(id);
    else updated.set(id, value);
    setMarks(updated);
    const next = rows[index + 1] ?? rows[index - 1];
    if (next && updated.has(id)) update(view, next.member, true);
  };
  const done = groups.shift.rows.filter((r) => marks.get(markKey(r)) === "seen").length;
  const hints = {
    shift: done ? "Просмотрено " + done + " из " + groups.shift.rows.length : "По приоритету",
    risk: groups.risk.rows.filter((r) => r.important).length + " от $250",
    answer: "Фан написал",
    return: "Пора вернуться",
    personal: "Без продажи",
    check: "Есть вопросы",
    all: groups.all.rows.filter((r) => r.hasChat).length + " с чатом",
  };
  const more = !main.some((v) => v === view);
  function step(delta: 1 | -1) {
    const selected = rows[index + delta];
    if (selected) update(view, selected.member, true);
  }
  return (
    <>
      <nav className="quick actionnav with-care" aria-label="Группы спендеров">
        {main.map((v) => {
          const Icon = tileIcon[v];
          return (
            <button
              key={v}
              title={v === "personal" ? "Личное без продажи" : groups[v].label}
              aria-pressed={v === view}
              onClick={(e) => {
                select(v);
                e.currentTarget.scrollIntoView({ block: "nearest", inline: "nearest" });
              }}
              className={"qt tone " + tileTone[v]}
            >
              <span className="topline">
                <span className="qticon">
                  <Icon />
                </span>
                <span className="navname">{tileName[v]}</span>
                {v === "risk" && <span className="navshort">Риск</span>}
                <b>{groups[v].rows.length}</b>
              </span>
              <small>{hints[v]}</small>
            </button>
          );
        })}
        <label className="qt morelists" data-picked={more || undefined}>
          <span className="topline">
            <span>Ещё</span>
            <ChevronDown size={15} />
          </span>
          <small>{more ? groups[view].label + " · " + groups[view].rows.length : "Задания, паузы"}</small>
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
                  {done} / {groups.shift.rows.length}
                </b>
                <progress value={done} max={Math.max(1, groups.shift.rows.length)} aria-label="Просмотрено за смену" />
              </div>
            )}
          </div>
          <div className="fp-tools">
            <label>
              <Search size={16} />
              <input
                aria-label="Поиск по списку"
                placeholder={mask ? "Имена скрыты" : "Фан, чаттер или # в Spenders"}
                disabled={mask}
                value={mask ? "" : query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setLimit(60);
                }}
              />
              {key && (
                <button aria-label="Очистить поиск" onClick={() => setQuery("")}>
                  <X size={15} />
                </button>
              )}
            </label>
            <FilterButtons owner={isOwner} filters={filters} replace={refine} marks={marks} rows={cut ? found.filter(cut) : found} />
            <select aria-label="Сортировка" value={sort} onChange={(e) => setSort(e.target.value as Sort)}>
              {Object.entries(sortLabels).map(([v, label]) => (
                <option key={v} value={v}>
                  {label}
                </option>
              ))}
            </select>
          </div>
          <AppliedFilters filters={filters} replace={refine} />
          <Segments view={view} rows={pool} active={segment} onChange={(i) => refine(filters, i)} />
          <div className="fp-columns">
            <span>Фан · траты</span>
            <span>Диалог</span>
            <span>14 дней</span>
            <span>Действие</span>
          </div>
          <div ref={list} className="fp-list" key={view + sort + key + JSON.stringify(conditions)}>
            {rows.slice(0, Math.max(limit, index + 1)).map((r, i) => (
              <Person
                row={r}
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
                {narrowed ? "По этим условиям никого не нашли" : "В этой группе пока пусто"}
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
        {row ? (
          <Details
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
        ) : (
          <div className="fp-blank">Выберите диалог</div>
        )}
      </div>
    </>
  );
}

function Person({
  row: r,
  mask,
  picked,
  asOf,
  mark,
  pick,
}: {
  row: Row;
  mask: boolean;
  picked: boolean;
  asOf: string;
  mark: Mark | undefined;
  pick: () => void;
}) {
  return (
    <button className="fp-person" data-lane={r.lane} aria-pressed={picked} onClick={pick}>
      <span className="fp-name">
        <span className="fp-face" data-swatch={r.member % 6} aria-hidden>
          {mask ? "·" : r.name.trim().slice(0, 1).toLocaleUpperCase() || "?"}
        </span>
        <span>
          <b>{shortName(r, mask)}</b>
          <small>
            {usd(r.grossMills)} {r.important && <i>◆</i>}
          </small>
        </span>
      </span>
      <span>
        <b data-risk={risk(r) || undefined}>{r.recentReturn ? "Вернулся" : signalLabel[r.signal]}</b>
        <small>
          {r.lastIn ? elapsed(asOf, r.lastIn) + (r.median ? " · обычно " + r.median + " д" : "") : "Без входящих"}
        </small>
      </span>
      <ActivityBars row={r} />
      <span>
        <b className="fp-lane">{lanes[r.lane]}</b>
        <small>
          {r.queue?.mine
            ? "Моё задание"
            : r.queue
              ? "С заданием"
              : lastIsFan(r)
                ? "Писал фан"
                : mask
                  ? "Команда"
                  : r.author || "—"}
        </small>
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
