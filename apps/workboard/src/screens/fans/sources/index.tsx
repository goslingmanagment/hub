import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Activity, Archive, ArrowDown, ArrowDownLeft, ArrowUp, ArrowUpRight, Check, ChevronDown, CircleDashed, Eye, EyeOff, Folder, ListFilter, ListPlus, MessageCircle, MessageSquareDashed, MessagesSquare, PanelRight, Radio, Search, Sparkles, Star, UsersRound, Wallet, X, type LucideIcon } from "lucide-react";
import type { FanSourceBoard, FanSourceView } from "@agency_hub_core/contracts";
import { kernel } from "@/shared/hub";
import { ScreenHeader } from "@/shared/ScreenHeader";
import { useMe } from "@/shared/useMe";
import { PasswordWayIn } from "@/shared/PasswordWayIn";
import { FansTabs, useSourceAccess } from "../frame.js";
import { Avatar, Card } from "./Card.js";
import { Reader } from "./Reader.js";
import { compareRows, day, isQuiet, lastName, nameOf, needsReview, orderFor, returned, shortId, sortLabels, total, unpaid, usd, when, type Order, type Prefs, type Row, type Sort } from "./model.js";
import "./sources.css";

export function FanSourcesScreen() {
  const { user, narrow } = useMe();
  const allowed = useSourceAccess();
  const links = useQuery({ queryKey: ["fanSources", user?.id], queryFn: () => kernel.fanSources(), enabled: allowed, retry: false, gcTime: 0 });
  const [picked, setPicked] = useState<number>();
  const sources = links.data?.sources ?? [];
  const source = sources.find((s) => s.binding === picked) ?? sources[0];
  const binding = source?.binding;
  const queryKey = ["fanSourceList", user?.id, binding] as const;
  const board = useQuery({
    queryKey, queryFn: () => kernel.fanSourceList({ params: { binding: String(binding) } }),
    enabled: allowed && !!binding, retry: false, refetchInterval: 120_000, refetchOnWindowFocus: false, gcTime: 0,
  });
  const refresh = () => { if (!allowed) return; void links.refetch(); if (binding) void board.refetch(); };
  const error = links.isError || board.isError;
  const [mask, setMask] = useState(false);
  return <>
    <ScreenHeader title="Фаны по источникам" fill tabs={<FansTabs />}
      meta={source ? <span>{source.title} · @{source.account} · OnlyFans{board.data?.walkedAt ? ` · Список от ${when(board.data.walkedAt)} МСК` : ""}</span> : null}
      updatedAt={board.dataUpdatedAt} refreshing={board.isFetching} onRefresh={refresh}
      actions={<div className="sf-head-actions">
        {sources.length > 1 && <select aria-label="Источник" value={binding} onChange={(e) => setPicked(Number(e.target.value))}>
          {sources.map((s) => <option key={s.binding} value={s.binding}>{s.title}</option>)}</select>}
        <button title={mask ? "Показать имена и текст" : "Скрыть имена и текст"} aria-pressed={mask} onClick={() => setMask(!mask)}>
          {mask ? <EyeOff size={17} /> : <Eye size={17} />}</button>
      </div>} />
    <div className="wb-content sf-wrap">
      {narrow ? <PasswordWayIn text="Для просмотра переписки войдите на сайте с паролем." />
        : !allowed || (!links.isPending && !error && !source) ? <div className="sf-empty">Нет доступных источников</div>
        : error ? <div className="sf-empty">Не удалось загрузить источник<button onClick={refresh}>Повторить</button></div>
        : !board.data ? <div className="sf-empty">Загружаем список…</div>
        : <Workspace key={binding} queryKey={queryKey} board={board.data} mask={mask} refresh={refresh} />}
    </div>
  </>;
}

type Filter = { key: string; label: string; icon: LucideIcon; match: (r: Row) => boolean; sort?: Sort };
function filters(p: Prefs, asOf: string): Filter[] {
  const since = Date.parse(asOf) - 86400000;
  return [
    { key: "all", label: "Все из источника", icon: UsersRound, match: () => true },
    { key: "day", label: "Изменения за сутки", icon: Activity, match: (r) => [r.started, r.linked, r.last, r.lastPaid, r.closed].some((t) => t && Date.parse(t) >= since), sort: "last" },
    { key: "stars", label: "Избранное", icon: Star, match: (r) => p.stars.includes(r.id) },
    { key: "review", label: "На разбор", icon: Sparkles, match: needsReview },
    { key: "fresh", label: "Без разбора", icon: MessagesSquare, match: (r) => !r.analysis && !r.closed && r.incoming > 0, sort: "last" },
    { key: "last", label: "Фан писал последним", icon: MessageCircle, match: (r) => r.side === "fan" && !r.closed, sort: "last" },
    { key: "five", label: "5+ входящих · $0", icon: MessagesSquare, match: unpaid, sort: "incoming" },
    { key: "hi", label: "Только приветствие", icon: MessageSquareDashed, match: isQuiet, sort: "started" },
    { key: "back", label: "Онлайн через 48 ч", icon: Radio, match: returned, sort: "online" },
    { key: "empty", label: "Без личных сообщений", icon: CircleDashed, match: (r) => !!r.started && !r.last, sort: "started" },
    { key: "no-contact", label: "Не писали лично", icon: ArrowUpRight, match: (r) => !!r.started && !r.closed && !r.firstOut, sort: "arrival" },
    { key: "paid", label: "С оплатой", icon: Wallet, match: (r) => r.payments > 0, sort: "netMills" },
    { key: "closed", label: "Период завершён", icon: Archive, match: (r) => !!r.closed },
    { key: "unclear", label: "Уточнить источник", icon: ListFilter, match: (r) => r.basis !== "single" },
    ...p.lists.map((l, i) => ({ key: `list-${i}`, label: l.name, icon: Folder, match: (r: Row) => l.members.includes(r.id) })),
  ];
}

const cols: Sort[] = ["name", "side", "started", "incoming", "netMills", "online"];
const topics = [["", "Все"], ["reply", "Вопрос"], ["check", "Уточнить"], ["lead", "Тимлиду"]] as const;
type Editing = { ids: number[]; mode: "list" | "note"; text: string };
type Props = { board: FanSourceBoard; queryKey: readonly unknown[]; mask: boolean; refresh: () => void };
function Workspace({ board, queryKey, mask, refresh }: Props) {
  const { rows, source, view } = board;
  const prefs = view.preferences;
  const client = useQueryClient();
  const [list, setList] = useState("all");
  const [topic, setTopic] = useState("");
  const [selected, select] = useState<number | null>(null);
  const [picked, pick] = useState<number[]>([]);
  const [preview, peek] = useState<number | null>(null);
  const [hover, setHover] = useState(true);
  const [hidden, setHidden] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [skip, setSkip] = useState(false);
  const [reading, read] = useState(false);
  const [target, setTarget] = useState<{ ref: string } | null>(null);
  const [mobileCard, showCard] = useState(false);
  const [rail, showRail] = useState(false);
  const [changed, setChanged] = useState<string | null>(null);
  const [editing, edit] = useState<Editing | null>(null);
  const [find, search] = useState("");
  const [order, sort] = useState<Order[]>([orderFor("priority")]);
  const scroller = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const anchor = useRef<number | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const controls = useMemo(() => filters(prefs, board.asOf), [prefs, board.asOf]);
  const current = controls.find((f) => f.key === list) ?? controls[0]!;
  const checked = useCallback((r: Row) => prefs.seen[r.id] === r.version, [prefs]);
  const visible = useMemo(() => {
    const q = find.trim().replace(/^@/, "").toLowerCase().replace("–", "-");
    return rows.filter((r) => current.match(r) && (!topic || topic === r.analysis?.group) && (!skip || !checked(r))
      && (!q || [shortId(r), ...(mask ? [] : [r.name, r.ref, r.handle, r.sender ?? ""])].some((s) => s.toLowerCase().replace("–", "-").includes(q))))
      .sort(compareRows(order, mask));
  }, [checked, current, find, mask, order, rows, skip, topic]);
  const match = visible.find((r) => r.id === selected);
  const focused = reading && !match ? rows.find((r) => r.id === selected) : match ?? visible[0];
  const row = (!reading && hover && !pinned && visible.find((r) => r.id === preview)) || focused;
  const index = row ? visible.indexOf(row) : -1;
  useEffect(() => { if (reading && !row) read(false); }, [reading, row]);
  const active = picked.filter((id) => visible.some((r) => r.id === id));
  const pending = useMutation({
    mutationFn: (updated: FanSourceView) => kernel.fanSourceSaveView({ params: { binding: String(source.binding) }, body: updated }),
    onSuccess: async (saved) => {
      await client.cancelQueries({ queryKey });
      client.setQueryData<FanSourceBoard>(queryKey, (old) => old ? { ...old, view: saved } : old);
    },
    retry: false,
  });
  async function save(preferences: Prefs) {
    if (pending.isPending) return false;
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
    clearPeek(); pick([]); select(null); read(false); setTarget(null); showCard(false); showRail(false);
    anchor.current = null;
    if (scroller.current) scroller.current.scrollTop = 0;
  }
  function open(r: Row, ref?: string) {
    clearPeek(); select(r.id); read(true); setTarget(ref ? { ref } : null); showCard(false); setHidden(false);
  }
  function step(delta: number) {
    const next = visible[index + delta];
    if (!next) return;
    clearPeek(); select(next.id); setTarget(null);
    scroller.current?.querySelector(`[data-member="${next.id}"]`)?.scrollIntoView({ block: "nearest" });
  }
  function mark() {
    if (!row || changed === row.version) return;
    const seen = { ...prefs.seen };
    if (checked(row)) delete seen[row.id]; else seen[row.id] = row.version;
    void save({ ...prefs, seen }).then((ok) => {
      if (!ok) return;
      if (checked(row)) return;
      if (index + 1 < visible.length) step(1);
      else if (skip) { clearPeek(); select(null); read(false); }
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
    clearPeek(); select(row.id); edit({ ids: [row.id], mode: "note", text: prefs.notes[row.id] ?? "" });
  }
  async function submit(name?: string) {
    if (!editing) return;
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
  function closeReader() { read(false); showCard(false); setTarget(null); }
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
  const notifyChange = useCallback(() => setChanged(row?.version ?? null), [row?.version]);
  const stale = changed === row?.version;
  function reload() { setChanged(null); pending.reset(); refresh(); }
  const done = rows.filter(checked).length;
  return <section className="sf" data-read={reading && !!row} data-side={!hidden && !!row} data-rail={rail} data-card={mobileCard} aria-label="Фаны источника">
    {(rail || mobileCard) && <button className="sf-shade" aria-label="Закрыть панель" onClick={() => { showRail(false); showCard(false); }} />}
    <aside className="sf-rail">
      <div className="sf-brand"><b>{source.title.toLowerCase().includes("reddit") ? "r/" : "#"}</b>
        <div><strong>{source.title}</strong><small>@{source.account}</small></div></div>
      <nav>
        {controls.map(({ key, label, icon: Icon, match }, i) => <div key={key}>
          {i === 3 && <h4>После подписки</h4>}{i === 11 && <h4>Подписка и оплаты</h4>}{i === 14 && <h4>Мои списки</h4>}
          <button aria-pressed={key === current.key} onClick={() => {
            reset(); search(""); setTopic(""); setList(key); sort([orderFor(controls[i]?.sort ?? "priority")]);
          }}><Icon className={key === "review" ? "sf-violet" : ""} />
            <span className="sf-truncate">{mask && i >= 14 ? `Список ${i - 13}` : label}</span><small>{rows.filter(match).length}</small>
          </button></div>)}
        {!prefs.lists.length && <h4>Мои списки</h4>}
        <button disabled={pending.isPending} onClick={() => { showRail(false); add([]); }}><ListPlus /> Создать список</button>
      </nav>
      <div className="sf-progress">
        <small>Проверено <b>{done} / {rows.length}</b></small>
        <progress value={done} max={rows.length || 1} />
        <label><input type="checkbox" checked={skip} onChange={() => { reset(); setSkip(!skip); }} />Скрыть проверенных</label>
      </div>
    </aside>
    <div className="sf-main">
      {pending.isError && <button className="sf-alert" onClick={reload}>Не сохранилось. Обновить данные</button>}
      <div className="sf-tools" hidden={reading && !!row}>
        <button className="sf-menu" onClick={() => showRail(true)}><ListFilter />Списки</button>
        <strong className="sf-truncate">{mask && list.startsWith("list-") ? "Мой список" : current.label}</strong><small>{visible.length}</small>
        <div className="sf-right sf-tools-right">
          <button title="Карточка при наведении" aria-pressed={hover} onClick={() => { clearPeek(); setHover(!hover); }}><Eye /></button>
          <button className="sf-side-toggle" title="Карточка фана" aria-pressed={!hidden && !!row}
            onClick={() => { clearPeek(); setHidden(!hidden); }}><PanelRight /></button>
        </div>
      </div>
      <div className="sf-tools sf-query" hidden={reading && !!row}>
        <label><Search /><input ref={input} placeholder="Имя, ник или номер" aria-label="Найти фана" value={find} onChange={(e) => { reset(); search(e.target.value); }} /></label>
        <select aria-label="Сортировка" value={order[0]?.key} onChange={(e) => resort(e.target.value as Sort)}>
          {Object.entries(sortLabels).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
        <button title="Изменить порядок" onClick={() => resort(order[0]!.key)}>{order[0]?.sign === 1 ? <ArrowUp /> : <ArrowDown />}</button>
      </div>
      {list === "review" && !reading && <div className="sf-topics">{topics.map(([id, title]) =>
        <button key={id} aria-pressed={topic === id} onClick={() => { reset(); setTopic(id); }}>{title} {rows.filter((r) => needsReview(r) && (!id || r.analysis?.group === id)).length}</button>)}</div>}
      {active.length > 0 && !reading && <div className="sf-bar">
        <small>Выбрано {active.length}</small>
        <button onClick={() => add(active)}><ListPlus />В список</button>
        {current.key.startsWith("list-") && <button onClick={() => {
          void save({ ...prefs, lists: prefs.lists.map((l, i) => `list-${i}` === list ? { ...l, members: l.members.filter((n) => !active.includes(n)) } : l) }).then((ok) => { if (ok) pick([]); });
        }}>Убрать из списка</button>}
        <button className="sf-right" title="Отменить выделение" onClick={() => pick([])}><X /></button>
      </div>}
      <div className="sf-table" ref={scroller} hidden={reading && !!row} onScroll={stop} onPointerLeave={stop}>
        <div className="sf-columns sf-labels">
          <input type="checkbox" aria-label="Выбрать всех в списке" checked={!!visible.length && active.length === visible.length}
            onChange={(e) => pick(e.target.checked ? visible.map((r) => r.id) : [])} />
          {cols.map((col) => {
            const criterion = order.find((o) => o.key === col);
            return <button key={col} data-col={col} onClick={(e) => resort(col, e.shiftKey)} title="Shift добавляет критерий">
              {col === "incoming" ? "От фана" : sortLabels[col]}{criterion && (criterion.sign === 1 ? <ArrowUp /> : <ArrowDown />)}
            </button>;
          })}
        </div>
        {visible.map((r, i) => <div key={r.id} className="sf-columns sf-row" data-selected={row?.id === r.id} data-member={r.id}
          onPointerEnter={(e) => {
            stop();
            if (e.pointerType === "mouse" && hover && !hidden && !pinned && window.matchMedia("(min-width: 961px)").matches) {
              timer.current = setTimeout(() => peek(r.id), 340);
            }
          }} onPointerLeave={stop} onClick={() => open(r)}>
          <input type="checkbox" aria-label={`Выбрать ${nameOf(r, mask)}`} checked={active.includes(r.id)}
            onClick={(e) => {
              e.stopPropagation();
              const other = anchor.current;
              if (e.shiftKey && other !== null) {
                pick([...new Set([...active, ...visible.slice(Math.min(i, other), Math.max(i, other) + 1).map((v) => v.id)])]);
              } else pick(active.includes(r.id) ? active.filter((v) => v !== r.id) : [...active, r.id]);
              anchor.current = i;
            }} onChange={() => undefined} />
          <button className="sf-person" data-col="name">
            <Avatar row={r} mask={mask} /><span><b>{nameOf(r, mask)}{prefs.stars.includes(r.id) && <Star />}{checked(r) && <Check />}</b>
              <small>{!mask && !r.closed && needsReview(r) ? r.analysis?.title : !mask && r.handle ? `@${r.handle.replace(/^@/, "")}` : shortId(r)}</small></span>
          </button>
          <div className="sf-last" data-col="side" data-who={r.side} title={when(r.last)}>
            {r.side && (r.side === "fan" ? <ArrowDownLeft /> : <ArrowUpRight />)}
            <span className="sf-truncate">{mask && !r.side ? "—" : lastName(r, mask)}</span>
          </div>
          <span data-col="started" title={when(r.started)}>{day(r.started)}</span>
          <span data-col="incoming">{r.started ? r.incoming : "—"}</span>
          <span data-col="netMills" className={r.netMills > 0 ? "sf-profit" : ""}>{r.started ? usd(r.netMills) : "—"}</span>
          <span data-col="online" title={when(r.online)}>{day(r.online)}</span>
        </div>)}
        {!visible.length && <div className="sf-empty">{skip ? "Непроверенных фанов нет" : "Список пуст"}
          {(find || skip || topic) && <button onClick={() => { search(""); setSkip(false); setTopic(""); }}>Сбросить фильтры</button>}</div>}
      </div>
      {reading && row ? <>
        <button className="sf-mobile-card" onClick={() => showCard(true)}><PanelRight /> Карточка · {shortId(row)}</button>
        <Reader key={row.id} binding={source.binding} row={row} target={target} mask={mask} close={closeReader} onChanged={notifyChange} refresh={reload} />
      </> : <div className="sf-footer"><span>В списке <b>{visible.length}</b></span><span>Писали <b>{visible.filter((r) => r.incoming).length}</b></span>
        <span>С оплатой <b>{visible.filter((r) => r.payments).length}</b></span><b className="sf-profit">{total(visible)}</b></div>}
    </div>
    {row && !hidden && <Card row={row} mask={mask} reading={reading} preview={preview === row.id && preview !== focused?.id}
      pin={pinned} pinned={() => { select(row.id); setPinned(!pinned); clearPeek(); }} index={index} count={visible.length}
      pageLabel={source.pageLabel} star={prefs.stars.includes(row.id)} toggle={toggleStar} check={mark} checked={checked(row)}
      stale={stale} busy={pending.isPending} note={prefs.notes[row.id] ?? ""} edit={note} add={() => add([row.id])}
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
        {pending.isError && <small role="alert">Изменения не сохранены. Обновите список и повторите.</small>}
        <button className="sf-primary" disabled={pending.isPending || (editing.mode === "list" && !editing.text.trim())}>Сохранить</button>
      </form>
    </dialog>}
  </section>;
}
