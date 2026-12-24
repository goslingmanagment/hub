import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowDown, ArrowLeft, ArrowUp, ChevronDown, ChevronUp, Link2, LockKeyhole, MessageSquare, Search, X } from "lucide-react";
import type { FanSourceHistory, FanSourceMessage } from "@agency_hub_core/contracts";
import { kernel } from "@/shared/hub";
import { useRowsTab } from "@/shared/rows/useBuilt";
import { accessLost, clock, day, nameOf, usd, when, type Row } from "./model.js";

type Entry = { ref: string; at: string; label?: string; message?: FanSourceMessage };
function timeline(history: FanSourceHistory) {
  const events: Entry[] = history.messages.map((message) => ({ ref: message.ref, at: message.at, message }));
  for (const [i, period] of history.periods.entries()) {
    if (period.started) events.push({ ref: `start:${i}`, at: period.started, label: "Подписка по ссылке" });
    if (period.closed) events.push({ ref: `end:${i}`, at: period.closed, label: "Период завершён" });
  }
  for (const [i, p] of history.payments.entries()) events.push({
    ref: `payment:${i}`, at: p.at, label: `${p.netMills < 0 ? "Корректировка" : p.tip ? "Чаевые" : "Оплата"} · ${usd(p.netMills)} после комиссии`,
  });
  return events.sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || Number(!!a.message) - Number(!!b.message));
}

const types: Record<string, string> = { photo: "фото", video: "видео", gif: "GIF", audio: "аудио", file: "файл" };
function author(m: FanSourceMessage, row: Row, mask: boolean) {
  if (m.kind === "fan") return nameOf(row, mask);
  if (m.kind === "deleted") return "Удалено";
  if (m.kind === "service") return "Событие";
  if (m.kind === "bulk") return "Вероятная рассылка";
  const who = mask ? "Со страницы" : m.sender ? `Чаттер · ${m.sender}` : "Со страницы · автор неизвестен";
  return m.kind === "hi" ? `${who} · Hi` : who;
}

type Props = {
  binding: number; row: Row; mask: boolean; target: { ref: string } | null; close: () => void;
  user: number; boardKey: readonly unknown[]; onVersion: (version: string | null) => void; refresh: () => void;
};
export function Reader(props: Props) {
  const { row, binding, boardKey, onVersion } = props;
  const client = useQueryClient();
  // Keep the reader mounted across edits and new replies. Its version belongs to the result, not the key.
  // On rows a change of the fan's row reads it again (shared/rows/signals.ts); the timer only makes up for a read that failed.
  const ofRows = useRowsTab() !== null;
  const history = useQuery({
    queryKey: ["fanSourceHistory", props.user, binding, row.id], retry: false,
    queryFn: ({ signal }) => kernel.fanSourceHistory({ params: { binding: String(binding), member: String(row.id) } }, { signal }),
    refetchInterval: ({ state }) => (ofRows && state.status !== "error" && state.data?.version === row.version ? false : 15_000),
    refetchOnWindowFocus: "always", refetchOnReconnect: "always",
  });
  const version = history.data?.version;
  const lost = accessLost(history.error);
  const retry = history.refetch;
  const failed = history.isError || history.isPaused;
  useLayoutEffect(() => {
    onVersion(failed ? "unavailable" : version ?? null);
    return () => onVersion(null);
  }, [failed, version, onVersion]);
  // The list and the reader can each be the first to observe a change. Reconcile once per
  // mismatched pair, coalescing any reads already in flight; regular polls handle a failed retry.
  useEffect(() => {
    if (!lost && (!version || version === row.version)) return;
    void client.invalidateQueries({ queryKey: boardKey, exact: true }, { cancelRefetch: false });
    if (!lost) void retry({ cancelRefetch: false });
  }, [boardKey, client, lost, retry, row.version, version]);
  if (lost || !history.data) return <div className="sf-reader"><button onClick={props.close}><ArrowLeft /> К списку</button>
    <div className="sf-empty">{failed ? <><span>Чат недоступен</span><button onClick={() => void history.refetch()}>Повторить</button></> : "Загружаем переписку…"}</div></div>;
  return <Transcript {...props} history={history.data} changed={version !== row.version} failed={failed} />;
}

function Transcript({ history, row, close, mask, target, changed, failed, refresh }: Props & { history: FanSourceHistory; changed: boolean; failed: boolean }) {
  const entries = useMemo(() => timeline(history), [history]);
  const refs = useRef(new Map<string, HTMLDivElement>());
  const [query, setQuery] = useState<string | null>(null);
  const [match, setMatch] = useState(0);
  const needle = query?.trim().toLowerCase();
  const matches = needle && !mask ? history.messages.filter((m) => (m.text + " " + m.tipText).toLowerCase().includes(needle)) : [];
  const found = matches[match]?.ref;
  const last = entries.at(-1)?.ref;
  const lastIn = history.messages.findLast((m) => m.kind === "fan")?.ref;
  const start = history.periods.at(-1)?.started ? `start:${history.periods.length - 1}` : undefined;
  function jump(id?: string, instant = false) {
    if (!id) return;
    const element = refs.current.get(id);
    const motion = !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    element?.scrollIntoView({ block: "center", behavior: instant || !motion ? "instant" : "smooth" });
    if (motion && (!instant || id !== last)) element?.animate([{ opacity: 0.48 }, { opacity: 1 }], { duration: 420 });
  }
  const atEnd = useRef(true);
  const previous = useRef<{ target: Props["target"]; last: string | undefined } | null>(null);
  const [unread, setUnread] = useState(false);
  useLayoutEffect(() => {
    const prev = previous.current;
    previous.current = { target, last };
    if (!prev || target !== prev.target) jump(target?.ref ?? last, true);
    else if (prev.last !== last && last) {
      if (atEnd.current && !needle) jump(last, true);
      else setUnread(true);
    }
  }, [target, last, needle]);
  useLayoutEffect(() => { if (found) jump(found); }, [found]);
  const seek = (delta: number) => matches.length && setMatch((match + matches.length + delta) % matches.length);
  const dict = new Map(history.messages.map((m) => [m.ref, m]));
  return <div className="sf-reader">
    <div className="sf-bar">
      <button onClick={close}><ArrowLeft />К списку</button>
      {query === null || mask ? <>
        <strong className="sf-truncate">{nameOf(row, mask)}</strong>
        <small>{history.messages.filter((m) => m.kind !== "deleted").length} сообщ.</small>
        <button className="sf-right" disabled={mask} title="Поиск по переписке" onClick={() => setQuery("")}><Search /> Поиск</button>
      </> : <>
        <input autoFocus aria-label="Поиск в переписке" placeholder="Найти сообщение" value={query} onChange={(e) => { setMatch(0); setQuery(e.target.value); }}
          onKeyDown={(e) => { if (e.key === "Escape") { setQuery(null); e.stopPropagation(); } if (e.key === "Enter") seek(e.shiftKey ? -1 : 1); }} />
        <small>{matches.length ? match + 1 : 0}/{matches.length}</small>
        <button title="Предыдущее совпадение" onClick={() => seek(-1)}><ChevronUp /></button>
        <button title="Следующее совпадение" onClick={() => seek(1)}><ChevronDown /></button>
        <button title="Закрыть поиск" onClick={() => setQuery(null)}><X /></button>
      </>}
    </div>
    {failed ? <button className="sf-alert" onClick={refresh}>Не удалось обновить чат · повторить</button>
      : row.archiveBehind ? <div className="sf-syncing" role="status">Новое сообщение ещё не попало в архив</div>
      : changed && <div className="sf-syncing" role="status">Обновляем переписку и карточку…</div>}
    <div className="sf-chat" tabIndex={0} aria-label="Архив переписки" onScroll={(e) => {
      const area = e.currentTarget;
      atEnd.current = area.scrollHeight - area.clientHeight - area.scrollTop < 36;
      if (atEnd.current && unread) setUnread(false);
    }}>
      {entries.length === 0 && <div className="sf-empty">В архиве нет сообщений</div>}
      {entries.map(({ ref, at, label, message: m }, i) => {
        const previous = entries[i - 1], reply = m?.reply ? dict.get(m.reply) : null;
        const newDay = !previous || day(previous.at) !== day(at);
        const who = m ? author(m, row, mask) : "";
        const head = newDay || !previous?.message || who !== author(previous.message, row, mask)
          || Date.parse(at) - Date.parse(previous.at) > 600000;
        return <Fragment key={ref}>
          {newDay && <div className="sf-day">{day(at)} {new Date(at).toLocaleDateString("ru-RU", { timeZone: "Europe/Moscow", year: "numeric" })}</div>}
          <div className={m ? `sf-message sf-${m.kind}${ref === found || (!needle && ref === target?.ref) ? " sf-match" : ""}` : "sf-event"}
            ref={(node) => { if (node) refs.current.set(ref, node); else refs.current.delete(ref); }}>
            {m && m.kind !== "deleted" ? <>
              {head && <strong>{who}</strong>}
              <div className="sf-bubble">
                {reply && <button className="sf-quote" onClick={() => jump(reply.ref)}>
                  {author(reply, row, mask)} · {mask ? "•••" : reply.text.slice(0, 100) || "К сообщению"}
                </button>}
                {mask ? "Текст скрыт" : <>{m.text || (!m.tipText && !m.media.length && !m.tipMills ? "Без текста" : "")}
                  {m.tipText && m.tipText !== m.text && <div className="sf-caption">{m.tipText}</div>}
                  {m.media.length > 0 && <div className="sf-attach">{Array.from(new Set(m.media)).map((k) =>
                    <span key={k}>{m.media.filter((v) => k === v).length} {types[k] ?? "влож."}</span>)}</div>}
                  {!!m.tipMills && <small>Чаевые · {usd(m.tipMills)}</small>}
                  {!!m.priceMills && <small>Цена · {usd(m.priceMills)}</small>}</>}
                <time title={when(at)}>{clock(at)}</time>
              </div></> : <small>{label ?? "Сообщение удалено"} · {clock(at)}</small>}
          </div>
        </Fragment>;
      })}
    </div>
    <div className="sf-bar sf-bottom">
      <button title="В начало" onClick={() => jump(entries[0]?.ref)}><ArrowUp /><span>В начало</span></button>
      <button disabled={!start} title="К подписке" onClick={() => jump(start)}><Link2 /><span>К подписке</span></button>
      <button disabled={!lastIn} className="sf-accent" title="Последнее от фана" onClick={() => jump(lastIn)}><MessageSquare />От фана</button>
      <button title={unread ? "Новые события" : "В конец"} className={unread ? "sf-new" : ""} onClick={() => jump(last)}>
        <ArrowDown />{unread ? "Новое" : <span>В конец</span>}
      </button>
      <small className="sf-right" title="Только доступный архив"><LockKeyhole /> Только чтение</small>
    </div>
  </div>;
}
