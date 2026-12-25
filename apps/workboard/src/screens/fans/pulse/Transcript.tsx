import { ArrowDown, Paperclip } from "lucide-react";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { FanPulseHistory } from "@agency_hub_core/contracts";
import { IconButton } from "@agency_hub_core/ui";
import { clock, usd } from "../sources/model.js";
import "./transcript.css";

type Message = FanPulseHistory["messages"][number];
const date = new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/Moscow" });

function byDay(messages: Message[]) {
  const days = new Map<string, Message[]>();
  for (const message of messages) {
    const label = date.format(Date.parse(message.at));
    const lines = days.get(label);
    if (lines) lines.push(message);
    else days.set(label, [message]);
  }
  return [...days];
}

type Annotate = (line: Message) => void;

function Bubble({ line, name, annotate }: { line: Message; name: string; annotate?: Annotate | undefined }) {
  const { at, sender, media, priceMills, text } = line;
  const kind = line.originalKind ?? line.kind;
  if (kind === "deleted" || kind === "pending") return <p className="fp-event">
    {kind === "deleted" ? "Удалено" : "Сообщение ещё загружается"} · {clock(at)}
  </p>;
  const mine = kind === "us" || kind === "mass" || kind === "fundraiser";
  const author = line.activity === "auto" ? "Автосообщение" : line.activity === "task" ? "Задание · " + (sender ?? "без подписи")
    : kind === "mass" ? "Рассылка" : kind === "fundraiser" ? "Сбор · " + (sender ?? "Страница")
      : mine ? sender ?? (line.ref ? "Без подписи" : "Страница") : name;
  const deleted = line.kind === "deleted";
  return <article data-mine={mine || undefined} data-deleted={deleted || undefined}>
    <header>
      <b>{author}</b>
      {deleted && <span>Удалено</span>}
      <time dateTime={at}>{clock(at)}</time>
    </header>
    {text ? <p dir="auto">{text}</p> : !media && !priceMills && kind !== "tip" && <p>{deleted ? "Текст не сохранился" : "Без текста"}</p>}
    {(media > 0 || !!priceMills || kind === "tip") && <footer>
      {media > 0 && <span><Paperclip size={13} aria-hidden />Вложений · {media}</span>}
      {kind === "tip" ? <b>Чаевые{priceMills ? " · " + usd(priceMills) : ""}</b>
        : !!priceMills && <span>Цена · {usd(priceMills)}</span>}
    </footer>}
    {annotate && line.source && <button className="cr-annotate" onClick={() => annotate(line)}>+ Пометка</button>}
  </article>;
}

export function Transcript({ name, messages, target, hasMore, busy, loadingMore, loadMore, annotate }: {
  annotate?: Annotate | undefined;
  name: string; messages: Message[]; target: { id: string } | undefined;
  hasMore: boolean; busy: boolean; loadingMore: boolean; loadMore: () => void;
}) {
  const reader = useRef<HTMLDivElement>(null);
  const excerpt = useRef<HTMLDivElement>(null);
  const previousHeight = useRef<number | null>(null);
  const [away, setAway] = useState(false);
  const first = messages[0]?.id;
  const last = messages.at(-1)?.id;
  const days = useMemo(() => byDay(messages), [messages]);
  // Whoever stands at the end goes on to the new message; a place above it is not left.
  useLayoutEffect(() => {
    if (!away) reader.current!.scrollTop = reader.current!.scrollHeight;
  }, [last]);
  useLayoutEffect(() => {
    const box = reader.current!;
    const line = excerpt.current;
    box.scrollTop = line ? line.offsetTop - Math.max(48, (box.clientHeight - line.offsetHeight) / 2) : box.scrollHeight;
    // The modal may already have taken focus while the first page was loading.
    if (line || document.activeElement === box.closest('[role="dialog"]')) box.focus({ preventScroll: true });
  }, [target]);
  // Only a prepend moves the reading position. A background refresh must not jump to the end.
  useLayoutEffect(() => {
    const box = reader.current!;
    if (previousHeight.current === null) return;
    box.scrollTop += box.scrollHeight - previousHeight.current;
    previousHeight.current = null;
  }, [first]);
  return <div className="fp-thread">
    <div className="fp-messages" ref={reader} tabIndex={0} data-autofocus role="region" aria-label="Переписка"
      onScroll={({ currentTarget: box }) => setAway(box.scrollHeight - box.clientHeight - box.scrollTop > 120)}>
      {hasMore && <button className="fp-earlier" disabled={busy} onClick={() => {
        previousHeight.current = reader.current!.scrollHeight;
        reader.current!.focus({ preventScroll: true });
        loadMore();
      }}>{loadingMore ? "Загрузка…" : "Показать более ранние"}</button>}
      {days.map(([label, lines]) => <div key={label}>
        <div className="fp-day">{label}</div>
        {lines.map((m) =>
          <div key={m.id} ref={m.id === target?.id ? excerpt : undefined} data-excerpt={m.id === target?.id || undefined}>
            <Bubble line={m} name={name} annotate={annotate} />
          </div>)}
      </div>)}
    </div>
    {away && <IconButton className="fp-latest" icon={ArrowDown} label="К последним сообщениям" variant="secondary"
      onClick={() => { const box = reader.current!; box.scrollTop = box.scrollHeight; box.focus(); }} />}
  </div>;
}
