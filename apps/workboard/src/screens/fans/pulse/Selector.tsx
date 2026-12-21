import { useState, useEffect, useCallback, type ReactNode } from "react";
import { useSearchParams } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, ArrowRight, Check, ChevronRight, PanelsTopLeft, RotateCw, ShieldCheck } from "lucide-react";
import { SPENDER_TIERS } from "@agency_hub_core/shared";
import type { FanPulseList, FanPulsePage } from "@agency_hub_core/contracts";
import { Modal, Skeleton } from "@agency_hub_core/ui";
import { ruPlural } from "@agency_hub_core/ui/plural";
import { collections, visible, type Collection } from "./model.js";
import { useBookmarks } from "./bookmarks.js";
import { pageQuery } from "./pageData.js";
import "./selector.css";

type Model = { name: string; slug: string; pages: FanPulsePage[] };
const network = (name: string) => (name === "fansly" ? "Fansly" : "OnlyFans");
const pageCount = (n: number) => n + " " + ruPlural(n, "рабочая страница", "рабочие страницы", "рабочих страниц");
type Open = (page: FanPulsePage, start?: Collection) => void;

export function Inventory({ board }: { board: FanPulseList }) {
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

export function Selector({ directory, user, extra }: { directory: FanPulsePage[]; user: number; extra: ReactNode }) {
  const [params, go] = useSearchParams();
  const models = [...new Set(directory.map((p) => p.model))].map((name, i) => ({
    name,
    slug: ["iris", "lagoon", "ember", "sage"][i % 4]!,
    pages: directory.filter((p) => p.model === name),
  }));
  const model = models.find((m) => m.name === params.get("pulseModel"));
  useEffect(() => {
    document.title = (model?.name ?? "Модели") + " — Пульс — Workboard β";
    window.scrollTo(0, 0);
  }, [model?.name]);
  const open: Open = (page, start) => go({ pulsePage: page.pageLabel, ...(start && { queue: start }) });
  return (
    <div className="wb-content pulse-shell">
      {extra}
      {model ? (
        <PickPage key={user + ":" + model.name} user={user} model={model} back={() => go({})} open={open} />
      ) : (
        <PickModel models={models} enter={(m) => go({ pulseModel: m.name })} />
      )}
    </div>
  );
}

function Monogram({ model, compact = false }: { model: Model; compact?: boolean }) {
  return (
    <span aria-hidden="true" className={"monogram " + (compact ? "mini " : "") + "skin-" + model.slug}>
      {model.name
        .split(" ")
        .map((n) => n[0])
        .join("")
        .slice(0, 2)}
    </span>
  );
}
function Backdrop({ side }: { side: string }) {
  const alternate = side === "iris" || side === "ember";
  return (
    <svg className="wavemark" viewBox="0 0 520 156" preserveAspectRatio="xMidYMid slice" aria-hidden>
      {Array.from({ length: 22 }, (_, i) => (
        <path
          key={i}
          d={
            alternate
              ? "M -20 " +
                (58 + i * 6) +
                " C 110 " +
                (15 + i * 8) +
                " 167 " +
                (230 - i * 2) +
                " 294 " +
                (122 - i * 3.4) +
                " S 474 " +
                (-30 + 6 * i) +
                " 546 " +
                (47 + i * 3)
              : "M -20 " +
                (150 - i * 3) +
                " C 160 " +
                (60 + i * 6) +
                " 202 " +
                (70 + i * 5) +
                " 309 " +
                (26 + i * 4.5) +
                " S 430 " +
                (148 - i * 5) +
                " 560 " +
                (60 + i * 6)
          }
        />
      ))}
    </svg>
  );
}
function Steps({ position }: { position: number }) {
  return (
    <ol className="pathsteps" aria-label="Порядок работы">
      {["Модель", "Страница", "Диалоги"].map((name, i) => (
        <li
          key={name}
          className={i === position ? "present" : i < position ? "past" : ""}
          aria-current={i === position ? "step" : undefined}
        >
          <span>{i < position ? <Check size={12} /> : i + 1}</span>
          {name}
          {i < 2 && <ChevronRight size={13} />}
        </li>
      ))}
    </ol>
  );
}
function Service({ name }: { name: string }) {
  return (
    <span className={"svc " + name}>
      <span aria-hidden>{name === "fansly" ? "F" : "OF"}</span>
      {network(name)}
    </span>
  );
}
function PickModel({ models, enter }: { models: Model[]; enter: (m: Model) => void }) {
  return (
    <div className="landing">
      <div className="chooser models">
        <Steps position={0} />
        <div className="intro">
          <h1>Модели</h1>
          <p>
            {models.length
              ? "Выберите модель, чтобы открыть её рабочие страницы."
              : "Сейчас у этого профиля нет доступных рабочих страниц."}
          </p>
        </div>
        <div className={"modeltiles" + (models.length === 1 ? " single" : "")}>
          {models.map((m) => (
            <button
              type="button"
              className={"modeltile skin-" + m.slug}
              data-model={m.slug}
              aria-label={"Выбрать модель " + m.name}
              key={m.name}
              onClick={() => enter(m)}
            >
              <span className="modelart">
                <Backdrop side={m.slug} />
                <Monogram model={m} />
              </span>
              <span className="modelcopy">
                <span className="modelname">
                  <strong>{m.name}</strong>
                  <span className="action-arrow">
                    <ArrowRight size={19} />
                  </span>
                </span>
                <span className="available">{pageCount(m.pages.length)}</span>
                <span className="platforms">
                  {[...new Set(m.pages.map((p) => p.platform))].map((x) => (
                    <Service name={x} key={x} />
                  ))}
                </span>
              </span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

function PageButton({
  page,
  user,
  open,
  ready,
  enabled,
}: {
  page: FanPulsePage;
  user: number;
  open: Open;
  ready: (page: string) => void;
  enabled: boolean;
}) {
  const result = useQuery({ ...pageQuery(user, page.pageLabel), enabled });
  const finished = result.isSuccess || result.isError || result.isPaused;
  useEffect(() => {
    if (finished) ready(page.pageLabel);
  }, [finished, ready, page.pageLabel]);
  const name = "@" + page.account + " · " + page.pageLabel;
  const data = result.isError || result.isPaused ? undefined : result.data;
  return (
    <div className="pagebutton" role="group" aria-label={name}>
      <button className="accountinfo" onClick={() => open(page)} aria-label={"Открыть " + name}>
        <span className={"neticon " + page.platform} aria-hidden>
          {page.platform === "fansly" ? "F" : "OF"}
        </span>
        <span className="pagepair">
          <strong>@{page.account}</strong>
          <small>{page.pageLabel}</small>
        </span>
      </button>
      {data ? (
        <Counts board={data} user={user} open={open} />
      ) : finished ? (
        <button className="page-retry" onClick={() => void result.refetch()}>
          <RotateCw size={14} />
          Повторить загрузку
        </button>
      ) : (
        <div className="page-retry" role="status" aria-label="Загружаем сводку">
          <Skeleton height={15} width="100%" />
        </div>
      )}
      <button className="pagego" onClick={() => open(page)} aria-label={"Перейти к диалогам " + name}>
        <ChevronRight size={18} />
      </button>
    </div>
  );
}

function Counts({ board, user, open }: { board: FanPulseList; user: number; open: Open }) {
  const [info, details] = useState(false);
  const { page, rows } = board;
  const [marks] = useBookmarks(user, page.pageLabel, rows);
  const groups = collections(rows, marks, board.asOf);
  const current = groups.all.rows;
  const matched = current.filter((r) => r.hasChat).length;
  const counts = [board.loaded, current.length, groups.risk.rows.length, groups.shift.rows.length];
  const targets = [null, "all", "risk", "shift"] as const;
  const labels = ["Spenders", "Видны странице", "Риск потери", "На смену"];
  const hints = [
    board.loaded - current.length + " исключено",
    matched + " с чатом",
    groups.whaleRisk.rows.length + " от $600",
    groups.answer.rows.length + " ждут ответа",
  ];
  const links: [Collection, string][] = [
    ["whaleRisk", "Киты в риске"],
    ["whales", "Киты от $600"],
    ["written", "Я писал · 30 дн."],
    ["personal", "Личное"],
    ["mine", "Мои задания"],
    ["reviewed", "Ручной разбор"],
    ["tips", "Чаевые · 7 дн."],
    ["archive", "Архив"],
  ];
  return (
    <>
      {counts.map((n, i) => {
        const target = targets[i];
        return (
          <button
            key={i}
            className={"pagemetric metric-" + i + (n ? "" : " muted")}
            disabled={i > 0 && !n}
            aria-label={labels[i] + " · " + n + " · " + page.pageLabel}
            onClick={() => (target ? open(page, target) : details(true))}
          >
            <small>{i === 1 ? "Видны" : i === 2 ? "Риск" : labels[i]}</small>
            <b>{n}</b>
            <span className="metric-context">{hints[i]}</span>
          </button>
        );
      })}
      <span className="page-flags">
        {links
          .filter(([key]) => groups[key].rows.length)
          .map(([key, title]) => (
            <button
              key={key}
              className={"subcount " + (key === "whaleRisk" ? "whale-entry" : "")}
              onClick={() => open(page, key)}
            >
              {title} · {groups[key].rows.length}
            </button>
          ))}
        {!!groups.pause.rows.length && (
          <button className="riskdot" onClick={() => open(page, "pause")}>
            <ShieldCheck size={13} />
            Пауза · {groups.pause.rows.length}
          </button>
        )}
      </span>
      {info && (
        <Modal title={"Сверка с рейтингом · " + page.pageLabel} onClose={() => details(false)}>
          <Inventory board={board} />
        </Modal>
      )}
    </>
  );
}

function PickPage({ model, back, open, user }: { model: Model; back: () => void; open: Open; user: number }) {
  // Let two lists load at a time. Once complete the same query feeds a click into its queue.
  const [done, setDone] = useState<ReadonlySet<string>>(() => new Set());
  const ready = useCallback((key: string) => setDone((last) => (last.has(key) ? last : new Set([...last, key]))), []);
  const pending = model.pages.filter((p) => !done.has(p.pageLabel)).slice(0, 2);
  return (
    <div className="landing">
      <div className="chooser page-chooser">
        <div className="backline">
          <button className="returnlink" onClick={back}>
            <ArrowLeft size={16} />
            Модели
          </button>
          <Steps position={1} />
        </div>
        <div className="modelheading">
          <Monogram model={model} compact />
          <div>
            <h1>{model.name}</h1>
            <p>Выберите страницу для работы</p>
          </div>
        </div>
        <div className="pagelist">
          <div className="pagecolumns">
            <span>Страница</span>
            <span>Spenders</span>
            <span>Видны странице</span>
            <span>Риск потери</span>
            <span>На смену</span>
            <i />
          </div>
          {model.pages.map((p) => (
            <PageButton
              key={p.pageLabel}
              page={p}
              user={user}
              open={open}
              ready={ready}
              enabled={done.has(p.pageLabel) || pending.includes(p)}
            />
          ))}
        </div>
        <div className="picknote">
          <PanelsTopLeft size={15} />
          <span>
            Нажмите на Spenders, чтобы сверить цифры с рейтингом. Остальные числа открывают соответствующие группы диалогов.
            Архив считается отдельно.
          </span>
        </div>
      </div>
    </div>
  );
}
