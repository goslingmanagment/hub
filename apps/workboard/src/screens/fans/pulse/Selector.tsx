import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router";
import { useIsFetching, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, ChevronDown, ChevronRight, RotateCw, History } from "lucide-react";
import { SPENDER_TIERS } from "@agency_hub_core/shared";
import type { FanPulsePage, FanPulsePages } from "@agency_hub_core/contracts";
import { Modal, Skeleton } from "@agency_hub_core/ui";
import { carryParams } from "@/shared/links";
import { when } from "../sources/model.js";
import type { Collection } from "./model.js";
import { directoryFigures, type Figures } from "./figures.js";
import { figuresQuery } from "./pageData.js";
import "./selector.css";

function Ranking({ stats, label, close }: { stats: Figures; label: string; close: () => void }) {
  const { loaded, total, awards, service, zero, legacy, legacyTotal, fans: count, visibleChats: withChat, chats, tiers, asOf } = stats;
  const active = stats.counts.all ?? 0;
  return (
    <Modal title={"Сверка с рейтингом · " + label} onClose={close}>
      <div className="fp-inventory">
        <dl>
          <dt>В рейтинге Spenders</dt>
          <dd>{loaded === total ? total : loaded + " из " + total}</dd>
          <dt>Служебные аккаунты</dt><dd>−{service}</dd>
          <dt>Только призы</dt><dd>−{awards}</dd>
          <dt>Без трат</dt><dd>−{zero}</dd>
          <dt>Нет подтверждённого доступа</dt><dd>−{count - legacy - active}</dd>
          <dt>Видимых</dt><dd>{active}</dd>
          <dt>Из них с чатом</dt><dd>{withChat}</dd>
          <dt>В архиве отдельно</dt><dd>{legacyTotal > legacy ? legacy + " из " + legacyTotal : legacy}</dd>
          <dt>Видимы без чата</dt><dd>{active - withChat}</dd>
          <dt>С чатом, включая архив</dt><dd>{chats}</dd>
          <dt>Всего в Пульсе</dt><dd>{count}</dd>
        </dl>
        <table className="fp-tiers"><thead><tr><th>Группа</th><th>В рейтинге</th><th>Видны</th></tr></thead>
          <tbody>{tiers.map((tier, i) => <tr key={i}>
            <th>{SPENDER_TIERS[i]?.name === "Micro" ? "До $25" : SPENDER_TIERS[i]?.name}</th>
            <td>{tier.total}</td><td>{tier.total - tier.unavailable}</td></tr>)}</tbody>
        </table>
        <p>Суммы до комиссии за всё время на этой странице. До 1 000 записей рейтинга и до 1 000 архивных.</p>
        <p>Данные Hub на {when(asOf)} МСК</p>
      </div>
    </Modal>
  );
}

export function Coverage({ board, page }: { board: Figures; page: string }) {
  const [open, show] = useState(false);
  return (
    <>
      <button className="fp-coverage" aria-haspopup="dialog" onClick={() => show(true)}>
        Видны {board.counts.all ?? 0} из {board.loaded}
        <ChevronDown size={14} />
      </button>
      {open && <Ranking stats={board} label={page} close={() => show(false)} />}
    </>
  );
}

const network = (page: FanPulsePage) => page.platform === "fansly" ? "Fansly" : "OnlyFans";

function Network({ page }: { page: FanPulsePage }) {
  return (
    <span className="fp-network" data-platform={page.platform} aria-label={network(page)} role="img">
      {page.platform === "fansly" ? "F" : "OF"}
    </span>
  );
}

function pulseParams(params: URLSearchParams, label: string, view?: Collection) {
  const next = carryParams(params);
  next.set("pulsePage", label);
  if (view) next.set("queue", view);
  return next;
}

const modelsOf = (pages: FanPulsePage[]) => [...new Set(pages.map((page) => page.model))];

export function PageIdentity({ page, pages, queue }: {
  page: FanPulsePage; pages: FanPulsePage[]; queue: Collection | undefined;
}) {
  const [params, go] = useSearchParams();
  return (
    <>
      <Link className="fp-back" to={{ search: carryParams(params).toString() }} state={{ restoreScroll: true }} aria-label="Все страницы">
        <ArrowLeft size={17} /> <span>Страницы</span>
      </Link>
      <Network page={page} />
      <div className="fp-account">
        <h1>@{page.account}{pages.length > 1 && <ChevronDown size={17} />}</h1>
        <span>{page.model} · {page.pageLabel}</span>
        {pages.length > 1 && (
          <select aria-label="Сменить страницу" value={page.pageLabel}
            onChange={(e) => go(pulseParams(params, e.target.value, queue))}>
            {modelsOf(pages).map((model) => (
              <optgroup key={model} label={model}>
                {pages.filter((p) => p.model === model).map((p) =>
                  <option value={p.pageLabel} key={p.pageLabel}>{p.pageLabel} · {network(p)} · @{p.account}</option>
                )}
              </optgroup>
            ))}
          </select>
        )}
      </div>
    </>
  );
}

const metrics = {
  shift: "На смену", answer: "Ответить", return: "Вернуть", risk: "Риск потери", all: "Видны",
  whaleRisk: "Киты в риске", whales: "Киты от $600", written: "Я писал · 30 дн.", personal: "Личное",
  mine: "Мои задания", reviewed: "Ручной разбор", tips: "Чаевые · 7 дн.", pause: "Пауза", archive: "Архив",
} satisfies Partial<Record<Collection, string>>;
const headings = { ...metrics, ranking: "Spenders" };
type Column = keyof typeof headings;
const layouts = {
  wide: ["shift", "answer", "return", "risk", "compare", "all", "ranking"],
  medium: ["shift", "answer", "risk", "compare", "ranking"],
  small: ["shift", "answer", "compare"],
  mini: ["shift", "compare"],
} as const;

function useColumns(preferred: Column) {
  const box = useRef<HTMLElement>(null);
  const [size, setSize] = useState<keyof typeof layouts>("wide");
  useLayoutEffect(() => {
    const node = box.current;
    if (!node) return;
    const fit = () => {
      const w = node.clientWidth;
      setSize(w < 335 ? "mini" : w < 520 ? "small" : w < 665 ? "medium" : "wide");
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  // Any group that no longer has a dedicated column stays reachable in the comparison menu.
  const layout: readonly (Column | "compare")[] = layouts[size];
  const choices = (Object.keys(headings) as Column[]).filter((key) => !layout.includes(key));
  const metric = choices.includes(preferred) ? preferred : "whaleRisk";
  const columns = layout.map((key) => key === "compare" ? metric : key);
  return { box, size, columns, choices, metric };
}

/** The group compared outlives a visit to a page; the figures are the directory's or the query client's. */
export function useOverview() {
  const [metric, compare] = useState<Column>("whaleRisk");
  return { metric, compare };
}
type Overview = ReturnType<typeof useOverview>;

function Compare({ metric, compare, choices }: { metric: Column; compare: (c: Column) => void; choices: Column[] }) {
  return (
    <label className="fp-compare">
      {headings[metric]} <ChevronDown size={14} />
      <select value={metric} aria-label="Сравнить по группе" onChange={(e) => compare(e.target.value as Column)}>
        {choices.map((key) => <option key={key} value={key}>{headings[key]}</option>)}
      </select>
    </label>
  );
}

type Listed = FanPulsePages["pages"][number];
type DirectoryProps = {
  pages: Listed[];
  user: number;
  last: string | undefined;
  queue: Collection | undefined;
  overview: Overview;
  controls: ReactNode;
  reload: () => void;
};

export function PageSelector(props: DirectoryProps) {
  const { controls, user, pages, reload } = props;
  const [revision, reset] = useState(0);
  const client = useQueryClient();
  const updating = useIsFetching({ queryKey: ["fanPulseList", user] }) > 0;
  useEffect(() => {
    document.title = "Страницы — Реактивация — Workboard";
  }, []);
  const refresh = () => {
    reload();
    for (const page of pages) client.removeQueries({ queryKey: figuresQuery(user, page.pageLabel).queryKey, exact: true });
    reset((n) => n + 1);
  };
  return (
    <div className="wb-content fp-content fp-directory">
      <header className="fp-heading">
        <h1>Страницы <small>{pages.length}</small></h1>
        <div className="fp-page">
          {controls}
          <button aria-label="Обновить сводку" title="Обновить сводку" onClick={refresh} disabled={updating} aria-busy={updating}>
            <RotateCw size={16} />
          </button>
        </div>
      </header>
      <Directory key={JSON.stringify([revision, pages.map((p) => p.pageLabel)])} {...props} />
    </div>
  );
}

function Directory({ pages, user, last, queue, overview }: DirectoryProps) {
  const [params] = useSearchParams();
  const model = params.get("pulseModel");
  const target = pages.find((p) => p.model === model) ?? pages.find((p) => p.pageLabel === params.get("page"))
    ?? pages.find((p) => p.pageLabel === last);
  const [done, finish] = useState<ReadonlySet<string>>(() => new Set());
  const ready = useCallback((label: string) => finish((prior) => prior.has(label) ? prior : new Set([...prior, label])), []);
  // The directory brings the figures. A page it had none of is asked about on its own, one at a time: that leaves an
  // analytics slot for the page opened by a click.
  const waiting = (page: Listed) => !done.has(page.pageLabel) && !directoryFigures(page);
  const pending = target && waiting(target) ? target : pages.find(waiting);
  const { box, size, columns, choices, metric } = useColumns(overview.metric);
  return (
    <nav ref={box} className="fp-roster" data-size={size} aria-label="Страницы моделей">
      <div className="fp-roster-head">
        <span>Модель</span>
        <div className="fp-roster-grid">
          <span>Страница</span>
          {columns.map((key) => key === metric ?
            <Compare metric={metric} choices={choices} compare={overview.compare} key="metric" /> :
            <span key={key}>{headings[key]}</span>)}
        </div>
      </div>
      {modelsOf(pages).map((name, i) => (
        <section className="fp-roster-group" key={name} data-color={i % 4} aria-label={name}>
          <h2><span aria-hidden>{name.split(/\s+/).slice(0, 2).map((word) => word[0]).join("").toUpperCase()}</span>{name}</h2>
          <div>
            {pages.filter((p) => p.model === name).map((page) =>
              <PageSummary key={page.pageLabel} page={page} user={user} queue={queue}
                recent={page.pageLabel === last} target={page === target} columns={columns}
                enabled={page === pending || done.has(page.pageLabel)} ready={ready} />
            )}
          </div>
        </section>
      ))}
    </nav>
  );
}

function PageSummary({ page, user, queue, recent, target, enabled, columns, ready }: {
  page: Listed; user: number; queue: Collection | undefined; recent: boolean; target: boolean;
  enabled: boolean; columns: Column[]; ready: (label: string) => void;
}) {
  const [params] = useSearchParams();
  const { pageLabel } = page;
  const known = directoryFigures(page);
  const result = useQuery({
    ...figuresQuery(user, pageLabel), enabled: enabled && !known, refetchOnWindowFocus: false, refetchOnReconnect: false,
  });
  const failed = result.isError || result.isPaused;
  const data = known ?? (failed ? undefined : result.data);
  useEffect(() => {
    if (enabled && !result.isFetching && (data || failed)) ready(pageLabel);
  }, [enabled, result.isFetching, data, failed, ready, pageLabel]);
  const title = page.model + " · " + network(page) + " · @" + page.account + " · " + pageLabel;
  return (
    <div className="fp-roster-row fp-roster-grid" data-target={target || undefined}>
      <Link className="fp-open" to={{ search: pulseParams(params, pageLabel, queue).toString() }} aria-label={title} title={title}>
        <Network page={page} />
        <span><b>{pageLabel}</b><small>@{page.account}</small></span>
        {recent && <History size={15} aria-label="Последняя открытая страница" />}
        <ChevronRight className="fp-enter" size={18} />
      </Link>
      {data ? (
        <Counts data={data} columns={columns} label={pageLabel} />
      ) : failed && !result.isFetching ? (
        <button className="fp-row-status" onClick={() => void result.refetch()}>
          <RotateCw size={14} /> Повторить загрузку
        </button>
      ) : (
        <div className="fp-row-status" role="status" aria-label="Загружаем сводку">
          <Skeleton height={12} width="100%" />
        </div>
      )}
    </div>
  );
}

function Counts({ data, columns, label }: { data: Figures; columns: Column[]; label: string }) {
  const [params] = useSearchParams();
  const [expanded, expand] = useState(false);
  return (
    <>
      {columns.map((key) => {
        if (key === "ranking") return (
          <button className="fp-count fp-ranking" key={key} aria-haspopup="dialog" onClick={() => expand(true)}
            aria-label={"Spenders · " + data.loaded + " · " + label} title={"Сверка с рейтингом · " + when(data.asOf) + " МСК"}>
            <b>{data.loaded} <ChevronDown size={13} /></b>
          </button>
        );
        const n = data.counts[key] ?? 0;
        const name = metrics[key] + " · " + n + " · " + label;
        return n ? (
          <Link className="fp-count" key={key} data-metric={key} title={name} aria-label={name}
            to={{ search: pulseParams(params, label, key).toString() }}><b>{n}</b></Link>
        ) : <span className="fp-count" aria-label={name} key={key}><b>0</b></span>;
      })}
      {expanded && <Ranking stats={data} label={label} close={() => expand(false)} />}
    </>
  );
}
