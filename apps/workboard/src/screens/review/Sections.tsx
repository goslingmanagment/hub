import { useState, type ReactNode } from "react";
import { Activity, ChevronDown, ChevronRight, Hourglass, MessageCircle, Pause, Timer, TrendingUp, type LucideIcon } from "lucide-react";
import type { AccountShiftNumbersResponse } from "@agency_hub_core/contracts";
import { Badge, Button, Card, EmptyState, LinkButton } from "@agency_hub_core/ui";
import { SaleChainTrigger } from "@agency_hub_core/ui/components/SaleChain";
import { formatDuration, formatTimeOfDay } from "@agency_hub_core/look/format";
import { ruPlural } from "@agency_hub_core/look/plural";
import { kernel } from "@/shared/hub";
import { useMe } from "@/shared/useMe";
import { usePulsePages } from "@/shared/reactivation";
import { perHourMills } from "@/shared/metrics";
import { MetricDelta } from "@/shared/MetricDelta";
import { Compare } from "@/shared/ui/Compare";
import { IconRow } from "@/shared/ui/IconRow";
import { Mix } from "@/shared/ui/Mix";
import { Spark } from "@/shared/ui/Spark";
import { edgeClock, day, duration, fmt, money, pct, percent, saleWords, exactTime } from "@/shared/format";
import type { Metric } from "@/shared/personalMetrics";
import { windowStats, sum, type Range } from "./Timeline";
import { binNames, pulsePace, type Conversations, type Filter } from "./conversation";
import type { Pulse, Shift, ShiftSale, Tab } from "./types";

export const hourly = (s: Shift) => perHourMills(s.salesNetMills, s.workedMinutes);

/** A fact and its number; one that opens something is a button. */
function Line({ label, children, onClick }: { label: ReactNode; children: ReactNode; onClick?: () => void }) {
  const content = (
    <>
      <span>{label}</span>
      <b>
        {children}
        {onClick && <ChevronRight size={15} />}
      </b>
    </>
  );
  return onClick ? <button className="rLine" onClick={onClick}>{content}</button> : <div className="rLine">{content}</div>;
}
function Purchase({ sale }: { sale: ShiftSale }) {
  const { isOwner } = useMe();
  const main = (
    <span title={sale.grossShare != null ? "Доля из " + money(sale.grossShare) : undefined}>{money(sale.netMills)}</span>
  );
  return isOwner ? (
    <SaleChainTrigger
      key={sale.pageLabel + ":" + sale.ref}
      load={(signal) => kernel.saleChain({ query: { pageLabel: sale.pageLabel, transactionRef: sale.ref } }, { signal })}
      align="end"
    >
      {main}
    </SaleChainTrigger>
  ) : (
    main
  );
}
function Reactivation({ page }: { page: string }) {
  const { canReactivate } = useMe();
  const available = usePulsePages(canReactivate);
  if (!canReactivate || available.isError || !available.data?.pages.some((p) => p.pageLabel === page)) return null;
  return (
    <LinkButton size="sm" variant="ghost" className="-ml-3" to={"/reactivation?pulsePage=" + encodeURIComponent(page)}>
      Пульс страницы <ChevronRight size={16} />
    </LinkButton>
  );
}

export function inShift(at: string, s: Shift) {
  return Date.parse(at) >= Date.parse(s.startedAt) && Date.parse(at) <= Date.parse(s.endedAt);
}
function saleAt(at: string, s: Shift) {
  return inShift(at, s) ? formatTimeOfDay(at) : day(at) + " · " + formatTimeOfDay(at);
}
export function MetricCell({
  icon: Icon,
  label,
  value,
  caption,
  k,
  now,
  before,
  ink,
  series,
  onClick,
}: {
  icon: LucideIcon;
  label: string;
  value: string;
  caption: ReactNode;
  k: Metric;
  now: number | null;
  before: number | null;
  ink: string;
  series?: (number | null)[];
  onClick: () => void;
}) {
  return (
    <button className="rMetricCell" onClick={onClick}>
      <span>
        <Icon size={15} style={{ color: ink }} />
        {label}
      </span>
      <div>
        <strong>{value}</strong>
        {before != null && <MetricDelta id={k} now={now} before={before} />}
      </div>
      <small>{caption}</small>
      {series && <Spark values={series} ink={ink} />}
    </button>
  );
}
export function Overview({
  p,
  prev,
  s,
  prior,
  jump,
  inspect,
}: {
  p: Pulse;
  prev?: Pulse;
  s: Shift;
  prior?: Shift;
  jump: (tab: Tab) => void;
  inspect: (f: Filter) => void;
}) {
  const t = p.totals,
    u = prev?.totals;
  const pace = pulsePace(p);
  const sent = sum(p.points.map((q) => q[6]));
  const waiting = p.points.map((q) => q[3] + q[4]);
  return (
    <div className="ui-card rStrip">
      <MetricCell
        icon={Activity}
        label="Темп за 10 мин"
        value={fmt(pace ?? 0, 1)}
        caption={fmt(sent) + " " + ruPlural(sent, "сообщение", "сообщения", "сообщений") + " без Hi"}
        series={p.points.map((q) => q[0])}
        k="pace"
        now={pace}
        before={prev ? pulsePace(prev) : null}
        ink="var(--ui-series-1)"
        onClick={() => inspect("pace")}
      />
      <MetricCell
        icon={Timer}
        label="Медиана ответа"
        value={exactTime(t.replyMedianSeconds)}
        caption={fmt(t.replies) + " " + ruPlural(t.replies, "ответ", "ответа", "ответов")}
        series={p.points.map((q) => (q[2] >= 5 ? q[1] : null))}
        k="reply"
        now={t.replyMedianSeconds}
        before={u?.replyMedianSeconds ?? null}
        ink="var(--wb-purple)"
        onClick={() => inspect("median")}
      />
      <MetricCell
        icon={MessageCircle}
        label={s.ongoing ? "Сейчас ждут" : "Без ответа к концу"}
        value={fmt(t.unanswered)}
        caption={s.ongoing ? "Пик за смену · " + fmt(Math.max(0, ...waiting)) : t.unansweredLate + " в последние 10 мин"}
        series={waiting}
        k="waiting"
        now={t.unanswered}
        before={u?.unanswered ?? null}
        ink="var(--ui-good)"
        onClick={() => inspect("unanswered")}
      />
      <MetricCell
        icon={TrendingUp}
        label="Продажи в час"
        value={money(hourly(s))}
        caption={money(s.salesNetMills) + " за смену"}
        k="hour"
        now={hourly(s)}
        before={prior ? hourly(prior) : null}
        ink="var(--ui-warn-text)"
        onClick={() => jump("sales")}
      />
    </div>
  );
}
export function Distribution({ p, s, range, onBin }: { p: Pulse; s: Shift; range: Range; onBin?: (i: number) => void }) {
  const w = windowStats(p, s, range),
    bin = w.bins;
  const labels = binNames;
  const max = Math.max(...bin, 1);
  return (
    <Card
      title="Скорость ответа"
      actions={
        <span className="rCaption">
          {range
            ? formatTimeOfDay(w.from) + "–" + edgeClock(w.to)
            : fmt(w.replies) + " " + ruPlural(w.replies, "ответ", "ответа", "ответов")}
        </span>
      }
    >
      {w.replies ? (
        <>
          <div className="rResponse">
            <strong>{percent(w.within, w.replies)}</strong> до 10 минут <i /> <b>{w.replies - w.within}</b> дольше
          </div>
          <div className="rHist">
            {bin.map((n, i) => (
              <button
                disabled={!onBin || !n}
                onClick={() => onBin?.(i)}
                key={i}
                className={"rBin " + (i < 4 ? "fast" : i < 5 ? "ok" : "long")}
                title={labels[i] + " · " + n + " · " + percent(n, w.replies)}
              >
                <span>{labels[i]}</span>
                <div>
                  <i style={{ width: (n / max) * 100 + "%" }} />
                </div>
                <b>{n}</b>
                <small>{percent(n, w.replies)}</small>
              </button>
            ))}
          </div>
        </>
      ) : (
        <EmptyState compact title="Здесь не было ответов">Попробуйте выбрать другой интервал.</EmptyState>
      )}
    </Card>
  );
}
export function PageTable({
  s,
  p,
  onPage,
  extra,
}: {
  s: Shift;
  p: Pulse;
  onPage: (i: number) => void;
  extra?: Conversations["pages"];
}) {
  const [active, setActive] = useState("");
  const pages = p.pages.map((q) => {
    const extra = p.pageSummaries?.find((x) => x.pageLabel === q.pageLabel);
    return { ...q, extra, sent: extra ? extra.sent + extra.hi : q.messages };
  });
  const max = Math.max(...pages.map((q) => q.sent), 1);
  return (
    <Card className="rPages" title="По страницам" actions={<span className="rCaption">Вся смена</span>}>
      <div className={"rPageMatrix" + (p.pageSummaries ? " withMedians" : "")}>
        <div className="rPageGrid heading">
          <span>Страница</span>
          <span>{p.pageSummaries ? "Личные" : "Исходящие"}</span>
          {p.pageSummaries && <span>Медиана</span>}
          <span>Продажи</span>
        </div>
        {pages.map((q) => {
          const sales = s.sales.filter((x) => x.pageLabel === q.pageLabel),
            sumSales = sum(sales.map((x) => x.netMills));
          return (
            <div key={q.pageLabel}>
              <button
                className="rPageGrid"
                onClick={() => setActive(q.pageLabel === active ? "" : q.pageLabel)}
                aria-expanded={q.pageLabel === active}
              >
                <span>
                  <b>{q.pageLabel}</b>
                  <small>{q.worked ? "В работе" : "Заход"}</small>
                </span>
                <span className="rBarCell">
                  <i>
                    <i style={{ width: (100 * q.sent) / max + "%" }} />
                  </i>
                  {q.sent}
                </span>
                {p.pageSummaries && <span>{exactTime(q.extra?.median)}</span>}
                <span>
                  {money(sumSales)} <ChevronDown size={14} />
                </span>
              </button>
              {active === q.pageLabel && (
                <div className="rInset">
                  {q.extra && (
                    <>
                      <Line label="Ответов">{q.extra.replies}</Line>
                      <Line label="Приветствия Hi">{q.extra.hi}</Line>
                    </>
                  )}
                  {extra?.find((v) => v.label === q.pageLabel)?.all === false && (
                    <p className="rSub">Показаны только чаты, куда писал чаттер.</p>
                  )}
                  <Button size="sm" variant="ghost" className="-ml-3" onClick={() => onPage(p.pages.findIndex((v) => v.pageLabel === q.pageLabel))}>
                    Переписки страницы <ChevronRight size={16} />
                  </Button>
                  {sales.length ? (
                    sales.map((x, i) => (
                      <Line label={saleAt(x.at, s) + " · " + saleWords(x.kind)} key={i}>
                        <Purchase sale={x} />
                      </Line>
                    ))
                  ) : (
                    <p className="rSub">По правилу Hub продаж на этой странице нет.</p>
                  )}
                  <Reactivation page={q.pageLabel} />
                </div>
              )}
            </div>
          );
        })}
      </div>
      <p className="rSub">
        {p.pageSummaries
          ? "Личные сообщения с приветствиями Hi. В темпе Hi исключены."
          : "Все исходящие на странице, в том числе массовые и удалённые."}{" "}
        Откройте страницу для деталей.
      </p>
    </Card>
  );
}
export function Quality({ p, prior, team }: { p: Pulse; prior?: Pulse; team?: AccountShiftNumbersResponse["team"] }) {
  const t = p.totals;
  const others = (before: ReactNode, usual: ReactNode) => (team ? [before, usual] : [before]);
  return (
    <Card title="Качество диалогов">
      <Compare
        head={[
          "Показатель",
          "Смена",
          <span key="prior" title="Включите сравнение с прошлой сменой вверху страницы">Прошлая</span>,
          ...(team ? ["Команда"] : []),
        ]}
        rows={[
          [
            "Медиана ответа",
            exactTime(t.replyMedianSeconds),
            ...others(exactTime(prior?.totals.replyMedianSeconds), exactTime(team?.replyMedianSeconds)),
          ],
          [
            "Без ответа",
            t.unanswered,
            ...others(prior?.totals.unanswered ?? "—", team?.unansweredAtEnd == null ? "—" : fmt(team.unansweredAtEnd, 1)),
          ],
          [
            "ИИ без правки",
            percent(t.aiUnedited, t.textMessages),
            ...others(
              prior ? percent(prior.totals.aiUnedited, prior.totals.textMessages) : "—",
              team?.aiUneditedShare == null ? "—" : pct(100 * team.aiUneditedShare),
            ),
          ],
        ]}
      />
      {team && <p className="rSub">У команды среднее по {team.shifts} закрытым сменам за последние 7 дней.</p>}
      <Line label="Ответили до 5 минут">
        {percent(t.repliesWithinFast, t.replies)} · {t.repliesWithinFast}
      </Line>
      <Line label="Ответы ждавшим с прошлой смены">{t.tailReplies}</Line>
      <Line label="Новые ожидания за последние 10 минут">{t.unansweredLate}</Line>
      <Line label="Возможно, ответ не требовался">{t.unansweredNoNeed}</Line>
      <p className="rSub">
        Последние две группы могут пересекаться. Входящие из прошлых смен без нового сообщения учитываются отдельно.
      </p>
    </Card>
  );
}
export function Messages({ p, inspect }: { p: Pulse; inspect: (f: Filter) => void }) {
  const t = p.totals;
  return (
    <Card title="Переписка" actions={<Badge>{t.chats} {ruPlural(t.chats, "чат", "чата", "чатов")} с исходящими</Badge>}>
      <Line label="Личные сообщения" onClick={() => inspect("all")}>
        {fmt(t.messages)}
      </Line>
      <Line label="Входящие от фанов">{fmt(sum(p.points.map((q) => q[8])))}</Line>
      <Line label="Приветствия Hi">{t.origin.hi}</Line>
      <Line label="Массовые сообщения">{t.massMessages}</Line>
      <Line label="Диалоги">{t.dialogs}</Line>
      <Line label="Разовые касания">{t.touches}</Line>
      <Line label="Тексты ИИ без правки" onClick={() => inspect("raw")}>
        {t.aiUnedited} из {t.textMessages}
      </Line>
      <Line label="Написано вручную">{t.origin.own}</Line>
      <Line label="С правкой черновика">{t.origin.fix}</Line>
      <Line label="На основе ИИ">{t.origin.ai}</Line>
      <Line label="Из них вставлено вручную">{t.origin.copied}</Line>
      <Line label="Отправок с удалением">{p.deleted}</Line>
      {p.unarchived > 0 && <Line label="Вне архива">{p.unarchived}</Line>}
    </Card>
  );
}
export function Ppv({ p, inspect }: { p: Pulse; inspect: (f: Filter) => void }) {
  const t = p.totals;
  return (
    <Card
      title="Платные сообщения"
      actions={<Button size="sm" variant="ghost" onClick={() => inspect("paid")}>В чатах <ChevronRight size={16} /></Button>}
    >
      <div className="rResponse">
        <strong>{percent(t.ppvBought, t.ppvSent)}</strong> выкуп · {t.ppvBought} из {t.ppvSent}
      </div>
      <Line label="Средняя цена отправленных">{money(t.ppvSentAveragePriceMills)}</Line>
      <Line label="Средняя цена купленных">{money(t.ppvBoughtAveragePriceMills)}</Line>
      <Line label="Без повторного касания" onClick={t.abandonedPpv ? () => inspect("abandoned") : undefined}>
        {t.abandonedPpv}
      </Line>
      <p className="rSub">Цены для фана указаны до комиссии. В сумме продаж — доход после комиссии.</p>
    </Card>
  );
}
export function Breaks({ p, choose, c }: { p: Pulse; c?: Conversations; choose: (a: number, b: number) => void }) {
  return (
    <Card title="Работа и паузы" actions={<Badge>{formatDuration(p.workedMinutes)}</Badge>}>
      <Line label="Продолжительность">{formatDuration(duration(p.start, p.end))}</Line>
      <Line label="В работе">{formatDuration(p.workedMinutes)}</Line>
      <Line label="Паузы">{formatDuration(sum(p.pauses.map((x) => duration(x.from, x.to)))) || "0 мин"}</Line>
      {p.pauses.map((x, i) => (
        <IconRow
          icon={Pause}
          tone="warn"
          title={formatTimeOfDay(x.from) + "–" + formatTimeOfDay(x.to)}
          sub={"Пауза " + (i + 1)}
          aside={formatDuration(duration(x.from, x.to))}
          key={i}
          onClick={() => choose(x.from, x.to)}
        />
      ))}
      {c?.policy && c.policy.breaks.length > 0 && (
        <div className="cPolicy">
          <h3>Перерывы по активности{c.policy.preliminary ? " · предварительно" : ""}</h3>
          <p className="rSub">От 10 минут без кликов и отправок. Время может отличаться от пауз, вычтенных из смены.</p>
          {c.policy.breaks.map((x) => (
            <Line
              key={x.from}
              label={
                formatTimeOfDay(x.from) +
                "–" +
                formatTimeOfDay(x.to) +
                " · " +
                (x.kind === "rest"
                  ? "Отдых"
                  : x.kind === "away_excess"
                    ? "Дополнительный перерыв"
                    : "Перерыв " + x.awayIndex)
              }
              onClick={() => choose(x.from, x.to)}
            >
              {x.minutes} мин{x.overrunMinutes > 0 ? " · +" + x.overrunMinutes + " сверх нормы" : ""}
            </Line>
          ))}
        </div>
      )}
      {p.silences.map((x, i) => (
        <IconRow
          icon={Hourglass}
          title={formatTimeOfDay(x.from) + "–" + formatTimeOfDay(x.to)}
          sub="Без исходящих вне паузы"
          aside={formatDuration(x.minutes - x.pauseMinutes)}
          key={i}
          onClick={() => choose(x.from, x.to)}
        />
      ))}
    </Card>
  );
}
export function ShiftSales({
  s,
  chatOf,
  find,
  description,
}: {
  s: Shift;
  /** The purchase has a conversation to open beside it. */
  chatOf: (x: ShiftSale) => boolean;
  find: (x: ShiftSale) => void;
  description: ReactNode;
}) {
  const [page, setPage] = useState("");
  const rows = s.sales.filter((v) => !page || page === v.pageLabel),
    beyond = rows.filter((v) => !inShift(v.at, s)),
    inside = rows.filter((v) => inShift(v.at, s));
  return (
    <div className="rTwin">
      <Card title="Продажи по правилу" actions={<Badge>{money(page ? sum(rows.map((r) => r.netMills)) : s.salesNetMills)}</Badge>}>
        <div className="rPageFilter">
          <button aria-pressed={!page} onClick={() => setPage("")}>
            Все страницы
          </button>
          {s.pages.map((p) => (
            <button key={p} aria-pressed={page === p} onClick={() => setPage(p)}>
              {p}
            </button>
          ))}
        </div>
        {rows.length ? (
          <>
            {inside.length > 0 && (
              <>
                <h3 className="rSaleGroup">
                  Во время смены <b>{money(sum(inside.map((v) => v.netMills)))}</b>
                </h3>
                {inside.map((x, i) => (
                  <div className="cSaleLine" key={i}>
                    <Line label={formatTimeOfDay(x.at) + " · " + x.pageLabel + " · " + saleWords(x.kind)} key={i}>
                      <Purchase sale={x} />
                    </Line>
                    {chatOf(x) && (
                      <button
                        className="cIco"
                        aria-label={"Открыть чат продажи в " + formatTimeOfDay(x.at)}
                        title="Переписка рядом с покупкой"
                        onClick={() => find(x)}
                      >
                        <MessageCircle />
                      </button>
                    )}
                  </div>
                ))}
              </>
            )}
            {beyond.length > 0 && (
              <>
                <h3 className="rSaleGroup">
                  За границами смены <b>{money(sum(beyond.map((v) => v.netMills)))}</b>
                </h3>
                <p className="rSub">Эти покупки Hub зачёл в смену. По времени они не попадают на график.</p>
                {beyond.map((x, i) => (
                  <Line key={i} label={saleAt(x.at, s) + " · " + x.pageLabel + " · " + saleWords(x.kind)}>
                    <Purchase sale={x} />
                  </Line>
                ))}
              </>
            )}
          </>
        ) : (
          <EmptyState compact title="За эту смену продаж нет" />
        )}
        {page && <Line label="Всего по странице">{money(sum(rows.map((x) => x.netMills)))}</Line>}
      </Card>
      <div className="rStack">
        <Card title="Состав продаж">
          <Mix parts={splitOf(rows)} base={sum(rows.map((r) => r.netMills))} />
        </Card>
        <Card title="Откуда продажи за смену">
          <div className="saleBasis">{description}</div>
        </Card>
      </div>
    </div>
  );
}

export function splitOf(sales: ShiftSale[]) {
  const result: Record<string, number> = {};
  for (const item of sales) result[item.kind] = (result[item.kind] ?? 0) + item.netMills;
  return result;
}
