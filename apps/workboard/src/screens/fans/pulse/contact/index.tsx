import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useSearchParams } from "react-router";
import { ArrowDownUp, ChevronDown, Columns2, Info, RotateCw, Search, X } from "lucide-react";
import type { FanPulsePages } from "@agency_hub_core/contracts";
import { useAnswer } from "@/shared/rows/useBuilt";
import { freshWords } from "@/shared/rows/status";
import { clock } from "../../sources/model.js";
import { whale } from "../model.js";
import { contactDesk } from "./data.js";
import { bySection, comparisons, groups, pairs, roster, sections, subject, type Person, type Places, type Section } from "./model.js";
import { ContactTable, type Open } from "./Table.js";
import { ContactReader } from "./Reader.js";
import "./contact.css";

const cuts = {
  union: "Вся выдача", added: "Только в новой", lost: "Только в текущей", shared: "В обеих", moved: "Другое место",
};
type Cut = keyof typeof cuts;
const options = Object.keys(cuts) as Cut[];
function inCut({ before, after }: Places, cut: Cut) {
  if (cut === "added") return !before;
  if (cut === "lost") return !after;
  if (cut === "shared") return !!before && !!after;
  if (cut === "moved") return !!before && !!after && before !== after;
  return true;
}
const selection: Record<Section, string> = {
  today: "Входящие, договорённости, личная связь и проверки. В каждой строке один диалог.",
  incoming: "Последняя личная реплика фана. Вопрос, ответ, реакция и вложение могут быть частью одной серии.",
  promises: "Заказы, просьбы и слова команды. Сверяйте сроки с перепиской.",
  care: "Знакомые люди, личные темы и напоминания. Можно просто поинтересоваться делами.",
  written: "Последнее личное сообщение команды здесь или на другой странице.",
  check: "Пробелы в истории, доступ, спорные пометки и отправки без подтверждения.",
  pauses: "Ограничения, даты команды и ваши напоминания. Входящие и обязательства остаются видны.",
  old: "С последнего личного сообщения прошло не меньше 90 дней.",
  all: "Все видимые спендеры и доступные обязательства. Один фан на двух страницах занимает две строки.",
};
const noRows: never[] = [];
const normalize = (s: string) => s.toLowerCase().replaceAll("ё", "е").trim();
function match(p: Person, query: string) {
  if (!query) return true;
  const { row, topic, board, event } = p;
  const fields = [row.name, row.alias, row.handle, board.page.pageLabel, row.ref, p.us?.author, p.w.holder?.name,
    topic?.kind && subject[topic.kind], topic?.line.text, topic?.entry?.memo, event?.entry?.memo, event?.line.text,
    p.fan?.text, p.us?.text, p.line(p.r.asked?.ref)?.text, p.line(p.r.fan?.question)?.text,
    ...p.r.related?.flatMap((t) => [subject[t.kind], p.line(t.ref)?.text]) ?? [],
    ...p.orders.map((o) => o.code)];
  return fields.some((s) => !!s && normalize(s).includes(query));
}
function comparisonOrder(ranks: Map<string, Places>, old: boolean) {
  const key = old ? "before" : "after", other = old ? "after" : "before";
  return (a: Person, b: Person) => {
    const first = ranks.get(a.id)!, second = ranks.get(b.id)!;
    return (first[key] ?? Infinity) - (second[key] ?? Infinity) || (first[other] ?? Infinity) - (second[other] ?? Infinity) || a.id.localeCompare(b.id);
  };
}

export default function ContactScreen({ pages, user, mask, controls, refresh }: {
  pages: FanPulsePages["pages"]; user: number; mask: boolean; controls: ReactNode; refresh: () => void;
}) {
  const [params, setParams] = useSearchParams();
  const label = params.get("pulsePage");
  const comparing = params.get("mode") === "compare";
  const pair = pairs.find((one) => params.get("pair") === one) ?? "shift";
  const cut = options.find((one) => params.get("diff") === one) ?? "union";
  const section = groups.find((one) => params.get("section") === one) ?? "care";
  const [old, sortOld] = useState(false);
  const [search, setSearch] = useState("");
  const [limit, setLimit] = useState(60);
  const [point, remember] = useState<string>();
  const [focus, aim] = useState<{ id: string; ref?: string }>();
  const list = useRef<HTMLDivElement>(null);
  const prior = useRef<string | null>(null);
  const key = mask ? "" : normalize(search).replace(/^@/u, "");
  const values = { whales: "Крупные", mine: "Мои", unseen: "Не просмотрено", changed: "Новые реплики" };
  const filter = (name: keyof typeof values) => params.get(name) === "1";
  const whales = filter("whales"), mine = filter("mine"), unseen = filter("unseen"), changed = filter("changed");
  const data = useAnswer(contactDesk, { labels: label ? [label] : pages.map((p) => p.pageLabel) });
  const { people, ranks } = useMemo(() => roster(data.data ?? noRows, user, pair), [data.data, user, pair]);
  const entered = useRef(new Map<string, string>());
  const updates = useMemo(() => {
    const set = new Set<string>();
    for (const p of people) {
      const signature = (p.fan?.ref ?? "") + "/" + (p.us?.ref ?? "");
      const initial = entered.current.get(p.id);
      if (initial !== undefined && initial !== signature) set.add(p.id);
    }
    return set;
  }, [people]);
  useEffect(() => {
    for (const p of people) if (!entered.current.has(p.id)) entered.current.set(p.id, (p.fan?.ref ?? "") + "/" + (p.us?.ref ?? ""));
  }, [people]);
  const pool = useMemo(() => people.filter((p) =>
    (!whales || whale(p.row)) && (!mine || p.w.holder?.active && p.w.holder.mine || !!p.w.remind?.day)
    && (!unseen || !p.seen) && (!changed || updates.has(p.id)) && match(p, key)),
  [people, whales, mine, unseen, changed, updates, key]);
  const joint = useMemo(() => pool.filter((p) => ranks.has(p.id)), [pool, ranks]);
  const rows = useMemo(() => comparing
    ? joint.filter((p) => inCut(ranks.get(p.id)!, cut)).sort(comparisonOrder(ranks, old))
    : pool.filter((p) => p.flags[section]).sort(bySection(section)), [joint, ranks, comparing, old, cut, pool, section]);
  const selected = params.get("member");
  const asked = selected && (params.get("contactPage") ?? label) + "." + selected;
  const person = asked ? people.find((p) => p.id === asked) : undefined;
  const index = rows.findIndex((p) => p.id === (asked ?? point));
  const shown = Math.max(index + 1, limit);
  const asOf = data.data?.[0]?.board.asOf;
  const switching = [label, pair, comparing, cut, section, whales, mine, unseen, changed, key, old].join("|");
  useLayoutEffect(() => {
    setLimit(60);
    remember(undefined);
    if (list.current) list.current.scrollTop = 0;
  }, [switching]);
  useEffect(() => {
    if (asked) remember(asked);
    else if (prior.current) {
      const button = list.current?.querySelector<HTMLButtonElement>(".cr-person[aria-current=true]");
      button?.focus({ preventScroll: true });
      button?.scrollIntoView({ block: "nearest" });
    }
    prior.current = asked ?? null;
  }, [asked]);
  useEffect(() => { if (mask) setSearch(""); }, [mask]);
  useEffect(() => { document.title = (comparing ? "Сравнение" : "Диалоги") + " · Реактивация — Workboard"; }, [comparing]);
  function change(values: Record<string, string | null>, replace = false) {
    const next = new URLSearchParams(params);
    for (const name of ["member", "chat", "contactPage"]) next.delete(name);
    for (const [name, value] of Object.entries(values)) {
      if (value) next.set(name, value);
      else next.delete(name);
    }
    setParams(next, { replace, preventScrollReset: true });
  }
  const open: Open = (p, ref) => {
    aim({ id: p.id, ...(ref && { ref }) });
    change({ member: String(p.row.member), chat: "1", contactPage: label ? null : p.board.page.pageLabel }, !!asked);
  };
  const close = () => { aim(undefined); change({}, true); };
  const before = joint.filter((p) => ranks.get(p.id)!.before).length;
  const after = joint.filter((p) => ranks.get(p.id)!.after).length;
  const count = (s: Section) => pool.filter((p) => p.flags[s]).length;
  const isOther = !!key && pool.length > rows.length && !comparing;
  const pageName = (s: string) => mask ? "Страница " + (pages.findIndex((p) => p.pageLabel === s) + 1) : s;
  return <div className="wb-content fp-content cr-content">
    <header className="fp-heading">
      <div className="cr-title">
        <h1>{comparing ? "Сравнение" : "Диалоги"}</h1>
        <label className="cr-select">
          <select aria-label="Страница реактивации" value={label ?? ""} onChange={(e) => change({ pulsePage: e.target.value, pulseModel: null })}>
            <option value="">Все страницы · {pages.length}</option>
            {pages.map((p) => <option key={p.pageLabel} value={p.pageLabel}>{pageName(p.pageLabel)} · {p.platform === "fansly" ? "Fansly" : "OnlyFans"}</option>)}
          </select><ChevronDown size={14} />
        </label>
        {asOf && <small className="cr-stamp" data-warn={data.fresh.state !== "ok" || undefined}>
          {freshWords(data.fresh) || "Срез " + clock(asOf) + " МСК"}</small>}
      </div>
      <div className="fp-page">{controls}
        <button aria-label="Обновить данные" title="Обновить данные" disabled={data.isFetching} onClick={() => { refresh(); void data.refetch(); }}><RotateCw size={16} /></button>
      </div>
    </header>
    {data.data ? <div className="fp-desk">
      {comparing ? <div className="cr-compare">
        <label className="cr-select"><Columns2 size={16}/><select aria-label="Сравнить списки" value={pair}
          onChange={(e) => change({ pair: e.target.value, diff: null })}>
          {pairs.map((id) => <option value={id} key={id}>{comparisons[id][0]} → {sections[comparisons[id][1]]}</option>)}
        </select><ChevronDown size={14}/></label>
        <span>Спендеры <b>{before}</b></span><span>Диалоги <b>{after}</b></span>
        <button className="cr-reorder" onClick={() => sortOld(!old)} title="Переключить порядок">
          <ArrowDownUp size={14} />По {old ? "текущему" : "новому"} месту
        </button>
      </div> : null}
      <nav className="cr-sections" aria-label={comparing ? "Разница выдачи" : "Разделы диалогов"}>
        {comparing ? options.map((v) => <button key={v} aria-pressed={v === cut} onClick={() => change({ diff: v })}>
          {cuts[v]} <b>{joint.filter((p) => inCut(ranks.get(p.id)!, v)).length}</b>
        </button>) : groups.map((v) => <button key={v} aria-pressed={v === section} onClick={() => change({ section: v })}>
          {sections[v]} <b>{count(v)}</b></button>)}
      </nav>
      <section className="fp-queue">
        <div className="cr-filters">
          <label><Search size={16}/><input aria-label="Поиск по диалогам" value={mask ? "" : search} disabled={mask}
            placeholder={mask ? "Имена и текст скрыты" : "Фан, тема, чаттер, заказ"} onChange={(e) => setSearch(e.target.value)}/>
            {search && !mask && <button aria-label="Очистить поиск" onClick={() => setSearch("")}><X size={14}/></button>}
          </label>
          {(Object.keys(values) as (keyof typeof values)[]).map((name) => <button key={name}
            title={name === "mine" ? "Мои закрепления и напоминания" : name === "changed" ? "После открытия экрана" : name === "whales" ? "Группа крупных из текущей выдачи" : undefined}
            aria-pressed={filter(name)} onClick={() => change({ [name]: filter(name) ? null : "1" })}>
            {values[name]}{name === "changed" && " · " + updates.size}</button>)}
          <span aria-live="polite">Диалогов · {rows.length}</span>
        </div>
        <div className="cr-explain"><Info size={14}/>
          {comparing ? "Места на каждой странице до фильтров. Прочерк означает, что фана здесь нет. Учтены ваши отметки в «Спендерах»." : selection[section]}
          {isOther && <button onClick={() => change({ section: "all" })}>Все совпадения · {pool.length}</button>}
        </div>
        {asked && !person && <div className="fp-moved">Карточка недоступна на этой странице. <button onClick={close}>К списку</button></div>}
        <div ref={list} className="fp-list cr-list">
          {rows.length ? <ContactTable rows={rows.slice(0, shown)} ranks={comparing ? ranks : undefined} current={asked || point} mask={mask} pageName={pageName} open={open}/>
            : <div className="fp-blank">{key ? "Здесь совпадений нет" : "В этой подборке пока пусто"}
              <button onClick={() => {
                setSearch("");
                change({ whales: null, mine: null, changed: null, unseen: null, diff: null, section: "all" });
              }}>{comparing ? "Вся выдача" : "Все диалоги"}</button></div>}
          {shown < rows.length && <button className="fp-earlier" onClick={() => setLimit(shown + 60)}>Показать ещё · {rows.length - shown}</button>}
        </div>
      </section>
      {person && <ContactReader key={person.id + "." + mask} p={person} mask={mask} user={user} count={rows.length} close={close} index={index}
        focus={focus?.id === person.id ? focus.ref : undefined} ranks={comparing ? ranks.get(person.id) : undefined}
        step={(n) => { const to = rows[index + n]; if (to) open(to); }} />}
    </div> : <div className="fp-blank" role="status">{data.isPending ? "Сверяем переписку и данные команды…" : "Не удалось получить доступные диалоги"}
      {data.isError && <button onClick={() => void data.refetch()}>Повторить</button>}</div>}
  </div>;
}
