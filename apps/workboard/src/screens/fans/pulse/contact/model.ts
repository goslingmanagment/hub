import {
  moscowDayOfMs, type ContactEntry, type ContactLine, type ContactReading, type ContactSource, type ContactTag,
} from "@agency_hub_core/shared";
import { readBookmarks } from "../bookmarks.js";
import {
  collections, compare, marked, markKey, millis, visible, type Mark, type PulseBoard, type Row,
} from "../model.js";
import type { Order, PageSlice } from "./data.js";

export const sections = {
  today: "На смену", incoming: "Входящие", promises: "Обещания", care: "Связь", written: "Уже писали",
  check: "Проверить", pauses: "Паузы", old: "Давние", all: "Все",
};
export type Section = keyof typeof sections;
export const groups = Object.keys(sections) as Section[];
export const comparisons = {
  shift: ["На смену", "care"],
  full: ["На смену", "today"],
  answer: ["Ответить", "incoming"],
  reconnect: ["Пора написать", "care"],
  risk: ["По сроку", "care"],
  check: ["Проверить", "check"],
  pause: ["Пауза", "pauses"],
  all: ["Все видимые", "all"],
} as const satisfies Record<string, [string, Section]>;
export type Pair = keyof typeof comparisons;
export const pairs = Object.keys(comparisons) as Pair[];
export const subject: Record<ContactSource["kind"], string> = {
  support: "Поддержка", nature: "Природа и растения", language: "Языки", style: "Стиль", friends: "Близкие",
  pet: "Питомцы", travel: "Поездки и места", work: "Работа и учёба", plans: "Планы", food: "Еда", project: "Проект", hobby: "Увлечения",
  budget: "Личный нюанс", complaint: "Возможная жалоба", consent: "Личные границы", permission: "Права на материалы",
  try: "Постараемся", commitment: "Слова команды", request: "Просьба", date: "Срок в чате", distance: "Просил дистанцию", stop: "Возможный отказ",
};
export const rules = { stop: "Не писать", initiative: "Не писать первыми", pause: "Пауза команды" };
export const taskRules = { on_return: "После нового входящего", on_request: "По просьбе о ссылке", blocked: "Действие ограничено" };
export const origins = { fan: "Фан", us: "Команда", mass: "Рассылка", auto: "Автосообщение", fundraiser: "Сбор", task: "Из задания" };
export const DAY = 86_400_000;
const empty: ContactReading = { work: {}, lines: [], latest: null, nuances: [], questions: 0, attempts: 0, starts: [] };
const at = (day?: string | null) => day ? Date.parse(day + "T00:00:00+03:00") : 0;
const time = (line?: ContactLine) => millis(line?.at ?? null);

export interface Detail {
  line: ContactLine;
  context?: string;
  entry?: ContactEntry;
  kind?: ContactSource["kind"];
  day?: string;
  through?: string;
}
function detail(edit: ContactEntry | undefined, signal: ContactSource | undefined, line: (ref?: string) => ContactLine | undefined): Detail | undefined {
  if (edit?.line && edit.memo) return { entry: edit, line: edit.line, ...(edit.day && { day: edit.day }) };
  const from = line(signal?.ref);
  if (!signal || !from || edit?.line?.ref === from.ref) return;
  return { ...signal, line: from };
}
const edited: ContactTag[] = ["topic", "nuance", "event", "promise"];

/** All sections are independent. In particular a personal reminder or restriction never subtracts a reply or a team obligation. */
export function contactRow(board: PulseBoard, row: Row, reading: ContactReading | undefined, orders: Order[], mark?: Mark) {
  const now = Date.parse(board.asOf);
  const today = moscowDayOfMs(now);
  const id = board.page.pageLabel + "." + row.member;
  const r = reading ?? empty;
  const w = r.work;
  const line = (ref?: string) => ref ? r.lines.find((l) => l.ref === ref) : undefined;
  const fan = line(r.fan?.last);
  const us = line(r.us?.last);
  const other = line(r.other);
  const topic = detail(w.topic, r.topic, line);
  const event = detail(w.event, r.event, line);
  const promise = detail(w.promise, r.promise, line);
  const nuance = detail(w.nuance, r.nuances[0], line);
  const request = detail(undefined, r.request, line);
  const team = row.teamDate?.schedule;
  const peer = row.otherContact;
  const peerAt = millis(peer?.at ?? null);
  const since = Math.max(time(us), time(fan), peerAt);
  const fanAt = time(fan);
  const old = !!since && now - since >= 90 * DAY;
  const scheduled = !!team && team.day <= today;
  const due = !!w.remind?.day && w.remind.day <= today;
  const tomorrow = !!w.remind?.day && !due;
  const fresh = !!since && now - since < DAY;
  const limit = w.boundary?.condition && (!w.boundary.day || w.boundary.day > today) ? w.boundary.condition : null;
  const disputed = !!r.distance || !!row.stopAt || row.reason === "boundary" || row.reason === "space" || row.review?.scope === "space" && row.review.guarded;
  const busy = row.reason === "hold" || !!w.holder?.active && !w.holder.mine;
  const held = !!limit || !!w.restricted || !!disputed || row.reason === "paused";
  const expired = edited.some((tag) => w[tag]?.missing) || w.boundary?.missing;
  const gap = !!(r.gap || r.pending || row.historyPaused || row.reason === "history");
  const channel = !reading || !!row.access || !row.hasChat;
  const unsigned = !!us && !us.author;
  const unknown = !!(r.uncertain || row.dispatch === "pending" || row.dispatch === "record");
  const waiting = r.latest === "fan";
  const still = r.latest === "us" && (!!r.questions || r.attempts > 0) || !!peer || !!r.beside;
  const question = waiting && !!r.fan?.questions;
  const attached = waiting && !!r.fan?.media;
  const following = !!r.asked?.reply && waiting && time(line(r.asked.reply)) >= time(us);
  const incoming = waiting && !old;
  const present = incoming && (question || attached || following && now - fanAt < 7 * DAY || now - fanAt < DAY);
  const deadline = Math.min(...orders.map((order) => at(order.due) || Infinity), at(promise?.day) || Infinity,
    at(request?.day) || at(row.reminder?.kind === "request" ? moscowDayOfMs(Date.parse(row.reminder.due)) : null) || Infinity, team && team.purpose !== "topic" ? at(team.day) : Infinity);
  const dates = (r.dates ?? []).filter((d) => d.ref !== w.promise?.line?.ref);
  const spoken = promise?.entry ? promise : dates.find((d) => d.day && line(d.ref)?.side === "us");
  const start = spoken?.day;
  const conflict = !!start && orders.length > 0 && orders.every((o) => !!o.due && (o.due < start || o.due > (spoken.through ?? start)));
  const obligation = !!(r.order || orders.length || promise || request || row.reminder?.kind === "request" || team && team.purpose !== "topic");
  const check = !!(gap || channel || expired || conflict || unknown || disputed && !limit || !since
    || r.nuances.some((n) => n.kind !== "budget") || row.reason === "contribution" || unsigned);
  const pause = held || tomorrow || !!team && !scheduled || busy || !!r.dismissed;
  // Personal rhythm is about active days, independent of the last payment. On sparse histories the week is
  // a grouping aid only, never a suggested deadline. A manual date can surface a much older conversation.
  const typical = reading && row.metrics.regular && row.median && !gap ? row.median : null;
  const later = now - since >= (typical ? Math.max(2, typical + 1) : 7) * DAY;
  const eventToday = !!event?.day && event.day <= today && (event.through ?? event.day) >= today;
  const dated = eventToday || due || scheduled;
  const quiet = !!fan && !fresh && (later || !!topic || eventToday);
  const care = !!since && !held && !r.dismissed && !busy && !channel && !gap && !unknown && !tomorrow && (!team || scheduled || due)
    && (!obligation || due || scheduled && team?.purpose === "topic")
    && !still && !present && (!old || dated) && (dated || quiet);
  const written = still || r.latest === "us" && (fresh || !care);
  const shift = present || obligation || care || due || scheduled || !!w.holder?.mine && w.holder.active ||
    !old && check && !!since && (unknown || !!expired || !!disputed || !!gap && incoming);
  const flags: Record<Section, boolean> = {
    today: shift, incoming, promises: obligation, care, written, check, pauses: pause, old, all: true,
  };
  const main: Section = present ? "incoming" : obligation ? "promises" : held || busy || r.dismissed ? "pauses" : care ? "care" :
    old ? "old" : written && !gap && !unknown ? "written" : pause ? "pauses" : check ? "check" : incoming ? "incoming" : "all";
  const reason = question ? "Вопрос фана" : attached ? "Вложение" : present ? following ? "После нашего вопроса" : "Фан писал последним"
    : conflict ? "Разные сроки" : obligation ? orders[0]?.code ?? (request ? "Просьба" : "Обещание")
      : limit ? rules[limit] : w.restricted ? "Ограничение" : held ? "Сверить границу" : r.dismissed ? "Не предлагать · ChatGoose"
        : busy ? "В работе" : due ? "Личное напоминание" : scheduled ? "Дата команды"
        : old ? "90+ дней" : channel ? "Доступ к чату" : gap ? "Пробел в истории" : unknown ? "Сверить отправку"
          : peer || r.beside ? "На другой странице" : written && !care ? r.questions ? "Уже спросили" : "Команда писала"
            : tomorrow ? "Напомнить позже" : eventToday ? "Событие сегодня" : care ? topic ? "Личная тема" : "Давно не общались"
              : check ? "Сверить данные" : incoming ? "Последнее слово фана" : "Недавний диалог";
  const basis = [row.version, r.signature, row.teamDate?.revision, w.remind?.revision, Number(!!r.beside), Number(!!w.restricted), ...edited.map((tag) => w[tag]?.revision),
    w.boundary?.revision, w.holder?.revision, Number(!!w.holder?.active), Number(!!limit), Number(due), Number(!!expired),
    ...orders.map((o) => o.code + "." + o.version)].join("|");
  return {
    id, board, row, r, w, mark, orders, dates, line, fan, us, other, topic, event, promise, request, nuance, team, peer, flags, main, busy, eventToday,
    limit, disputed, gap, channel, unsigned, unknown, still, question, attached, following, present, held, expired, spoken,
    deadline, conflict, due, since, fanAt, typical, reason, basis, seen: w.seen?.basis === basis, readable: !!reading,
  };
}

export type Person = ReturnType<typeof contactRow>;
const byId = (a: Person, b: Person) => a.id.localeCompare(b.id);
const lane = (p: Person) => p.present && p.question ? 0 : p.flags.promises ? 1 : p.present ? 2 : p.flags.care ? 3 : 4;
const careRank = (p: Person) => p.due ? 0 : p.eventToday || p.team ? 1 : p.topic ? 2 : 3;
export function bySection(section: Section) {
  return (a: Person, b: Person): number => {
    if (section === "today") {
      const first = lane(a) - lane(b);
      if (first) return first;
    }
    const compareAs = section === "today" ? a.present && lane(a) !== 1 ? "incoming" : a.flags.promises ? "promises" : a.flags.care ? "care" : "check" : section;
    if (compareAs === "incoming") return Number(b.question) - Number(a.question) || Number(b.present) - Number(a.present)
      || (b.r.fan?.questions ?? 0) - (a.r.fan?.questions ?? 0) || millis(a.r.fan?.since ?? null) - millis(b.r.fan?.since ?? null) || byId(a, b);
    if (compareAs === "promises") return a.deadline - b.deadline || Number(b.conflict) - Number(a.conflict) || byId(a, b);
    if (compareAs === "care") return careRank(a) - careRank(b) || a.since - b.since || byId(a, b);
    if (compareAs === "pauses") return Number(!!b.limit) - Number(!!a.limit) || Number(b.disputed) - Number(a.disputed) || b.since - a.since || byId(a, b);
    if (compareAs === "check") return Number(b.unknown) - Number(a.unknown) || Number(b.conflict) - Number(a.conflict) || b.since - a.since || byId(a, b);
    return b.since - a.since || byId(a, b);
  };
}
export type Places = { before?: number; after?: number };
export interface Roster {
  people: Person[];
  ranks: Map<string, Places>;
}

/** Ranks are the actual positions in the two unfiltered lists on this page. Never re-rank when searching. */
export function roster(slices: PageSlice[], user: number, pair: Pair): Roster {
  const ranks = new Map<string, Places>();
  const people = slices.flatMap(({ board, readings, orders }) => {
    const marks = readBookmarks(user, board.page.pageLabel, board.rows);
    const old = marked(collections(board.rows, board.asOf), marks)[pair === "full" ? "shift" : pair].rows;
    const before = new Map((pair === "shift" || pair === "full" ? old : [...old].sort(compare(pair === "pause" ? "due" : "priority"))).map((row, i) => [row.member, i + 1]));
    const all = board.rows.filter((row) => visible(row) || orders.has(row.ref)).map((row) =>
      contactRow(board, row, readings.get(row.member), orders.get(row.ref) ?? [], marks.get(markKey(row))));
    const section = comparisons[pair][1];
    const after = new Map(all.filter((p) => p.flags[section]).sort(bySection(section)).map((p, i) => [p.id, i + 1]));
    for (const p of all) {
      const was = before.get(p.row.member), is = after.get(p.id);
      if (was || is) ranks.set(p.id, { ...(was && { before: was }), ...(is && { after: is }) });
    }
    return all;
  });
  return { people, ranks };
}
