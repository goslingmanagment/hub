import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, ArrowUpDown, Check, ChevronRight, Clock3, Paperclip } from "lucide-react";
import { FAN_PULSE_PREVIEW_BATCH, type FanPulsePreview } from "@agency_hub_core/contracts";
import { kernel } from "@/shared/hub";
import { day, usd, when } from "../sources/model.js";
import {
  accessSignal, action, cues, elapsed, lanes, markKey, onPause, resumeOn, risk, shortName, signalLabel, sortLabels, teamContact, whale,
  type Mark, type Marks, type Row, type Sort,
} from "./model.js";
import "./roster.css";

export type Column = "gross" | "spend30" | "last" | "seen";
type Props = {
  user: number;
  pageLabel: string;
  searching: boolean;
  rows: Row[];
  picked: number;
  asOf: string;
  mask: boolean;
  frozen: boolean;
  marks: Marks;
  sort: Sort;
  reverse: boolean;
  sortBy: (column: Column) => void;
  open: (row: Row) => void;
  mark: (row: Row, value: Mark) => void;
};

export function ActivityBars({ row }: { row: Row }) {
  const max = Math.max(1, ...row.daily);
  return <span className="fp-bars" role="img" aria-label={"Входящие за 14 дней по дням " + row.daily.join(", ")}>
    {row.daily.map((v, i) => <i key={i} style={{ height: Math.max(8, v * 100 / max) + "%" }} data-empty={v === 0 || undefined} />)}
  </span>;
}

type Preview = FanPulsePreview | "loading" | "error" | undefined;

function LastMessage({ message, row }: { message: Preview; row: Row }) {
  if (!row.hasChat) return <small>Нет чата</small>;
  if (message === "error") return <small>Не удалось загрузить</small>;
  if (message === "loading") return <span className="fp-line-loading" aria-label="Загружаем сообщение" />;
  if (!message || message.conversation !== row.conversation) return <small>Нет сообщений</small>;
  const { kind, sender, at, media, text } = message;
  const incoming = kind === "fan" || kind === "tip";
  const author = kind === "deleted" ? "Сообщение удалено" : kind === "pending" ? "Сообщение загружается"
    : kind === "tip" ? "Фан · чаевые" : kind === "fan" ? "Фан"
    : kind === "mass" ? "Рассылка" + (sender ? " · " + sender : "")
    : kind === "fundraiser" ? "Сбор · " + (sender ?? "Страница") : sender ?? "Страница";
  const files = media === 1 ? "Вложение" : "Вложений · " + media;
  return <>
    <span className="fp-line-by">
      <b title={author} data-side={incoming ? "fan" : kind === "us" ? "team" : undefined}>{author}</b>
      <time dateTime={at} title="По Москве">{when(at)}</time>
      {media > 0 && <Paperclip size={13} aria-label={files} />}
    </span>
    {kind !== "pending" && kind !== "deleted" && <span className="fp-line-text" dir="auto" title={text || undefined}>
      {text || (media ? files : kind === "tip" ? "Без комментария" : "Без текста")}
    </span>}
  </>;
}

const Person = memo(function Person({ row: r, current, asOf, mask, frozen, selected, open, mark, message }: Pick<Props, "asOf" | "mask" | "frozen" | "open" | "mark"> & {
  row: Row; current: boolean; selected: Mark | undefined; message: Preview;
}) {
  const name = shortName(r, mask);
  const canRead = !mask && r.hasChat;
  const team = teamContact(r, mask);
  const sent = team.at ? elapsed(asOf, team.at) : "Нет личных";
  const teamTitle = !team.at ? sent : [team.name, team.page, when(team.at) + " МСК"].filter(Boolean).join(" · ");
  const status = frozen && r.review?.checkpoint ? ({
    fan: "Фан первым", team: "Команда первой", quiet: "Без личных реплик", ambiguous: "Нет точных данных",
  })[r.review.checkpoint.first] : r.recentReturn ? "Вернулся" : signalLabel[r.signal];
  const cue = !mask && r.cue && cues[r.cue];
  const changed = typeof message === "object" && (message.conversation !== r.conversation ||
    message.kind !== "mass" && message.at > asOf);
  const contact = !frozen && !changed ? r.contact : undefined;
  const label = changed ? "Сверить чат" : action(r);
  const timing = contact && (contact.stage === "waiting" ? "До " + when(r.nextCheck)
    : contact.stage === "backlog" ? "90+ д без реплик и оплат"
    : r.reason === "history" ? "История неполная"
    : contact.attempts ? "Повторно · " + elapsed(asOf, contact.since)
    : "Тишина " + elapsed(asOf, contact.since));
  const context = changed ? "Есть изменения" : frozen ? status
    : r.access?.signal ? accessSignal[r.access.signal] + " · " + elapsed(asOf, r.access.signalAt)
    : r.access ? r.access.attemptedAt ? "Запрос · " + elapsed(asOf, r.access.attemptedAt) : "Нет запроса"
    : timing ? timing : r.reminder ? when(r.reminder.due)
    : r.teamDate?.schedule ? "Команда · " + day(r.teamDate.schedule.day)
    : onPause(r) ? resumeOn(r) ?? when(r.nextCheck)
    : cue ? cue.title : r.verifiedTopic ? "Тема проверена"
    : r.reason === "waiting" ? "Вопрос фана" : r.reason === "missedReply" ? "Фан · " + elapsed(asOf, r.lastIn)
    : r.reason === "afterSupport" ? "Уже поблагодарили"
    : r.reason === "followUp" || r.reason === "question" ? "Вопрос без ответа"
    : r.queue?.mine ? "Моё задание" : r.queue ? "С заданием"
    : r.fundraiser?.afterDialogue ? "Сбор · " + elapsed(asOf, r.fundraiser.at)
    : r.nextCheck ? "Писал " + r.metrics.active28 + " д из 28" : status;
  const seen = selected === "seen" ? "Снять отметку" : "Просмотрел";
  const later = selected === "later" ? "Вернуть" : "Отложить";
  return <tr data-current={current || undefined} data-lane={r.lane} data-contact={contact?.stage} onClick={() => open(r)}>
    <td>
      <button className="fp-person fp-name" aria-current={current} aria-haspopup="dialog"
        title={canRead ? "Открыть чат" : "Открыть информацию о фане"}>
        <span className="fp-face" data-swatch={r.member % 6} aria-hidden>{mask ? "·" : r.name.trim().slice(0, 1).toLocaleUpperCase() || "?"}</span>
        <span>
          <b>{name}</b>
          <small className="fp-sub">{r.subscribed ? "Подписан" : "Без подписки"}</small>
          <small className="fp-compact">{usd(r.grossMills)}{whale(r) && " ◆"}</small>
          <small className="fp-mini-fan" title={when(r.lastIn)}>Фан · {elapsed(asOf, r.lastIn)}</small>
          <small className="fp-mini-team" title={teamTitle}>{team.at ? team.name + " · " + sent : sent}</small>
        </span>
      </button>
    </td>
    {!mask && <td className="fp-latest-line"><LastMessage message={message} row={r} /></td>}
    <td className="fp-gross">
      <b>{usd(r.grossMills)}</b>
      <small>{r.rank && "№" + r.rank}{whale(r) && <i title="Кит от $600">◆ Кит</i>}</small>
    </td>
    <td className="fp-spend30"><b>{usd(r.metrics.spend30Mills)}</b></td>
    <td className="fp-last" title={when(r.lastIn)}>
      <b data-risk={risk(r) || undefined}>{elapsed(asOf, r.lastIn)}</b>
      <small>{r.median ? "Обычно " + r.median + " д" : "Мало истории"}</small>
    </td>
    <td className="fp-activity" title={"Входящих за 14 дней · " + r.daily.reduce((sum, n) => sum + n, 0)}>
      <ActivityBars row={r} />
    </td>
    <td className="fp-team" title={teamTitle}>
      <b>{team.at ? team.name : "—"}</b>
      <small>{sent}{team.page && " · " + team.page}</small>
    </td>
    <td className="fp-seen" title={when(r.seenAt)}>{elapsed(asOf, r.seenAt)}</td>
    <td className="fp-action" data-access={r.access?.signal ?? undefined}>
      <b className="fp-lane" title={changed ? label : lanes[r.lane] + " · " + label}>{label}</b>
      <small className="fp-why-line" title={timing ? (contact?.stage === "waiting" ? context + " МСК" : context) : cue && !changed && !frozen ? cue.next : context}>{context}</small>
    </td>
    <td className="fp-quick">
      <div onClick={(event) => event.stopPropagation()}>
        <button title={seen + " · только в этой вкладке"} aria-label={seen + " · " + name}
          aria-pressed={selected === "seen"} onClick={() => mark(r, "seen")}><Check size={17} /></button>
        <button title={later + " · только в этой вкладке"} aria-label={later + " · " + name}
          aria-pressed={selected === "later"} onClick={() => mark(r, "later")}><Clock3 size={16} /></button>
      </div>
      {selected === "seen" ? <Check size={16} aria-label="Просмотрено" />
        : selected === "later" ? <Clock3 size={16} aria-label="Отложено" /> : <ChevronRight size={16} />}
    </td>
  </tr>;
});

type GroupProps = Omit<Props, "sort" | "reverse" | "sortBy">;

/** A narrower filter or a review mark can reuse the same request while its list is current. */
function useMembers(rows: Row[], asOf: string, mask: boolean) {
  const wanted = mask ? [] : rows.filter((r) => r.hasChat).map((r) => r.member);
  const [batch, setBatch] = useState({ asOf, ids: wanted });
  if (batch.asOf !== asOf || (!wanted.length && batch.ids.length) || wanted.some((id) => !batch.ids.includes(id))) {
    setBatch({ asOf, ids: wanted });
  }
  return mask ? "" : batch.ids.join(",");
}

/** One history read per visible group. A deep link near the end must not fetch previews for the entire queue. */
const Group = memo(function Group({ rows, picked, user, pageLabel, searching, marks, ...props }: GroupProps) {
  const body = useRef<HTMLTableSectionElement>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (props.mask) return;
    const observer = new IntersectionObserver(([entry]) => setVisible(!!entry?.isIntersecting));
    observer.observe(body.current!);
    return () => observer.disconnect();
  }, [props.mask]);
  const members = useMembers(rows, props.asOf, props.mask);
  const previews = useQuery({
    queryKey: ["fanPulsePreviews", user, pageLabel, props.asOf, members] as const,
    queryFn: ({ signal }) => kernel.fanPulsePreviews({ params: { pageLabel }, query: { members } }, { signal }),
    enabled: visible && !!members && !searching, gcTime: 0, staleTime: 30_000, retry: false, refetchOnWindowFocus: "always",
    meta: { suppressGlobalError: true },
    // Filtering or marking a row can change the batch while the other conversations stay on screen.
    placeholderData: (previous, query) => members && query?.queryKey[1] === user && query.queryKey[2] === pageLabel
      && query.queryKey[3] === props.asOf ? previous : undefined,
  });
  const failed = previews.isPaused || previews.isError;
  const messages = useMemo(() => new Map(previews.data?.messages.map((line) => [line.member, line])), [previews.data]);
  return <tbody ref={body}>{rows.map((row, i) => <Person {...props} key={row.member} row={row} current={i === picked} selected={marks.get(markKey(row))}
    message={failed ? "error" : messages.get(row.member) ?? (previews.isFetching || previews.isPending ? "loading" : undefined)} />)}</tbody>;
});

export function Roster({ rows, picked, sort, reverse, sortBy, open, mark, ...props }: Props) {
  // Moving through the reader changes two rows. Their actions still need the latest queue and filters.
  const current = useRef({ open, mark });
  useLayoutEffect(() => { current.current = { open, mark }; }, [open, mark]);
  const actions = useMemo<Pick<Props, "open" | "mark">>(() => ({
    open: (row) => current.current.open(row),
    mark: (row, value) => current.current.mark(row, value),
  }), []);
  const groups = useMemo(() => Array.from({ length: Math.ceil(rows.length / FAN_PULSE_PREVIEW_BATCH) }, (_, i) => {
    const start = i * FAN_PULSE_PREVIEW_BATCH;
    return { start, batch: rows.slice(start, start + FAN_PULSE_PREVIEW_BATCH) };
  }), [rows]);
  function heading(column: Column, label: string) {
    const active = sort === column || (column === "last" && sort === "gap");
    const ascending = reverse || sort === "gap";
    const Icon = active ? ascending ? ArrowUp : ArrowDown : ArrowUpDown;
    return <th scope="col" className={"fp-" + column} aria-sort={active ? ascending ? "ascending" : "descending" : undefined}>
      <button onClick={() => sortBy(column)} title={sortLabels[column === "last" && sort === "last" ? "gap" : column]}>{label}<Icon size={13} aria-hidden /></button>
    </th>;
  }
  return <table className="fp-table" data-previews={!props.mask || undefined} aria-label="Спендеры" onKeyDown={(event) => {
    if (event.altKey || event.metaKey || event.ctrlKey || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
    const current = (event.target as HTMLElement).closest<HTMLTableRowElement>("tbody tr");
    if (!current) return;
    const next = event.currentTarget.rows[current.rowIndex + (event.key === "ArrowUp" ? -1 : 1)];
    if (!next || next.rowIndex === 0) return;
    event.preventDefault();
    next.querySelector<HTMLButtonElement>(".fp-person")?.focus({ preventScroll: true });
    next.scrollIntoView({ block: "nearest" });
  }}>
    <thead><tr>
      <th scope="col">Фан</th>
      {!props.mask && <th scope="col" className="fp-latest-line">Последнее сообщение</th>}
      {heading("gross", "Всего")}
      {heading("spend30", "За 30 дней")}
      {heading("last", "Писал фан")}
      <th scope="col" className="fp-activity" title="Входящие за 14 дней">14 дней</th>
      <th scope="col" className="fp-team" title="Последнее личное сообщение команды. Время по Москве">Команда</th>
      {heading("seen", "Был в сети")}
      <th scope="col" className="fp-action">{props.frozen ? "После среза" : "Статус"}</th>
      <th scope="col" className="fp-quick"><span>Отметки</span></th>
    </tr></thead>
    {groups.map(({ start, batch }) => (
      <Group {...props} {...actions} key={[props.user, props.pageLabel, props.mask, start].join(":")}
        rows={batch} picked={picked >= start && picked < start + batch.length ? picked - start : -1} />
    ))}
  </table>;
}
