import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useSearchParams } from "react-router";
import { hubErrorStatus } from "@agency_hub_core/ui/hubClient";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Activity, Archive, ArrowDown, ArrowDownLeft, ArrowUp, ArrowUpRight, Check, ChevronDown, CircleDashed, Clock3, Eye, EyeOff, Folder, ListChecks, ListFilter, ListPlus, MessageCircle, MessageSquareDashed, MessagesSquare, PanelRight, Radio, Search, Star, MousePointer2, UserRoundPlus, UsersRound, Wallet, X, type LucideIcon } from "lucide-react";
import type { FanSourceBoard, FanSourceView } from "@agency_hub_core/contracts";
import { fanSourceListBuilder, type WbBuilder } from "@agency_hub_core/shared";
import { kernel } from "@/shared/hub";
import { previewId } from "@/app/document";
import { ScreenHeader } from "@/shared/ScreenHeader";
import { useSourceLinks } from "@/shared/reactivation";
import { useAnswer } from "@/shared/rows/useBuilt";
import { useTurn } from "./useTurn.js";
import { useMe } from "@/shared/useMe";
import { useMinute } from "../useMinute.js";
import { Avatar, Card } from "./Card.js";
import { Reader } from "./Reader.js";
import { accessLost, actionDetail, actionName, canChat, clock, compareRows, day, elapsed, groupMatches, lane, lastName,
  nameOf, orderFor, queueGroups, queued, returned, shortId, sortLabels, subscribed, total, unpaid, usd, when,
  type Order, type Prefs, type QueueGroup, type Row, type Sort } from "./model.js";
import "./sources.css";

function SyncClock({ label, at, sync, asOf }: {
  label: string; at: string | null; sync: FanSourceBoard["roster"]; asOf: string;
}) {
  const { cadenceSeconds, state } = sync;
  const period = cadenceSeconds % 3600 ? `${cadenceSeconds / 60} мин` : `${cadenceSeconds / 3600} ч`;
  const time = at && day(at) === day(asOf) ? clock(at) : when(at);
  const scope = label === "Чаты" ? "Сверка последних чатов страницы. Новые реплики поступают в архив отдельно."
    : "Полная сверка подписчиков по этой ссылке.";
  return <span data-state={state} title={`${scope} ${when(at)} МСК. По графику каждые ${period}.`}>
    {label} {state === "waiting" ? "обновляются" : at ? time : "нет данных"}{state === "late" && " · задержка"}
    {label === "Подписчики" && <em>каждые {period}</em>}
  </span>;
}

const boardHere: WbBuilder<{ binding: number }, FanSourceBoard | null> = fanSourceListBuilder;
const automatic = { retry: false, refetchOnWindowFocus: "always", refetchOnReconnect: "always" } as const;

export function ReactivationScreen({ modes, privacy }: {
  modes?: ReactNode;
  privacy?: { mask: boolean; toggle: () => void };
} = {}) {
  const { user, canReactivate: allowed } = useMe();
  const client = useQueryClient();
  const [params, setParams] = useSearchParams();
  const links = useSourceLinks(user?.id, allowed, true);
  const sources = links.data?.sources ?? [];
  const source = params.has("source") ? sources.find((s) => String(s.binding) === params.get("source")) : sources[0];
  const binding = source?.binding;
  const queryKey = useMemo(() => ["fanSourceList", user?.id, binding] as const, [user?.id, binding]);
  const open = allowed && !accessLost(links.error) ? binding : undefined;
  const board = useAnswer(boardHere, open === undefined ? null : { binding: open }, {
    ...automatic, queryKey, queryFn: ({ signal }) => kernel.fanSourceList({ params: { binding: String(binding) } }, { signal }),
    enabled: open !== undefined, refetchInterval: 30_000,
  });
  const refresh = () => {
    if (!allowed) return;
    void links.refetch();
    if (binding) {
      void board.refetch();
      void client.invalidateQueries({ queryKey: ["fanSourceHistory", user?.id, binding] });
    }
  };
  const error = links.isError || board.isError || links.isPaused || board.isPaused;
  const unavailable = accessLost(links.error) || accessLost(board.error);
  const data = allowed && !unavailable ? board.data : undefined;
  const [ownMask, setMask] = useState(false);
  const mask = privacy?.mask ?? ownMask;
  return <>
    <ScreenHeader title="Реактивация" fill tabs={modes}
      meta={data ? <span className="sf-sync">
        <b>{data.source.title}</b><span>Сверка</span>
        <SyncClock label="Подписчики" at={data.walkedAt} sync={data.roster} asOf={data.asOf} />
        <SyncClock label="Чаты" at={data.dialogs.at} sync={data.dialogs} asOf={data.asOf} /> МСК
      </span> : null}
      updatedAt={data && board.dataUpdatedAt ? Date.parse(data.asOf) : 0} stale={error} refreshing={board.isFetching || links.isFetching} onRefresh={refresh}
      actions={<div className="sf-head-actions">
        {!unavailable && sources.length > 1 && <select aria-label="Источник" value={binding} onChange={(e) => setParams({ source: e.target.value })}>
          {sources.map((s) => <option key={s.binding} value={s.binding}>{s.title}</option>)}</select>}
        <button title={mask ? "Показать имена и текст" : "Скрыть имена и текст"} aria-pressed={mask} onClick={privacy?.toggle ?? (() => setMask(!mask))}>
          {mask ? <EyeOff size={17} /> : <Eye size={17} />}</button>
      </div>} />
    <div className="wb-content sf-wrap">
      {!allowed || unavailable || (!links.isPending && !error && !source) ? <div className="sf-empty">
          {allowed && params.has("source") ? <>Источник недоступен<button onClick={() => setParams(modes ? { mode: "sources" } : {})}>К доступным источникам</button></>
            : "Нет доступных источников"}</div>
        : error && !data ? <div className="sf-empty">Не удалось загрузить источник<button onClick={refresh}>Повторить</button></div>
        : !data || !user ? <div className="sf-empty">Загружаем список…</div>
        : <Workspace key={`${user.id}:${binding}`} queryKey={queryKey} board={data} user={user.id} offline={error} mask={mask} refresh={refresh} />}
    </div>
  </>;
}

type Filter = { key: string; label: string; icon: LucideIcon; match: (r: Row) => boolean; sort?: Sort; heading?: string };
function filters(p: Prefs, asOf: string): Filter[] {
  const since = Date.parse(asOf) - 86400000;
  return [
    { key: "all", label: "Весь трафик", icon: UsersRound, match: () => true },
    { key: "queue", label: "К работе", icon: ListChecks, match: queued },
    { key: "busy", label: "В работе", icon: MessagesSquare, match: (r) => lane(r) === "busy" },
    { key: "later", label: "Отложены", icon: Clock3, match: (r) => lane(r) === "later" },
    { key: "wait", label: "Пауза", icon: CircleDashed, match: (r) => lane(r) === "wait" },
    { key: "check", label: "Проверить", icon: Eye, match: (r) => lane(r) === "check" },
    { key: "stop", label: "Вне очереди", icon: Archive, match: (r) => lane(r) === "stop" },
    { key: "me", heading: "Касания сегодня · МСК", label: "Мои", icon: ArrowUpRight, match: (r) => r.mineToday, sort: "lastOut" },
    { key: "today", label: "Вся команда", icon: UsersRound, match: (r) => r.today, sort: "lastOut" },
    { key: "fresh", heading: "Выборки", label: "Новые за сутки", icon: UserRoundPlus, match: (r) => Date.parse(r.linked) >= since, sort: "linked" },
    { key: "day", label: "Изменения за сутки", icon: Activity, match: (r) => [r.started, r.linked, r.last, r.lastPaid, r.closed].some((t) => t && Date.parse(t) >= since), sort: "last" },
    { key: "last", label: "Фан писал последним", icon: MessageCircle, match: (r) => r.side === "fan" && !r.archiveBehind && !r.closed, sort: "last" },
    { key: "hi", label: "Только Hi", icon: MessageSquareDashed, match: (r) => subscribed(r) && !r.personal && !!r.lastOut, sort: "online" },
    { key: "back", label: "Онлайн через 48 ч", icon: Radio, match: returned, sort: "online" },
    { key: "empty", label: "Нет личных реплик", icon: CircleDashed, match: (r) => !!r.started && !r.archiveBehind && !r.last, sort: "started" },
    { key: "no-contact", label: "Без исходящих", icon: ArrowUpRight, match: (r) => subscribed(r) && !r.lastOut, sort: "started" },
    { key: "personal", label: "Писали лично", icon: MessagesSquare, match: (r) => subscribed(r) && r.personal > 0, sort: "lastOut" },
    { key: "five", label: "5+ входящих · $0", icon: MessagesSquare, match: unpaid, sort: "incoming" },
    { key: "paid", label: "С оплатой", icon: Wallet, match: (r) => r.payments > 0, sort: "netMills" },
    { key: "closed", label: "Период завершён", icon: Archive, match: (r) => !!r.closed },
    { key: "unclear", label: "Уточнить источник", icon: ListFilter, match: (r) => r.basis !== "single" },
    { key: "stars", heading: "Мои списки", label: "Избранное", icon: Star, match: (r) => p.stars.includes(r.id) },
    ...p.lists.map((l, i) => ({ key: `list-${i}`, label: l.name, icon: Folder, match: (r: Row) => l.members.includes(r.id) })),
  ];
}

const cols: Sort[] = ["name", "priority", "side", "online", "netMills"];
type RowActions = {
  over: (r: Row, pointer: string) => void; out: () => void;
  open: (r: Row) => void; tick: (r: Row, range: boolean) => void; launch: (r: Row) => void;
};
type RowProps = {
  row: Row; mask: boolean; selected: boolean; ticked: boolean; starred: boolean; seen: boolean;
  /** The list goes by how long a fan waits: the row says since when. */
  waiting: boolean;
  asOf: string; ready: boolean; locked: boolean; on: RowActions;
};
const SourceRow = memo(function SourceRow({ row: r, mask, selected, ticked, starred, seen, waiting, asOf, ready, locked, on }: RowProps) {
  return <div className="sf-columns sf-row" data-selected={selected} data-member={r.id}
    onPointerEnter={(e) => on.over(r, e.pointerType)} onPointerLeave={on.out} onClick={() => on.open(r)}>
    <input type="checkbox" aria-label={`Выбрать ${nameOf(r, mask)}`} checked={ticked}
      onClick={(e) => { e.stopPropagation(); on.tick(r, e.shiftKey); }} onChange={() => undefined} />
    <button className="sf-person" data-col="name">
      <Avatar row={r} mask={mask} /><span><b>{nameOf(r, mask)}{starred && <Star />}{seen && <Check />}</b>
        <small>{!mask && r.handle ? `@${r.handle.replace(/^@/, "")}` : shortId(r)}</small></span>
    </button>
    <div data-col="priority" className="sf-outcome" data-lane={lane(r)} data-kind={r.work.kind}>
      <strong className="sf-truncate">{actionName(r, mask)}</strong>
      <small className="sf-truncate">{actionDetail(r, asOf)}</small>
    </div>
    <div className="sf-last" data-col="side" data-who={r.archiveBehind ? null : r.side} title={when(r.last)}>
      <div>{!r.archiveBehind && r.side && (r.side === "fan" ? <ArrowDownLeft /> : <ArrowUpRight />)}
        <span className="sf-truncate">{r.side || r.archiveBehind ? lastName(r, mask) : "—"}</span>
      </div>
      {r.last && !r.archiveBehind && <small>{waiting && r.waitingSince ? `с ${when(r.waitingSince)}` : when(r.last)}</small>}
    </div>
    <span data-col="online" title={when(r.online)} className="sf-online" data-fresh={!!r.online && Date.parse(asOf) - Date.parse(r.online) < 600_000}>
      {r.online ? elapsed(r.online, asOf) : "—"}</span>
    <span data-col="netMills" className={r.netMills > 0 ? "sf-profit" : ""}>{r.started ? usd(r.netMills) : "—"}</span>
    <span className="sf-jump-col">{canChat(r) && !mask && <button className="sf-jump" disabled={locked || !ready}
      aria-label={`Открыть ChatSpace · ${nameOf(r, mask)}`} title={ready ? "Взять на 10 минут и открыть ChatSpace" : "Аккаунт ChatSpace не подтверждён"}
      onClick={(e) => { e.stopPropagation(); on.launch(r); }}><ArrowUpRight /></button>}</span>
  </div>;
});

type RowsProps = Omit<RowProps, "row" | "selected" | "ticked" | "starred" | "seen"> & {
  rows: Row[]; selected: number | undefined; ticked: number[]; stars: number[]; seen: (r: Row) => boolean;
  /** An open chat stands over the list. */
  covered: boolean;
};
/** The list stays as it was drawn for as long as a chat covers it, and catches up when the reader comes back. */
const Rows = memo(function Rows({ rows, selected, ticked, stars, seen, covered: _, ...row }: RowsProps) {
  return rows.map((r) => <SourceRow key={r.id} {...row} row={r} selected={r.id === selected}
    ticked={ticked.includes(r.id)} starred={stars.includes(r.id)} seen={seen(r)} />);
}, (drawn, next) => next.covered || (Object.keys(next) as (keyof RowsProps)[]).every((key) => key === "covered" || drawn[key] === next[key]));

type Editing = { ids: number[]; mode: "list" | "note"; text: string; initial?: string };
type Props = { board: FanSourceBoard; user: number; offline: boolean; queryKey: readonly unknown[]; mask: boolean; refresh: () => void };
function Workspace({ board, user, offline, queryKey, mask, refresh }: Props) {
  const { rows, source, view } = board;
  const asOf = useMinute(board.asOf);
  const prefs = view.preferences;
  const client = useQueryClient();
  const [list, setList] = useState("queue");
  const [topic, setTopic] = useState<QueueGroup>("");
  const { take, working } = useTurn(source.binding, queryKey);
  const pending = useMutation({
    mutationFn: (updated: FanSourceView) => kernel.fanSourceSaveView({ params: { binding: String(source.binding) }, body: updated }),
    onSuccess: async (saved) => {
      await client.cancelQueries({ queryKey });
      client.setQueryData<FanSourceBoard>(queryKey, (old) => old && old.view.revision < saved.revision ? { ...old, view: saved } : old);
    },
    onError: (error) => {
      if (hubErrorStatus(error) === 409 || accessLost(error)) void client.invalidateQueries({ queryKey });
    },
    retry: false,
  });
  const [selected, select] = useState<number | null>(null);
  const [picked, pick] = useState<number[]>([]);
  const [preview, peek] = useState<number | null>(null);
  const [hover, setHover] = useState(false);
  const [hidden, setHidden] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [skip, setSkip] = useState(false);
  const [params, setParams] = useSearchParams();
  const reading = params.has("member");
  const member = Number(params.get("member"));
  function read(id: number | null) {
    if (!reading && !id) return;
    const updated = new URLSearchParams(params);
    updated.set("source", String(source.binding));
    if (id) updated.set("member", String(id)); else updated.delete("member");
    setParams(updated, { replace: true, preventScrollReset: true });
  }
  const [target, setTarget] = useState<{ ref: string } | null>(null);
  const [mobileCard, showCard] = useState(false);
  const [rail, showRail] = useState(false);
  const [chatVersion, setChatVersion] = useState<string | null>(null);
  const [editing, edit] = useState<Editing | null>(null);
  const [find, search] = useState("");
  const [order, sort] = useState<Order[]>([orderFor("priority")]);
  const scroller = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const anchor = useRef<number | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const controls = useMemo(() => filters(prefs, asOf), [prefs, asOf]);
  const current = controls.find((f) => f.key === list) ?? controls[0]!;
  const checked = useCallback((r: Row) => !r.archiveBehind && prefs.seen[r.id] === r.version, [prefs]);
  const visible = useMemo(() => {
    const q = find.trim().replace(/^@/, "").toLowerCase().replace("–", "-");
    return rows.filter((r) => current.match(r) && (!topic || groupMatches(r, topic)) && (!skip || !checked(r))
      && (!q || [shortId(r), ...(mask ? [] : [r.name, r.ref, r.handle, r.sender ?? "", r.lastSender ?? ""])].some((s) => s.toLowerCase().replace("–", "-").includes(q))))
      .sort(compareRows(order, mask));
  }, [checked, current, find, mask, order, rows, skip, topic]);
  // Who the card was last of. On rows a command is seen in the list before its answer: until it comes the card stays theirs.
  const cursor = useRef<{ id: number; pos: number; next?: number; previous?: number } | null>(null);
  const match = visible.find((r) => r.id === selected);
  const focused = reading ? rows.find((r) => r.id === member)
    : match ?? ((working || pending.isPending) && rows.find((r) => r.id === cursor.current?.id) || visible[0]);
  const row = (!reading && hover && !pinned && visible.find((r) => r.id === preview)) || focused;
  const index = row ? visible.indexOf(row) : -1;
  // A chat can leave a live filter when it is taken, answered or put aside. Remember its
  // neighbours so the next click keeps the reader's place, including in a sorted subset.
  const navigation = useRef(0);
  useEffect(() => {
    if (row && index >= 0) cursor.current = { id: row.id, pos: index, next: visible[index + 1]?.id, previous: visible[index - 1]?.id };
  }, [row, index, visible]);
  function neighbour(delta: number) {
    if (index >= 0) return visible[index + delta];
    const c = cursor.current;
    if (!c || c.id !== row?.id) return delta > 0 ? visible[0] : undefined;
    return visible.find((r) => r.id === (delta > 0 ? c.next : c.previous))
      ?? (delta > 0 ? visible[c.pos] ?? visible[0] : visible[c.pos - 1]);
  }
  const stale = offline || (reading && !!chatVersion && chatVersion !== row?.version);
  const locked = previewId !== null || working || stale || !!row?.archiveBehind || (reading && !chatVersion);
  const active = useMemo(() => picked.filter((id) => visible.some((r) => r.id === id)), [picked, visible]);
  async function save(preferences: Prefs) {
    if (previewId !== null || pending.isPending) return false;
    try {
      await pending.mutateAsync({ revision: view.revision, preferences });
      return true;
    } catch { return false; }
  }
  function stop() { if (timer.current) clearTimeout(timer.current); }
  useEffect(() => stop, []);
  useEffect(() => { if (mask) { edit(null); search(""); } }, [mask]);
  function clearPeek() { stop(); peek(null); }
  function reset() {
    navigation.current++;
    clearPeek(); pick([]); select(null); read(null); setTarget(null); showCard(false); showRail(false);
    anchor.current = null;
    if (scroller.current) scroller.current.scrollTop = 0;
  }
  function open(r: Row, ref?: string) {
    navigation.current++;
    clearPeek(); select(r.id); read(r.id); setTarget(ref ? { ref } : null); showCard(false); setHidden(false);
  }
  function step(delta: number) {
    const next = neighbour(delta);
    if (!next) return;
    navigation.current++;
    clearPeek(); select(next.id); if (reading) read(next.id); setTarget(null); showCard(false);
    scroller.current?.querySelector(`[data-member="${next.id}"]`)?.scrollIntoView({ block: "nearest" });
  }
  function launch(r: Row) {
    if (locked || mask || !board.chatReady || !canChat(r)) return;
    if (!reading) open(r);
    void take(r, "open");
  }
  async function putAside(r: Row) {
    if (locked || mask) return;
    const start = navigation.current;
    const ok = await take(r, "later");
    if (ok && start === navigation.current) {
      if (neighbour(1)) step(1);
      else if (reading && list === "queue" && visible.length > 1) open(visible[0]!);
      else { clearPeek(); select(null); closeReader(); }
    }
  }
  function mark() {
    if (!row || locked) return;
    const seen = { ...prefs.seen };
    if (checked(row)) delete seen[row.id]; else seen[row.id] = row.version;
    const start = navigation.current;
    void save({ ...prefs, seen }).then((ok) => {
      if (!ok || start !== navigation.current) return;
      if (checked(row)) return;
      if (index + 1 < visible.length) step(1);
      else if (skip) { clearPeek(); select(null); read(null); }
    });
  }
  function toggleStar() {
    if (!row) return;
    clearPeek(); select(row.id);
    void save({ ...prefs, stars: prefs.stars.includes(row.id) ? prefs.stars.filter((n) => n !== row.id) : [...prefs.stars, row.id] });
  }
  function add(ids: number[]) { clearPeek(); edit({ ids, mode: "list", text: "" }); }
  function note() {
    if (!row || mask) return;
    const text = prefs.notes[row.id] ?? "";
    clearPeek(); select(row.id); edit({ ids: [row.id], mode: "note", text, initial: text });
  }
  // An open editor must not silently overwrite a note refreshed from another window. While it saves, the new text is its own.
  const currentNote = editing?.mode === "note" ? prefs.notes[editing.ids[0]!] ?? "" : undefined;
  const conflict = editing?.mode === "note" && !pending.isPending && editing.initial !== currentNote;
  async function submit(name?: string) {
    if (!editing || conflict) return;
    const text = editing.text.trim();
    const next = { ...prefs };
    if (editing.mode === "list") {
      const label = name ?? text;
      if (!label) return;
      next.lists = prefs.lists.some((l) => l.name === label)
        ? prefs.lists.map((l) => l.name === label ? { ...l, members: [...new Set([...l.members, ...editing.ids])] } : l)
        : [...prefs.lists, { name: label, members: editing.ids }];
    } else {
      next.notes = { ...prefs.notes };
      if (text) next.notes[editing.ids[0]!] = text; else delete next.notes[editing.ids[0]!];
    }
    if (await save(next)) { edit(null); pick([]); }
  }
  function resort(key: Sort, multi = false) {
    const previous = order.find((o) => o.key === key);
    const item = previous ? { key, sign: -previous.sign } : orderFor(key);
    sort(multi ? [...order.filter((o) => o.key !== key).slice(0, 2), item] : [item]);
    clearPeek(); if (scroller.current) scroller.current.scrollTop = 0;
  }
  // The rows hold one set of handlers for good: a tick or a step draws the rows it touches.
  const rowActions: RowActions = {
    over(r, pointer) {
      stop();
      if (pointer === "mouse" && hover && !hidden && !pinned && window.matchMedia("(min-width: 961px)").matches) {
        timer.current = setTimeout(() => peek(r.id), 340);
      }
    },
    out: stop,
    open,
    tick(r, range) {
      const i = visible.indexOf(r);
      const other = anchor.current;
      if (range && other !== null) {
        pick([...new Set([...active, ...visible.slice(Math.min(i, other), Math.max(i, other) + 1).map((v) => v.id)])]);
      } else pick(active.includes(r.id) ? active.filter((v) => v !== r.id) : [...active, r.id]);
      anchor.current = i;
    },
    launch,
  };
  const latest = useRef(rowActions);
  useLayoutEffect(() => {
    latest.current = rowActions;
  });
  const [on] = useState<RowActions>(() => ({
    over: (r, pointer) => latest.current.over(r, pointer), out: () => latest.current.out(),
    open: (r) => latest.current.open(r), tick: (r, range) => latest.current.tick(r, range), launch: (r) => latest.current.launch(r),
  }));
  function closeReader() { navigation.current++; read(null); showCard(false); setTarget(null); }
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (editing || e.ctrlKey || e.metaKey || e.altKey || !(e.target instanceof Element) || e.target.closest("input,textarea,select,dialog,[contenteditable=true]")) return;
      if (e.key === "Escape") { clearPeek(); if (rail) showRail(false); else if (mobileCard) showCard(false); else closeReader(); }
      else if (e.key === "/" && !reading) input.current?.focus();
      else if (e.key === "j" || e.key === "ArrowDown" && !reading || e.key === "ArrowRight" && reading) step(1);
      else if (e.key === "k" || e.key === "ArrowUp" && !reading || e.key === "ArrowLeft" && reading) step(-1);
      else if (row && e.key === "Enter" && !e.target.closest("button,a,summary")) { if (reading) mark(); else open(row); }
      else if (e.key === "s") toggleStar();
      else if (e.key === "n") note();
      else return;
      e.preventDefault();
    }
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });
  function choose(key: string) {
    reset(); search(""); setTopic(""); setList(key); setSkip(false);
    sort([orderFor(controls.find((c) => c.key === key)?.sort ?? "priority")]);
  }
  function reload() { pending.reset(); refresh(); }
  const sizes = useMemo(() => {
    const subscribers = rows.filter(subscribed);
    return {
      lists: controls.map((f) => rows.filter(f.match).length),
      groups: queueGroups.map(([id]) => rows.filter((r) => groupMatches(r, id)).length),
      subscribers: subscribers.length,
      written: subscribers.filter((r) => r.lastOut).length,
      personal: subscribers.filter((r) => r.personal).length,
    };
  }, [controls, rows]);
  if (reading && !row) return <div className="sf-empty">Фан недоступен в этом источнике<button onClick={closeReader}>К списку</button></div>;
  const { subscribers, written, personal } = sizes;
  const start = match ?? visible[0];
  return <section className="sf" data-read={reading && !!row} data-side={!hidden && !!row} data-rail={rail} data-card={mobileCard} aria-label="Фаны источника">
    {(rail || mobileCard) && <button className="sf-shade" aria-label="Закрыть панель" onClick={() => { showRail(false); showCard(false); }} />}
    <aside className="sf-rail">
      <div className="sf-brand"><b>{source.title.toLowerCase().includes("reddit") ? "r/" : "#"}</b>
        <div><strong>{source.title}</strong><small>@{source.account}</small></div></div>
      <nav>
        {controls.map(({ key, label, icon: Icon, heading }, i) => <div key={key}>
          {heading && <h4>{heading}</h4>}
          <button aria-pressed={key === current.key} onClick={() => choose(key)}><Icon />
            <span className="sf-truncate">{mask && key.startsWith("list-") ? `Список ${Number(key.slice(5)) + 1}` : label}</span><small>{sizes.lists[i]}</small>
          </button></div>)}
        <button disabled={pending.isPending} onClick={() => { showRail(false); add([]); }}><ListPlus /> Создать список</button>
      </nav>
      <div className="sf-progress" title="Открытые периоды с датой подписки. Только личные исходящие, включая Hi. Рассылки и просмотры не учитываются.">
        <small>Охват подписчиков <b>{written} / {subscribers}</b></small>
        <div className="sf-meter" aria-hidden="true">
          <i style={{ width: `${100 * personal / (subscribers || 1)}%` }} />
          <i style={{ width: `${100 * (written - personal) / (subscribers || 1)}%` }} />
        </div>
        <button onClick={() => choose("personal")}>Лично <b>{personal}</b></button>
        <button onClick={() => choose("hi")}>Только Hi <b>{written - personal}</b></button>
        <button onClick={() => choose("no-contact")}>Без исходящих <b>{subscribers - written}</b></button>
      </div>
    </aside>
    <div className="sf-main">
      {pending.isError && <button className="sf-alert" onClick={reload}>Не сохранилось. Обновить данные</button>}
      <div className="sf-tools" hidden={reading && !!row}>
        <button className="sf-menu" onClick={() => showRail(true)}><ListFilter />Списки</button>
        <strong className="sf-truncate">{mask && list.startsWith("list-") ? "Мой список" : current.label}</strong><small>{visible.length}</small>
        <div className="sf-right sf-tools-right">
          <button title={skip ? "Вернуть просмотренных" : "Скрыть просмотренных мной"} aria-pressed={skip} onClick={() => { reset(); setSkip(!skip); }}><ListChecks /></button>
          <button title="Карточка при наведении" aria-pressed={hover} onClick={() => { clearPeek(); setHover(!hover); }}><MousePointer2 /></button>
          <button className="sf-side-toggle" title="Карточка фана" aria-pressed={!hidden && !!row}
            onClick={() => { clearPeek(); setHidden(!hidden); }}><PanelRight /></button>
          {start && <button className="sf-primary sf-start" onClick={() => open(start)}>{match ? "Продолжить" : "Начать"}<ArrowUpRight /></button>}
        </div>
      </div>
      {list === "queue" && !reading && <div className="sf-topics">
        {queueGroups.map(([id, title], i) => <button key={id} aria-pressed={topic === id}
          onClick={() => { reset(); search(""); setTopic(id); }}>{title}<b>{sizes.groups[i]}</b></button>)}
      </div>}
      <div className="sf-tools sf-query" hidden={(reading && !!row) || active.length > 0}>
        <label><Search /><input ref={input} placeholder="Имя, ник или номер" aria-label="Найти фана" value={find} onChange={(e) => { reset(); search(e.target.value); }} /></label>
        <select aria-label="Сортировка" value={order[0]?.key} onChange={(e) => resort(e.target.value as Sort)}>
          {Object.entries(sortLabels).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
        <button title="Изменить порядок" onClick={() => resort(order[0]!.key)}>{order[0]?.sign === 1 ? <ArrowUp /> : <ArrowDown />}</button>
      </div>
      {/* In the search's place and of its height: the row under the hand does not move with the first tick. */}
      {active.length > 0 && !reading && <div className="sf-tools sf-query sf-picked">
        <small>Выбрано {active.length}</small>
        <button onClick={() => add(active)}><ListPlus />В список</button>
        {current.key.startsWith("list-") && <button onClick={() => {
          void save({ ...prefs, lists: prefs.lists.map((l, i) => `list-${i}` === list ? { ...l, members: l.members.filter((n) => !active.includes(n)) } : l) }).then((ok) => { if (ok) pick([]); });
        }}>Убрать из списка</button>}
        <button className="sf-right" title="Отменить выделение" onClick={() => pick([])}><X /></button>
      </div>}
      {skip && !reading && <button className="sf-skip" onClick={() => setSkip(false)}>Просмотренные скрыты · вернуть<X /></button>}
      <div className="sf-table" ref={scroller} hidden={reading && !!row} onScroll={stop} onPointerLeave={stop}>
        <div className="sf-columns sf-labels">
          <input type="checkbox" aria-label="Выбрать всех в списке" checked={!!visible.length && active.length === visible.length}
            onChange={(e) => pick(e.target.checked ? visible.map((r) => r.id) : [])} />
          {cols.map((col) => {
            const criterion = order.find((o) => o.key === col);
            return <button key={col} data-col={col} onClick={(e) => resort(col, e.shiftKey)} title="Shift добавляет критерий">
              {col === "priority" ? "Действие" : sortLabels[col]}{criterion && (criterion.sign === 1 ? <ArrowUp /> : <ArrowDown />)}
            </button>;
          })}
          <span className="sf-jump-col" />
        </div>
        <Rows rows={visible} covered={reading && !!row} selected={row?.id} ticked={active} stars={prefs.stars} seen={checked} mask={mask}
          waiting={order[0]?.key === "waitingSince"} asOf={asOf} ready={board.chatReady} locked={locked} on={on} />
        {!visible.length && <div className="sf-empty">{find ? "Совпадений нет" : skip ? "Непросмотренных фанов нет" : list === "queue" ? "В этой очереди пока никого нет" : "Список пуст"}
          {list !== "all" && <button onClick={() => { choose("all"); search(find); }}>{find ? "Искать по всему трафику" : "Весь трафик"}</button>}
          {(find || skip || topic) && <button onClick={() => { search(""); setSkip(false); setTopic(""); }}>Сбросить фильтры</button>}</div>}
      </div>
      {reading && row ? <>
        <div className="sf-mobile-card">
          <button onClick={() => showCard(true)}><PanelRight /> Карточка</button>
          {canChat(row) && !mask && <button disabled={locked || !board.chatReady} className="sf-primary" onClick={() => launch(row)}>ChatSpace<ArrowUpRight /></button>}
          <button onClick={() => step(1)} disabled={!neighbour(1)}>Дальше</button>
        </div>
        <Reader key={row.id} user={user} binding={source.binding} boardKey={queryKey} row={row} target={target} mask={mask}
          close={closeReader} onVersion={setChatVersion} refresh={reload} />
      </> : <div className="sf-footer"><span>В списке <b>{visible.length}</b></span><span>Писали сегодня <b>{visible.filter((r) => r.today).length}</b></span>
        <span>С оплатой <b>{visible.filter((r) => r.payments).length}</b></span><b className="sf-profit">{total(visible)}</b></div>}
    </div>
    {row && !hidden && <Card row={row} mask={mask} reading={reading} preview={preview === row.id && preview !== focused?.id}
      pin={pinned} pinned={() => { select(row.id); setPinned(!pinned); clearPeek(); }} index={index} count={visible.length}
      ready={board.chatReady} asOf={asOf} next={!!neighbour(1)} prev={!!neighbour(-1)}
      launch={() => launch(row)} defer={() => void putAside(row)} release={() => void take(row, "release")}
      binding={source.binding} pageLabel={source.pageLabel} star={prefs.stars.includes(row.id)} toggle={toggleStar} check={mark} checked={checked(row)}
      stale={stale} busy={previewId !== null || pending.isPending} locked={locked} note={prefs.notes[row.id] ?? ""} edit={note} add={() => add([row.id])}
      close={() => { if (mobileCard) showCard(false); else if (reading) closeReader(); else { clearPeek(); setHidden(true); } }}
      step={step} read={(ref) => open(row, ref)} />}
    {editing && <dialog className="sf-edit" ref={(el) => { if (el && !el.open) el.showModal(); }} onCancel={() => edit(null)}>
      <form onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <div><h3>{editing.mode === "note" ? "Личная заметка" : `В список · ${editing.ids.length}`}</h3>
          <button type="button" onClick={() => edit(null)} title="Закрыть"><X /></button></div>
        {editing.mode === "note" ? <textarea autoFocus maxLength={1500} placeholder="Видно только вам" value={editing.text}
          onChange={(e) => edit({ ...editing, text: e.target.value })} /> : <>
          {editing.ids.length > 0 && prefs.lists.map((l, i) => <button key={l.name} type="button" disabled={pending.isPending} onClick={() => void submit(l.name)}>
            {mask ? `Список ${i + 1}` : l.name} <ChevronDown /></button>)}
          <input autoFocus maxLength={48} aria-label="Новый список" placeholder="Название нового списка" value={editing.text} onChange={(e) => edit({ ...editing, text: e.target.value })} />
        </>}
        {conflict && <div className="sf-conflict" role="alert">
          <strong>Заметка изменена в другом окне</strong><p>{currentNote || "Заметку удалили"}</p>
          <button type="button" onClick={() => edit({ ...editing, initial: currentNote ?? "" })}>Оставить мой вариант</button>
          <button type="button" onClick={() => edit(null)}>Закрыть без сохранения</button>
        </div>}
        {pending.isError && !conflict && <small role="alert">Изменения не сохранены. Повторите после обновления.</small>}
        <button className="sf-primary" disabled={pending.isPending || conflict || (editing.mode === "list" && !editing.text.trim())}>Сохранить</button>
      </form>
    </dialog>}
  </section>;
}
