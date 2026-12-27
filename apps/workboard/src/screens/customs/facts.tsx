import { AlarmClock, Archive, CheckCheck, Minimize2, Plus, Search, Wallet, X } from "lucide-react";
import { CalendarDays, List, MessageCircle, Pause, Send } from "@agency_hub_core/ui/icons";
import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useSearchParams } from "react-router";
import type { CustomBoardOrder, CustomFinding, CustomOrdersBoardResponse } from "@agency_hub_core/contracts";
import { Button, cx, ErrorState, Notice, RowGlide, Skeleton, Tooltip, useScreenRoot, useScreenShown } from "@agency_hub_core/ui";
import { formatAgo, formatDateTimeMsk } from "@agency_hub_core/look/format";
import { useCustomBoard } from "@/shared/customBoard";
import { ScreenHeader } from "@/shared/ScreenHeader";
import { usePages } from "@/shared/usePages";
import { readFailure, telegramHref, useCustomDone, useCustomFindings, useCustomsReread } from "./data";
import { FindingList, RecordForm, findingFan, type FindingDrafts } from "./facts-banners";
import { CalendarView } from "./facts-calendar";
import { Collapse, Segmented, scrollBehavior } from "./facts-motion";
import { OrderDrawer } from "./facts-order";
import { Fold, OrderList, type CardView } from "./facts-row";
import { tint } from "./facts-steps";
import { byDue, fanName, matchesSearch, moneyWords, priority, sumOf } from "./facts-words";
import "./facts.css";

interface CustomsFrame {
  collapse: () => void;
}

function Verified({ verified, stale, refresh }: {
  verified: CustomOrdersBoardResponse["verified"]; stale: boolean; refresh: () => void;
}) {
  const late = stale || verified.readerStale;
  const Icon = late ? AlarmClock : CheckCheck;
  const hint = [
    verified.readerAt && `Последняя сверка ${formatDateTimeMsk(verified.readerAt)}.`,
    verified.nightlyAt && `Ночная сверка ${formatDateTimeMsk(verified.nightlyAt)}.`,
    late && "Данные могут отставать.", "Нажмите, чтобы обновить доску.",
  ].filter(Boolean).join(" ");
  return (
    <Tooltip content={hint} side="bottom" align="start">
      <button type="button" className={cx("cf-verified", late && "cf-tone-danger")} onClick={refresh} title="Обновить доску">
        <Icon size={16} aria-hidden />
        <span>{stale ? "не обновилось" : !verified.readerAt ? "ещё не сверено" : `сверено ${formatAgo(verified.readerAt)}`}</span>
      </button>
    </Tooltip>
  );
}

function Toolbar({ model, models, orders, query, calendar, select, search }: {
  model: string | null; models: string[]; orders: CustomBoardOrder[]; query: string; calendar: boolean;
  select: (key: string, value: string | null) => void; search: (value: string) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const screen = useScreenRoot();
  const shown = useScreenShown();
  useEffect(() => {
    if (!shown) return;
    const focus = (event: KeyboardEvent) => {
      if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey || event.defaultPrevented) return;
      if (event.target instanceof HTMLElement && event.target.closest("input,textarea,select,[contenteditable=true]")) return;
      if ((screen ?? document).querySelector('[role="dialog"], [role="menu"]')) return;
      event.preventDefault();
      input.current?.focus();
    };
    window.addEventListener("keydown", focus);
    return () => window.removeEventListener("keydown", focus);
  }, [screen, shown]);
  const byModel = useMemo(() => {
    const groups = new Map<string, CustomBoardOrder[]>();
    for (const order of orders) {
      if (!order.model) continue;
      const group = groups.get(order.model) ?? [];
      group.push(order);
      groups.set(order.model, group);
    }
    return groups;
  }, [orders]);
  const firstNames = new Map<string, number>();
  for (const name of models) {
    const first = name.split(" ")[0]!;
    firstNames.set(first, (firstNames.get(first) ?? 0) + 1);
  }
  const modelLabel = (name: string) => {
    const first = name.split(" ")[0]!;
    return firstNames.get(first) === 1 ? first : name;
  };
  const ofModel = (name: string | null) => name ? byModel.get(name) ?? [] : orders;
  return (
    <div className="cf-bar">
      <Segmented label="Модель">
        {[null, ...models].map((name) => (
          <button key={name ?? ""} type="button" title={name ?? "Все модели"} aria-pressed={name === model} onClick={() => select("model", name === model ? null : name)}>
            {name && <span className={cx("cf-face", tint(name))} aria-hidden>{name[0]}</span>}
            {name ? modelLabel(name) : "Все"}<span className="cf-num">{ofModel(name).length}</span>
          </button>
        ))}
      </Segmented>
      <span className="cf-bar__sum" title="Договорённая сумма активных заказов. Если цены нет, учитывается полученная оплата.">
        в работе <b>{moneyWords(sumOf(ofModel(model)))}</b>
      </span>
      <div className="cf-bar__r">
        <label className="cf-search">
          <Search size={16} aria-hidden />
          <input ref={input} type="search" aria-label="Поиск по фану или коду" placeholder="Фан или код" autoComplete="off"
            value={query} onChange={(event) => search(event.target.value)} />
          <kbd aria-hidden>/</kbd>
        </label>
        <Segmented label="Вид">
          <button type="button" aria-pressed={!calendar} aria-label="Список" onClick={() => select("view", null)}>
            <List size={16} /><span className="cf-lbl">Список</span>
          </button>
          <button type="button" aria-pressed={calendar} aria-label="Календарь" onClick={() => select("view", "calendar")}>
            <CalendarDays size={16} /><span className="cf-lbl">Календарь</span>
          </button>
        </Segmented>
      </div>
    </div>
  );
}

function names(list: string[]) {
  return list.slice(0, 3).join(", ") + (list.length > 3 ? ` и ещё ${list.length - 3}` : "");
}

function OrderFold({ kind, orders, view, query }: {
  kind: "given" | "held" | "closed"; orders: CustomBoardOrder[]; view: CardView; query: string;
}) {
  const [all, setAll] = useState(false);
  const [label, Icon] = ({
    held: ["На паузе", Pause], given: ["Отданы фану", Send], closed: ["Закрыты за месяц", Archive],
  } as const)[kind];
  const selected = orders.some((order) => order.code === view.code);
  const more = kind === "closed" && !all && !query && !selected && orders.length > 8;
  return (
    <Fold icon={Icon} label={label} count={orders.length} amount={sumOf(orders)} reveal={selected ? view.code : query || null}
      hint={kind === "closed" ? "" : names(orders.map((order) => order.holdReason ? `${fanName(order)} · ${order.holdReason}` : fanName(order)))}>
      <OrderList orders={more ? orders.slice(0, 8) : orders} view={view} />
      {more && <Button variant="ghost" size="sm" onClick={() => setAll(true)}>Показать все {orders.length}</Button>}
    </Fold>
  );
}

/** Only split by data Hub actually returned. A sum in a chat is not proof of payment. */
const withAmount = (item: CustomFinding) => item.source === "sale" || (item.amountMills ?? 0) > 0;

export function CustomsFactsScreen({ frame }: { frame?: CustomsFrame } = {}) {
  const framed = frame !== undefined;
  const [params, setParams] = useSearchParams();
  const board = useCustomBoard();
  const refresh = useCustomsReread();
  const data = board.data;
  const hasDone = Boolean(data?.done.closed || data?.done.given);
  const hasFindings = Boolean(data?.findings.open || data?.findings.agentDismissed);
  const done = useCustomDone(hasDone);
  const findings = useCustomFindings(hasFindings);
  const { hash } = useLocation();
  const checks = useRef<HTMLDivElement>(null);
  const loading = (hasDone && done.isPending) || (hasFindings && findings.isPending);
  useEffect(() => {
    if (hash === "#findings" && hasFindings && !loading) checks.current?.scrollIntoView({ block: "center" });
  }, [hash, hasFindings, loading]);
  const pages = usePages({ enabled: hasFindings && !frame });
  const [text, setText] = useState("");
  // The field takes the letter at once; the list and every fold it opens come right after.
  const searched = useDeferredValue(text);
  const [drafts] = useState<FindingDrafts>(() => new Map());
  const [recording, setRecording] = useState(() => params.get("record") === "1");
  const boardRef = useRef<HTMLDivElement>(null);
  const model = params.get("model");
  const calendar = params.get("view") === "calendar";
  const prevCalendarRef = useRef(calendar);
  const viewSwitchedRef = useRef(false);
  if (calendar !== prevCalendarRef.current) {
    prevCalendarRef.current = calendar;
    viewSwitchedRef.current = true;
  }
  const code = params.get("order");
  const card = params.get("card");
  const query = searched.trim().toLowerCase();
  const keep = useCallback((order: CustomBoardOrder) => (!model || model === order.model) && matchesSearch(order, query), [model, query]);
  // The sort order is independent of the model and the search string.
  const active = useMemo(() => (data?.orders.filter((order) => order.holdReason === null) ?? [])
    .sort((a, b) => Number(priority(b)) - Number(priority(a)) || byDue(a, b)), [data?.orders]);
  const orders = useMemo(() => active.filter(keep), [active, keep]);
  const listKey = useMemo(() => orders.map((order) => order.id).join(","), [orders]);

  const change = useCallback((values: Record<string, string | null>, replace = false) => {
    const next = new URLSearchParams(params);
    for (const [key, value] of Object.entries(values)) {
      if (value === null) next.delete(key);
      else next.set(key, value);
    }
    setParams(next, {
      replace, preventScrollReset: true, flushSync: replace && !!code,
    });
  }, [code, params, setParams]);
  const view = useMemo<CardView>(() => ({
    code, owner: data?.viewer.owner === true, now: data?.serverNow ?? "", framed,
    closeCompleted: () => change({ order: null }, true),
    toggle: (next) => change({ order: code === next ? null : next, finding: null, sale: null }),
  }), [change, code, data?.viewer.owner, data?.serverNow, framed]);
  if (!data) return <div className="wb-content">{board.isPending ? <Skeleton height={400} />
    : <ErrorState onRetry={() => void board.refetch()}>{readFailure(board.error)}</ErrorState>}</div>;
  const held = data.orders.filter((order) => order.holdReason !== null && keep(order));
  const given = hasDone ? done.data?.given.filter(keep) ?? [] : [];
  const closed = hasDone ? done.data?.closed.filter(keep) ?? [] : [];
  const all = hasDone && done.data ? [...data.orders, ...done.data.given, ...done.data.closed] : data.orders;
  const byPage = new Map((pages.data ?? []).map((page) => [page.label, page.modelName]));
  for (const order of all) if (order.pageLabel && order.model) byPage.set(order.pageLabel, order.model);
  const modelOf = (page: string | null) => page ? byPage.get(page) ?? null : null;
  const keepFinding = (item: CustomFinding) => (!model || model === modelOf(item.pageLabel))
    && (!query || [findingFan(item), item.fan?.displayName, item.pageLabel].some((value) => value?.toLowerCase().includes(query)));
  const found = hasFindings ? findings.data?.findings.filter(keepFinding) ?? [] : [];
  const dismissed = hasFindings ? findings.data?.dismissedByAgent.filter(keepFinding) ?? [] : [];
  const findingModels = hasFindings && findings.data
    ? [...findings.data.findings, ...findings.data.dismissedByAgent].map((item) => modelOf(item.pageLabel)) : [];
  const models = [...new Set([model, ...all.map((order) => order.model), ...findingModels].filter((name): name is string => !!name))].sort();
  const focus = [...found, ...dismissed].find((item) => String(item.id) === params.get("finding") || (item.source === "sale" && item.ref === params.get("sale")))?.id ?? null;
  const findingFold = (items: CustomFinding[], label: string, Icon: typeof Wallet, warn = false) => {
    const selected = items.some((item) => item.id === focus);
    // Two findings may describe one sale. Never add up unverified mentions.
    const amount = warn && items.length === 1 ? items[0]!.amountMills : null;
    return (
      <Fold label={label} icon={Icon} warn={warn} count={items.length} hint={names(items.map(findingFan))} {...(amount != null && { amount })}
        reveal={selected ? String(focus) : query || null}>
        <FindingList framed={framed} drafts={drafts} items={items} modelOf={modelOf} orders={data.orders} focus={selected ? focus : null}
          onOpenOrder={(order) => { setText(""); change({ order, model: null, sale: null, finding: null }); }} />
      </Fold>
    );
  };
  // An order opened as the search is cleared is on the screen once the list has caught up with the field.
  const outside = code && searched === text && ![...orders, ...held, ...given, ...closed].some((order) => order.code === code);
  const empty = !orders.length && !held.length && !given.length && !closed.length && !found.length && !dismissed.length;
  const finish = (order: string | null) => {
    setRecording(false);
    if (order) setText("");
    if (order || params.has("record")) change({ record: null, fan: null, page: null, ...(order ? { order, model: null } : {}) }, !order);
  };
  return (
    <>
      <ScreenHeader
        title={<span className="cf-title">Кастомы <Verified verified={data.verified} stale={board.isError} refresh={refresh} /></span>}
        documentTitle="Кастомы"
        actions={frame
          ? <Button icon={Minimize2} onClick={frame.collapse}>Свернуть</Button>
          : <Button variant="primary" icon={Plus} onClick={() => {
              setRecording(true);
              if (recording) document.querySelector(".cf-record-wrap .cf-record")?.scrollIntoView({ block: "start", behavior: scrollBehavior() });
            }}>Записать кастом</Button>}
      />
      <div ref={boardRef} className="wb-content cf" onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented || !code || frame || outside) return;
        if (event.target instanceof HTMLElement && event.target.closest("input,textarea,select,form,[role=dialog],[role=menu]")) return;
        change({ order: null });
      }}>
        <Toolbar model={model} models={models} orders={active} query={text} calendar={calendar}
          select={(key, value) => change({ [key]: value, order: null, finding: null, sale: null })}
          search={(value) => { setText(value); if (code || focus) change({ order: null, finding: null, sale: null }, true); }} />
        {!frame && (
          <Collapse open={recording} className="cf-record-wrap">
            <div className="cf-record-pad">
              <RecordForm page={params.get("page")} initialFan={params.get("fan")} onDone={finish} onClose={() => finish(null)} />
            </div>
          </Collapse>
        )}
        {card && (
          <Notice tone="warning" title="Карточка из Telegram без заказа">
            <a href={telegramHref(card)} target="_blank" rel="noreferrer">Открыть карточку</a>. Найдите заказ и привяжите карточку через «Ещё» → «Исправить» или запишите заказ.
          </Notice>
        )}
        {calendar && <CalendarView orders={orders} view={view} canMove={data.viewer.owner || data.viewer.lead} animateEnter={viewSwitchedRef.current} />}
        {!calendar && <RowGlide of={boardRef} order={listKey} rows=":scope > .cf-orders > .cf-card:not(.cf-card--complete), :scope > .cf-folds" />}
        {!calendar && <OrderList orders={orders} view={view} className={viewSwitchedRef.current ? "cf-view-in" : undefined} />}
        {loading && <Skeleton height={48} />}
        {hasDone && done.isError && <ErrorState onRetry={() => void done.refetch()}>Не удалось обновить отданные и закрытые заказы.</ErrorState>}
        {hasFindings && findings.isError && <ErrorState onRetry={() => void findings.refetch()}>Не удалось обновить находки.</ErrorState>}
        {!loading && empty && <p className="cf-empty">{query || model ? "Ничего не нашлось" : "Заказов пока нет"}</p>}
        {!empty && !orders.length && !query && !calendar && <p className="cf-empty">В работе заказов нет</p>}
        <div className="cf-folds" ref={checks} id="findings">
          {findingFold(found.filter(withAmount), "Проверить оплату", Wallet, true)}
          <OrderFold kind="held" orders={held} view={view} query={query} />
          {findingFold(found.filter((item) => !withAmount(item)), "Запросы без суммы", MessageCircle)}
          <OrderFold kind="given" orders={given} view={view} query={query} />
          <OrderFold kind="closed" orders={closed} view={view} query={query} />
          {findingFold(dismissed, "Бот закрыл за две недели", X)}
        </div>
        {data.capped && <p className="cf-muted">Показаны первые 500 заказов.</p>}
        {hasDone && done.data?.capped && <p className="cf-muted">Загружена только часть отданных и закрытых заказов.</p>}
      </div>
      {outside && !(hasDone && done.isPending) && <OrderDrawer code={code} framed={framed} viewerOwner={data.viewer.owner} onClose={() => change({ order: null })} />}
    </>
  );
}
