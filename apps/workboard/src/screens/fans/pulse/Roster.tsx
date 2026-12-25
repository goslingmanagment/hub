import { Fragment, memo, useLayoutEffect, useMemo, useRef } from "react";
import { ArrowDown, ArrowUp, ArrowUpDown, Check, ChevronRight, Clock3, Paperclip } from "lucide-react";
import { FAN_PULSE_PREVIEW_BATCH, type FanPulsePreview } from "@agency_hub_core/contracts";
import { pulsePriorityGroup, pulseTaskState } from "@agency_hub_core/shared";
import { Avatar } from "@agency_hub_core/ui";
import { day, usd, when } from "../sources/model.js";
import { useMinute } from "../useMinute.js";
import {
  accessSignal, action, cues, elapsed, fanIdentity, lanes, markKey, onPause, resumeOn, risk, signalLabel, sortLabels, startsWithPayment, teamContact, whale,
  type Mark, type Marks, type Row, type Sort,
} from "./model.js";
import { useLastLines } from "./pageData.js";
import "./roster.css";

export type Column = "gross" | "spend30" | "last" | "seen" | "team";
type Props = {
  pageLabel: string;
  rows: Row[];
  shownTo: number;
  shift: boolean;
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

const Person = memo(function Person({ row: r, current, asOf, mask, frozen, selected, open, mark, message, changed }: Pick<Props, "asOf" | "mask" | "frozen" | "open" | "mark"> & {
  row: Row; current: boolean; selected: Mark | undefined; message: Preview;
  /** The message is not the one the row was counted with. */
  changed: boolean;
}) {
  const fan = fanIdentity(r, mask);
  const subscription = <small className="fp-sub">{r.subscribed ? "Подписан" : "Без подписки"}</small>;
  const canRead = !mask && r.hasChat;
  const team = teamContact(r, mask);
  const sent = team.at ? elapsed(asOf, team.at) : r.reason === "history" || r.partial || r.historyPaused ? "Нет данных" : "Нет личных";
  const teamTitle = !team.at ? sent : [team.name, team.page, when(team.at) + " МСК"].filter(Boolean).join(" · ");
  const status = frozen && r.review?.checkpoint ? ({
    fan: "Фан первым", team: "Команда первой", quiet: "Без личных реплик", ambiguous: "Нет точных данных",
  })[r.review.checkpoint.first] : r.recentReturn ? "Вернулся" : signalLabel[r.signal];
  const cue = !mask && r.cue && cues[r.cue];
  const contact = !frozen && !changed ? r.contact : undefined;
  const label = changed ? "Сверить чат" : action(r);
  const task = r.reason === "queued" && r.queue?.timing;
  const taskState = task && pulseTaskState(task, Date.parse(asOf));
  const timing = contact && (contact.stage === "waiting" ? "До " + when(r.nextCheck)
    : contact.stage === "backlog" ? when(r.nextCheck)
    : r.reason === "history" ? "История неполная"
    : contact.attempts ? "Повторно · " + elapsed(asOf, contact.since)
    : (startsWithPayment(r) ? "С оплаты " : "Тишина ") + elapsed(asOf, contact.since));
  const context = changed ? "Есть изменения" : frozen ? status
    : r.access?.signal ? accessSignal[r.access.signal] + " · " + elapsed(asOf, r.access.signalAt)
    : r.access ? r.access.attemptedAt ? "Запрос · " + elapsed(asOf, r.access.attemptedAt) : "Нет запроса"
    : taskState === "conflict" ? "Перенос за срок" : taskState === "ended" ? "Срок истёк"
    : taskState === "paused" ? "Очередь на паузе"
    : task && taskState === "deferred" ? "С " + when(task.notBefore)
    : task && !r.shift ? "В задании · " + elapsed(asOf, task.addedAt)
    : r.stopAt ? "Сверить · " + when(r.stopAt)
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
        <Avatar className="fp-face" name={fan.name} letters={fan.initial} avatarKey={r.avatar} masked={mask} data-swatch={r.member % 6} aria-hidden />
        <span>
          <span className="fp-fan-label" title={fan.label}>
            <b dir="auto">{fan.name}</b>
            {fan.handle && <small>(<bdi>{fan.handle}</bdi>)</small>}
          </span>
          {subscription}
        </span>
      </button>
      <span className="fp-mini">
        <small className="fp-compact">{usd(r.grossMills)}{whale(r) && " ◆"}</small>
        <small className="fp-mini-fan" title={when(r.lastIn)}>Фан · {elapsed(asOf, r.lastIn)}</small>
        <small className="fp-mini-team" title={teamTitle}>{team.at ? team.name + " · " + sent : sent}</small>
      </span>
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
    <td className="fp-seen">
      <b title={when(r.seenAt)}>{elapsed(asOf, r.seenAt)}</b>
      {!mask && subscription}
    </td>
    <td className="fp-action" data-access={r.access?.signal ?? undefined}>
      <b className="fp-lane" title={changed ? label : lanes[r.lane] + " · " + label}>{label}</b>
      <small className="fp-why-line" title={contact?.stage === "backlog" ? "Срок проверки · " + when(r.nextCheck) + " МСК"
        : timing ? (contact?.stage === "waiting" ? context + " МСК" : context) : cue && !changed && !frozen ? cue.next : context}>{context}</small>
    </td>
    <td className="fp-quick">
      <div onClick={(event) => event.stopPropagation()}>
        <button title={seen + " · только в этой вкладке"} aria-label={seen + " · " + fan.label}
          aria-pressed={selected === "seen"} onClick={() => mark(r, "seen")}><Check size={17} /></button>
        <button title={later + " · только в этой вкладке"} aria-label={later + " · " + fan.label}
          aria-pressed={selected === "later"} onClick={() => mark(r, "later")}><Clock3 size={16} /></button>
      </div>
      {selected === "seen" ? <Check size={16} aria-label="Просмотрено" />
        : selected === "later" ? <Clock3 size={16} aria-label="Отложено" /> : <ChevronRight size={16} />}
    </td>
  </tr>;
});

type Section = ReturnType<typeof pulsePriorityGroup>;
const sectionTitles: Record<Section, string> = {
  quietWhales: "Киты без переписки 5+ дней", focus: "Реактивация",
  hour: "Входящие за последний час", day: "Входящие 1–24 ч назад",
  earlier: "Ждут ответа сутки и дольше", review: "Важные проверки",
  due: "Срок наступил за последние 24 ч", routine: "Остальные проверки",
  backlog: "Давние 90+ д · срок наступил",
};
type SectionHeader = { section: Section; count: number; answers: number };

/** Counts are for the entire filtered queue, even when only its first part is on screen. */
function sectionStarts(rows: Row[], now: number) {
  const starts = new Map<number, SectionHeader>();
  let current: SectionHeader | undefined;
  for (const row of rows) {
    const section = pulsePriorityGroup(row, now);
    if (current?.section !== section) {
      current = { section, count: 0, answers: 0 };
      starts.set(row.member, current);
    }
    current.count++;
    if (row.lane === "answer") current.answers++;
  }
  return starts;
}

type GroupProps = Omit<Props, "sort" | "reverse" | "sortBy" | "shownTo" | "shift"> & { starts: ReturnType<typeof sectionStarts> | null };

/** The last lines are made a group at a time: a message changes one group, not the whole list. */
const Group = memo(function Group({ rows, picked, pageLabel, marks, asOf, starts, ...props }: GroupProps) {
  const members = useMemo(() => (props.mask ? [] : rows.filter((r) => r.hasChat).map((r) => r.member)), [rows, props.mask]);
  const { lines, failed, loading } = useLastLines(pageLabel, members);
  const minute = useMinute(asOf);
  return <tbody>{rows.map((row, i) => {
    const line = lines[row.member];
    const header = starts?.get(row.member);
    return <Fragment key={row.member}>
      {header && <tr className="fp-section" data-section={header.section}>
        <td>
          <div role="heading" aria-level={3}>
            <strong>{sectionTitles[header.section]}</strong>
            <span>{header.count}</span>
            {header.section === "quietWhales" && header.count > 1 && <small>Сначала те, кто дольше не писал</small>}
            {header.answers > 0 && header.answers < header.count && <>
              <small>Ответить · {header.answers}</small>
              <small>Проверить · {header.count - header.answers}</small>
            </>}
          </div>
        </td>
      </tr>}
      <Person {...props} row={row} current={i === picked} selected={marks.get(markKey(row))} asOf={minute}
        message={failed ? "error" : line ?? (loading ? "loading" : undefined)}
        changed={!failed && !!line && line.conversation !== row.conversation} />
    </Fragment>;
  })}</tbody>;
});

export function Roster({ rows, shownTo, shift, picked, sort, reverse, sortBy, open, mark, ...props }: Props) {
  // Moving through the reader changes two rows. Their actions still need the latest queue and filters.
  const current = useRef({ open, mark });
  useLayoutEffect(() => { current.current = { open, mark }; }, [open, mark]);
  const actions = useMemo<Pick<Props, "open" | "mark">>(() => ({
    open: (row) => current.current.open(row),
    mark: (row, value) => current.current.mark(row, value),
  }), []);
  const starts = useMemo(() => shift && sort === "priority" ? sectionStarts(rows, Date.parse(props.asOf)) : null,
    [shift, sort, rows, props.asOf]);
  const groups = useMemo(() => Array.from({ length: Math.ceil(Math.min(rows.length, shownTo) / FAN_PULSE_PREVIEW_BATCH) }, (_, i) => {
    const start = i * FAN_PULSE_PREVIEW_BATCH;
    return { start, batch: rows.slice(start, Math.min(shownTo, start + FAN_PULSE_PREVIEW_BATCH)) };
  }), [rows, shownTo]);
  function heading(column: Column, label: string) {
    const active = sort === column || (column === "last" && sort === "gap");
    const ascending = sort === "team" ? !reverse : reverse || sort === "gap";
    const Icon = active ? ascending ? ArrowUp : ArrowDown : ArrowUpDown;
    return <th scope="col" className={"fp-" + column} aria-sort={active ? ascending ? "ascending" : "descending" : undefined}>
      <button onClick={() => sortBy(column)} title={sortLabels[column === "last" && sort === "last" ? "gap" : column]}>{label}<Icon size={13} aria-hidden /></button>
    </th>;
  }
  return <table className="fp-table" data-previews={!props.mask || undefined} aria-label="Спендеры" onKeyDown={(event) => {
    if (event.altKey || event.metaKey || event.ctrlKey || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
    const current = (event.target as HTMLElement).closest<HTMLTableRowElement>("tbody tr");
    if (!current) return;
    const step = event.key === "ArrowUp" ? -1 : 1;
    let next = event.currentTarget.rows[current.rowIndex + step];
    if (next?.classList.contains("fp-section")) next = event.currentTarget.rows[next.rowIndex + step];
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
      {heading("team", "Команда")}
      {heading("seen", "Был в сети")}
      <th scope="col" className="fp-action">{props.frozen ? "После среза" : "Статус"}</th>
      <th scope="col" className="fp-quick"><span>Отметки</span></th>
    </tr></thead>
    {groups.map(({ start, batch }) => (
      <Group {...props} {...actions} starts={starts} key={[props.pageLabel, props.mask, start].join(":")}
        rows={batch} picked={picked >= start && picked < start + batch.length ? picked - start : -1} />
    ))}
  </table>;
}
