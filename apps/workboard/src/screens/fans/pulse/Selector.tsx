import { startTransition, useState, useEffect, useCallback, useMemo, useRef } from "react";
import { Link, useSearchParams } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown, RotateCw, TableProperties } from "lucide-react";
import { SPENDER_TIERS } from "@agency_hub_core/shared";
import type { FanPulseList, FanPulsePage } from "@agency_hub_core/contracts";
import { Modal, Skeleton } from "@agency_hub_core/ui";
import { carryParams } from "@/shared/links";
import { when } from "../sources/model.js";
import { collections, visible, type Collection } from "./model.js";
import { useBookmarks } from "./bookmarks.js";
import { pageQuery } from "./pageData.js";
import "./selector.css";

function Inventory({ board }: { board: FanPulseList }) {
  const { loaded, total, awards, service, zero, legacy, rows } = board;
  const active = rows.filter(visible);
  return (
    <div className="fp-inventory">
      <dl>
        <dt>В рейтинге Spenders</dt>
        <dd>{loaded === total ? total : loaded + " из " + total}</dd>
        <dt>Служебные аккаунты</dt>
        <dd>−{service}</dd>
        <dt>Только призы</dt>
        <dd>−{awards}</dd>
        <dt>Без трат</dt>
        <dd>−{zero}</dd>
        <dt>Нет подтверждённого доступа</dt>
        <dd>−{rows.length - legacy - active.length}</dd>
        <dt>Видимых</dt>
        <dd>{active.length}</dd>
        <dt>Из них с чатом</dt>
        <dd>{active.filter((r) => r.hasChat).length}</dd>
        <dt>В архиве отдельно</dt>
        <dd>{board.legacyTotal > legacy ? legacy + " из " + board.legacyTotal : legacy}</dd>
        <dt>Видимы без чата</dt><dd>{active.filter((r) => !r.hasChat).length}</dd>
        <dt>С чатом, включая архив</dt><dd>{rows.filter((r) => r.hasChat).length}</dd>
        <dt>Всего в Пульсе</dt><dd>{rows.length}</dd>
      </dl>
      <table className="fp-tiers"><thead><tr><th>Группа</th><th>В рейтинге</th><th>Видны</th></tr></thead>
        <tbody>{board.tiers.map((tier, i) => <tr key={i}>
          <th>{SPENDER_TIERS[i]?.name === "Micro" ? "До $25" : SPENDER_TIERS[i]?.name}</th>
          <td>{tier.total}</td><td>{tier.total - tier.unavailable}</td></tr>)}</tbody>
      </table>
      <p>Суммы до комиссии за всё время на этой странице. До 1 000 записей рейтинга и до 1 000 архивных.</p>
    </div>
  );
}

export function Coverage({ board }: { board: FanPulseList }) {
  const [open, show] = useState(false);
  return (
    <>
      <button className="fp-coverage" aria-haspopup="dialog" onClick={() => show(true)}>
        Видны {board.rows.filter(visible).length} из {board.loaded}
        <ChevronDown size={14} />
      </button>
      {open && (
        <Modal title={"Сверка с рейтингом · " + board.page.pageLabel} onClose={() => show(false)}>
          <Inventory board={board} />
          <p>Данные Hub на {when(board.asOf)} МСК</p>
        </Modal>
      )}
    </>
  );
}

const network = (page: FanPulsePage) => page.platform === "fansly" ? "Fansly" : "OnlyFans";

export function Network({ page }: { page: FanPulsePage }) {
  return (
    <span className="fp-network" data-platform={page.platform} aria-label={network(page)} role="img">
      {page.platform === "fansly" ? "F" : "OF"}
    </span>
  );
}

type Directory = { pages: FanPulsePage[]; active: string; user: number };

export function pulseParams(params: URLSearchParams, label: string, view?: Collection) {
  const next = carryParams(params);
  next.set("pulsePage", label);
  if (view) next.set("queue", view);
  return next;
}

export function PageSelector({ pages, active, user, queue, fromOverview }: Directory & {
  queue: Collection | undefined; fromOverview: Open;
}) {
  const [params] = useSearchParams();
  const [overview, show] = useState(false);
  const links = useRef<HTMLDivElement>(null);
  const models = [...new Set(pages.map((page) => page.model))];
  useEffect(() => {
    links.current?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [active]);
  return (
    <nav className="fp-pages" aria-label="Страницы моделей">
      <div className="fp-pages-head">
        <h2>Страницы <small>{pages.length}</small></h2>
        <button onClick={() => show(true)} aria-haspopup="dialog" title="Сравнить страницы">
          <TableProperties size={16} /> Сводка
        </button>
      </div>
      <div className="fp-pages-list" ref={links}>
        {models.map((model) => (
          <div className="fp-model" key={model} role="group" aria-label={model}>
            <h3>{model}</h3>
            {pages.filter((page) => page.model === model).map((page) => {
              const current = page.pageLabel === active;
              const next = current ? params : pulseParams(params, page.pageLabel, queue);
              const title = model + " · " + network(page) + " · @" + page.account + " · " + page.pageLabel;
              return (
                <Link
                  key={page.pageLabel}
                  to={{ search: next.toString() }}
                  aria-label={title}
                  title={title}
                  aria-current={current ? "page" : undefined}
                  preventScrollReset={current}
                >
                  <Network page={page} />
                  <span><b>{page.pageLabel}</b><small>@{page.account}</small></span>
                </Link>
              );
            })}
          </div>
        ))}
      </div>
      {overview && (
        <Overview pages={pages} active={active} user={user} close={() => show(false)}
          open={(label, view) => startTransition(() => {
            fromOverview(label, view);
            show(false);
          })} />
      )}
    </nav>
  );
}

const metrics = {
  shift: "На смену", answer: "Ответить", risk: "Риск", whaleRisk: "Киты в риске",
  whales: "Киты от $600", written: "Я писал · 30 дн.", personal: "Личное", mine: "Мои задания",
  reviewed: "Ручной разбор", tips: "Чаевые · 7 дн.", pause: "Пауза", archive: "Архив", all: "Видны",
} satisfies Partial<Record<Collection, string>>;
type Metric = keyof typeof metrics;
const comparisons: Metric[] = ["whaleRisk", "whales", "written", "personal", "mine", "reviewed", "tips", "pause", "archive"];

type Open = (label: string, view?: Collection) => void;

function Overview({ pages, active, user, close, open }: Directory & { close: () => void; open: Open }) {
  const [metric, setMetric] = useState<Metric>("whaleRisk");
  const columns: Metric[] = ["shift", "answer", "risk", metric, "all"];
  // Only an open overview reads other pages. Share the active query and fill two slots at a time.
  const [done, setDone] = useState<ReadonlySet<string>>(() => new Set());
  const ready = useCallback((key: string) => setDone((last) => (last.has(key) ? last : new Set([...last, key]))), []);
  const pending = [active, ...pages.map((p) => p.pageLabel).filter((label) => label !== active)]
    .filter((label) => !done.has(label)).slice(0, 2);
  return (
    <Modal title="Сводка по страницам" size="wide" onClose={close} className="fp-overview">
      <label className="fp-compare">
        Сравнить
        <select value={metric} onChange={(e) => setMetric(e.target.value as Metric)}>
          {comparisons.map((key) => <option key={key} value={key}>{metrics[key]}</option>)}
        </select>
      </label>
      <div className="fp-totals fp-totals-head" aria-hidden>
        <span>Страница</span>
        {columns.map((key) => <span key={key}>{metrics[key]}</span>)}
        <span>Spenders</span>
      </div>
      {pages.map((page) => (
        <PageSummary
          key={page.pageLabel}
          page={page}
          user={user}
          current={page.pageLabel === active}
          enabled={done.has(page.pageLabel) || pending.includes(page.pageLabel)}
          columns={columns}
          ready={ready}
          open={open}
        />
      ))}
      <p>Число открывает группу диалогов. В столбце Spenders можно сверить данные с рейтингом.</p>
    </Modal>
  );
}

function PageSummary({ page, user, current, enabled, columns, ready, open }: {
  page: FanPulsePage; user: number; current: boolean; enabled: boolean; columns: Metric[];
  ready: (label: string) => void; open: Open;
}) {
  const { pageLabel } = page;
  const result = useQuery({
    ...pageQuery(user, pageLabel), enabled, refetchInterval: false, refetchOnWindowFocus: false, refetchOnReconnect: false,
  });
  const finished = result.isSuccess || result.isError || result.isPaused;
  useEffect(() => {
    if (finished) ready(pageLabel);
  }, [finished, ready, pageLabel]);
  const data = result.isError || result.isPaused ? undefined : result.data;
  return (
    <div className="fp-totals" role="group" aria-label={pageLabel} data-current={current || undefined}>
      <button className="fp-summary-link" onClick={() => open(pageLabel)} title={"@" + page.account}>
        <Network page={page} /><span><b>{pageLabel}</b><small>{page.model}</small></span>
      </button>
      {data ? (
        <Counts board={data} columns={columns} user={user} open={open} />
      ) : finished ? (
        <button className="fp-summary-status" onClick={() => void result.refetch()}>
          <RotateCw size={14} /> Повторить загрузку
        </button>
      ) : (
        <div className="fp-summary-status" role="status" aria-label="Загружаем сводку">
          <Skeleton height={15} width="100%" />
        </div>
      )}
    </div>
  );
}

function Counts({ board, columns, user, open }: { board: FanPulseList; columns: Metric[]; user: number; open: Open }) {
  const [expanded, expand] = useState(false);
  const { page, rows } = board;
  const [marks] = useBookmarks(user, page.pageLabel, rows);
  const groups = useMemo(() => collections(rows, marks, board.asOf), [rows, marks, board.asOf]);
  return (
    <>
      {columns.map((key) => {
        const n = groups[key].rows.length;
        return (
          <button key={key} disabled={!n} onClick={() => open(page.pageLabel, key)}
            aria-label={metrics[key] + " · " + n + " · " + page.pageLabel}>
            <small>{metrics[key]}</small>{n}
          </button>
        );
      })}
      <button aria-expanded={expanded} onClick={() => expand(!expanded)} aria-label={"Spenders · " + board.loaded + " · " + page.pageLabel}>
        <small>Spenders</small>{board.loaded} <ChevronDown size={13} />
      </button>
      {expanded && <Inventory board={board} />}
    </>
  );
}
