import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router";
import { ArrowLeft, ChevronDown, ChevronRight, RotateCw, History } from "lucide-react";
import { SPENDER_TIERS } from "@agency_hub_core/shared";
import type { FanPulsePage, FanPulsePages } from "@agency_hub_core/contracts";
import { Modal, Skeleton } from "@agency_hub_core/ui";
import { carryParams } from "@/shared/links";
import { useTeamPeople } from "@/shared/people";
import type { PulseDirectoryRead } from "@/shared/reactivation";
import { useMe } from "@/shared/useMe";
import { when } from "../sources/model.js";
import type { Collection } from "./model.js";
import { askWhileCounting, directoryFigures, type Figures } from "./figures.js";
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
          <dt>Страница не видит профиль</dt><dd>−{count - legacy - active}</dd>
          <dt>Из них сверить доступ</dt><dd>{stats.counts.access ?? "—"}</dd>
          <dt>Видимых профилей</dt><dd>{active}</dd>
          <dt>Из них с чатом</dt><dd>{withChat}</dd>
          <dt>В архиве отдельно</dt><dd>{legacyTotal > legacy ? legacy + " из " + legacyTotal : legacy}</dd>
          <dt>Видимы без чата</dt><dd>{active - withChat}</dd>
          <dt>Писать нельзя, включая тех, у кого нет чата</dt><dd>{stats.counts.channel ?? "—"}</dd>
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
  shift: "На смену", reconnect: "Пора написать", answer: "Ответить", return: "Вернуть", risk: "По сроку", all: "Видны",
  whaleRisk: "Киты в риске", whales: "Киты от $600", written: "Я писал · 30 дн.", personal: "Личное",
  mine: "Мои задания", reviewed: "Ручной разбор", tips: "Чаевые · 7 дн.", pause: "Пауза", archive: "Архив",
  access: "Сверить доступ", channel: "Чат недоступен", other: "Вне доступа",
} satisfies Partial<Record<Collection, string>>;
const headings = { ...metrics, ranking: "Spenders" };
type Column = keyof typeof headings;
const layouts = {
  wide: ["shift", "risk", "answer", "pause", "compare", "all", "ranking"],
  medium: ["shift", "risk", "answer", "compare", "ranking"],
  small: ["shift", "risk", "compare"],
  mini: ["shift", "risk"],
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

/** The group compared outlives a visit to a page; the figures are the directory's. */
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
  last: string | undefined;
  queue: Collection | undefined;
  overview: Overview;
};

/**
 * Whether the figures the directory came without are still on their way. Hub counts them behind its answer, so the
 * directory is asked again every second and a half until every page has them, the screen is left (a page opened too) or
 * twenty seconds have passed: from then on a person asks (`again`).
 */
function useCounting({ data, isError, isFetching, refetch }: PulseDirectoryRead, reload: () => void) {
  const counting = data?.counting === true;
  const [round, start] = useState(0);
  const [lateRound, setLate] = useState<number>();
  useEffect(() => {
    if (!counting) return;
    const stop = askWhileCounting(() => void refetch({ cancelRefetch: false }), () => setLate(round));
    return () => {
      stop();
      setLate(undefined);
    };
  }, [counting, round, refetch]);
  const failed = data === undefined ? isError && !isFetching : counting && lateRound === round;
  return {
    failed, busy: isFetching || (counting && !failed),
    again: () => {
      reload();
      start((n) => n + 1);
    },
  };
}

export function PageSelector({ controls, reload, read, ...directory }: DirectoryProps & {
  controls: ReactNode; reload: () => void; read: PulseDirectoryRead;
}) {
  const { isOwner } = useMe();
  const { failed, busy, again } = useCounting(read, reload);
  useEffect(() => {
    document.title = "Страницы — Реактивация — Workboard";
  }, []);
  return (
    <div className="wb-content fp-content fp-directory">
      <header className="fp-heading">
        <h1>Страницы <small>{directory.pages.length}</small></h1>
        <div className="fp-page">
          {controls}
          <button aria-label="Обновить сводку" title="Обновить сводку" onClick={again} disabled={busy} aria-busy={busy}>
            <RotateCw size={16} />
          </button>
        </div>
      </header>
      {isOwner && <Unassigned pages={directory.pages} />}
      <Directory {...directory} failed={failed} again={again} />
    </div>
  );
}

/** A missing working assignment can leave a whole page unattended. A login's grants alone are not a working list. */
function Unassigned({ pages }: Pick<DirectoryProps, "pages">) {
  const [params] = useSearchParams();
  const registry = useTeamPeople();
  if (!registry.data || registry.isError || registry.isPaused) return null;
  const assigned = new Set(registry.data.people.flatMap((person) =>
    person.role === "chatter" && person.state !== "left" && person.logins.some((l) => l.role === "chatter" && l.state === "active")
      ? person.workingPages.map((p) => p.pageLabel) : []));
  const missing = pages.filter((p) => !assigned.has(p.pageLabel) && (p.counts?.shift ?? 0) > 0);
  if (!missing.length) return null;
  return (
    <aside className="fp-unassigned" aria-label="Страницы без чаттера">
      <strong>На смену без закреплённого чаттера</strong>
      {missing.map(({ pageLabel, counts }) =>
        <Link key={pageLabel} to={{ search: pulseParams(params, pageLabel, "shift").toString() }}>
          {pageLabel} · {counts?.shift}
        </Link>)}
      <Link to="/team">Рабочие страницы команды →</Link>
    </aside>
  );
}

function Directory({ pages, last, queue, overview, failed, again }: DirectoryProps & { failed: boolean; again: () => void }) {
  const [params] = useSearchParams();
  const model = params.get("pulseModel");
  const target = pages.find((p) => p.model === model) ?? pages.find((p) => p.pageLabel === params.get("page"))
    ?? pages.find((p) => p.pageLabel === last);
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
              <PageSummary key={page.pageLabel} page={page} queue={queue}
                recent={page.pageLabel === last} target={page === target} columns={columns} failed={failed} again={again} />
            )}
          </div>
        </section>
      ))}
    </nav>
  );
}

function PageSummary({ page, queue, recent, target, columns, failed, again }: {
  page: Listed; queue: Collection | undefined; recent: boolean; target: boolean; columns: Column[];
  failed: boolean; again: () => void;
}) {
  const [params] = useSearchParams();
  const { pageLabel } = page;
  const data = directoryFigures(page);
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
      ) : failed ? (
        <button className="fp-row-status" onClick={again}>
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
