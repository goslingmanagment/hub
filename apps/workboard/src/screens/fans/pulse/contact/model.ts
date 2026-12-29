import {
  moscowDayOfMs, type ContactBranch, type ContactEntry, type ContactLine, type ContactReading, type ContactSource, type ContactTag,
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
  books: "Книги и кино", games: "Игры", music: "Музыка", sport: "Спорт",
  budget: "О бюджете", complaint: "Возможная претензия", consent: "Личные границы", permission: "Разрешение на использование",
  tone: "Тон команды", missing: "Не нашёл или не получил", trust: "Вопрос о доверии", attention: "Как его услышали",
  thinking: "Просил время подумать", terms: "Обсуждали условия", conditions: "Сверить условия", start: "Собирались начать",
  afterBudget: "Предложение после слов о бюджете",
  clarify: "Просил уточнить", delicate: "Деликатная тема", contentLimit: "Ограничение на контент",
  welcome: "О том, кто пишет первым", thanks: "Ценит общение", break: "Говорил о перерыве", initiative: "Собирался написать сам",
  callback: "Обещали вернуться", birthday: "День рождения",
  try: "Постараемся", commitment: "Слова команды", request: "Просьба", date: "Срок в чате", distance: "Просил дистанцию", stop: "Возможный отказ",
};
export const rules = { stop: "Не писать", initiative: "Не писать первыми", pause: "Пауза команды" };
export const taskRules = { on_return: "После нового входящего", on_request: "По просьбе о ссылке", blocked: "Действие ограничено" };
export const origins = { fan: "Фан", us: "Команда", mass: "Рассылка", auto: "Автосообщение", fundraiser: "Сбор", task: "Из задания" };
export const DAY = 86_400_000;
const empty: ContactReading = { work: {}, lines: [], latest: null, nuances: [], questions: 0, attempts: 0, starts: [] };
const at = (day?: string | null) => day ? Date.parse(day + "T00:00:00+03:00") : 0;
const time = (line?: ContactLine) => millis(line?.at ?? null);

export interface Detail extends Partial<Omit<ContactSource, "ref">> {
  line: ContactLine;
  entry?: ContactEntry;
}
function detail(edit: ContactEntry | undefined, signal: ContactSource | undefined, line: (ref?: string) => ContactLine | undefined): Detail | undefined {
  if (edit?.line && edit.memo) return { entry: edit, line: edit.line, ...(edit.day && { day: edit.day }) };
  const from = line(signal?.ref);
  if (!signal || !from || edit?.line?.ref === from.ref) return;
  return { ...signal, line: from };
}
const edited: ContactTag[] = ["topic", "nuance", "event", "promise"];

export const questionKinds = {
  personal: "Личный вопрос", moment: "Вопрос про тот момент", offer: "Вопрос про предложение", feedback: "Просили отзыв",
};
export const promptLabels = { feedback: "Уже попросили отзыв", request: "Команда ждала ответа", nudge: "Уже напоминали о себе" };
export const gapLabels = {
  depth: "Длинный чат", archive: "Пробел в архиве", sync: "Ждём синхронизацию", paused: "Синхронизация на паузе",
};
export const timeLabels = { by: "До", around: "Ориентир", within: "В пределах срока", relative: "Относительный срок", unclear: "Срок неясен" };
export function factText(d: Detail) {
  return d.entry?.memo ?? (d.part ? d.line.text.slice(...d.part) : d.line.text);
}
const urgent = new Set(["complaint", "consent", "permission", "missing", "trust", "tone", "attention", "clarify", "terms", "start", "afterBudget", "thinking", "conditions"]);
const caution = (kind?: ContactSource["kind"]) => kind && urgent.has(kind) ? 0 : kind === "delicate" ? 1 : kind === "contentLimit" ? 2 : 3;

function nearby(row: Row, r: ContactReading, since: number): (ContactBranch & { author?: string | null }) | undefined {
  // While the new generation is building, read the previous, one-sided evidence only on old rows.
  if (!r.branches) return row.otherContact && millis(row.otherContact.at) > since ? { ...row.otherContact, side: "us" } : undefined;
  return r.branches.find((b) => millis(b.at) > since);
}

function differentDate(spoken: Detail | ContactSource | undefined, orders: Order[]) {
  if (!spoken?.day || !orders.length || spoken.timing === "around" || spoken.timing === "relative" || spoken.timing === "unclear") return false;
  const start = spoken.day;
  const end = spoken.through ?? start;
  return orders.every(({ due }) => !!due && (due > end || spoken.timing !== "by" && spoken.timing !== "within" && due < start));
}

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
  const request = detail(undefined, r.request, line);
  const notes = r.nuances.filter((s) => s.ref !== w.nuance?.line?.ref)
    .sort((a, b) => caution(a.kind) - caution(b.kind) || time(line(b.ref)) - time(line(a.ref)));
  const issue = detail(undefined, notes.find((s) => urgent.has(s.kind)), line);
  const continued = !!(issue?.next && (issue.kind === "tone" || issue.kind === "missing") &&
    Math.min(time(fan), time(us)) - time(issue.line) >= DAY);
  const nuance = detail(w.nuance, notes[0], line);
  const sensitive = notes.some((s) => s.kind === "delicate" || s.kind === "contentLimit");
  const team = row.teamDate?.schedule;
  const since = Math.max(time(us), time(fan));
  const fanAt = time(fan);
  const age = (now - since) / DAY;
  const old = !!since && age >= 90;
  const peer = nearby(row, r, since);
  const peerIncoming = peer?.side === "fan";
  const peerReview = r.branches?.find((b) => b.attention);
  const outside = peerIncoming && !!peer.outside;
  const scheduled = !!team && team.day <= today;
  const due = !!w.remind?.day && w.remind.day <= today;
  const tomorrow = !!w.remind?.day && !due;
  const fresh = !!since && age < 1;
  const limit = w.boundary?.condition && (!w.boundary.day || w.boundary.day > today) ? w.boundary.condition : null;
  const disputed = !!r.distance || !!row.stopAt || row.reason === "boundary" || row.reason === "space" || row.review?.scope === "space" && row.review.guarded;
  const busy = row.reason === "hold" || !!w.holder?.active && !w.holder.mine;
  const held = !!limit || !!w.restricted || disputed || row.reason === "paused";
  const expired = edited.some((tag) => w[tag]?.missing) || w.boundary?.missing;
  const gap = !!(r.gap || r.pending || row.historyPaused || !r.exchanges && row.reason === "history");
  const gapLabel = r.gapReason ? gapLabels[r.gapReason] : r.pending ? "Сообщение без текста" : "Неполная история";
  const channel = !reading || !!row.access || !row.hasChat;
  const unsigned = !!us && !us.author;
  const unknown = !!(r.uncertain || row.dispatch === "pending" || row.dispatch === "record");
  const waiting = r.latest === "fan";
  const recentlyAsked = !!r.prompt && (age < (r.prompt.kind === "nudge" ? 14 : r.prompt.kind === "feedback" ? 7 : 5) ||
    r.attempts > 0 || (r.us?.count ?? 0) > 2 ||
    !r.welcome && !(topic && (r.exchanges?.balanced ?? 0) >= 3 && !sensitive && !row.queue && millis(r.task?.at ?? null) <= since));
  const still = r.latest === "us" && (!!r.questions || r.attempts > 0 || recentlyAsked) || !!peer || !!r.beside;
  const question = waiting && !!r.fan?.questions;
  const attached = waiting && !!r.fan?.media;
  const following = !!r.asked?.reply && waiting && time(line(r.asked.reply)) >= time(us);
  const greeting = waiting && !!r.fan?.greeting && (!following || time(line(r.fan.greeting)) > time(line(r.asked?.reply)));
  const recentAgreement = following && r.asked?.kind === "offer" && r.asked.match !== "unclear" && age < 14;
  const repeated = waiting && (r.fan?.resumed?.times ?? 0) > 1;
  const incoming = waiting && !old || outside;
  const messageAt = outside ? millis(peer.at) : fanAt;
  const inputAge = (now - messageAt) / DAY;
  const present = incoming && (outside && (inputAge < 7 || !!peer.attention) || waiting && !old &&
    (question || attached || greeting || repeated || recentAgreement || following && age < 7 || age < 1 || !!issue && !continued));
  const deadline = Math.min(...orders.map((order) => at(order.due) || Infinity), at(promise?.day) || Infinity,
    at(request?.day) || at(row.reminder?.kind === "request" ? moscowDayOfMs(Date.parse(row.reminder.due)) : null) || Infinity, team && team.purpose !== "topic" ? at(team.day) : Infinity);
  const dates = (r.dates ?? []).filter((d) => d.ref !== w.promise?.line?.ref);
  const spoken = promise?.entry ? promise : dates.find((d) => line(d.ref)?.side === "us");
  const conflict = differentDate(spoken, orders);
  const obligation = !!(r.order || orders.length || promise || request || row.reminder?.kind === "request" || team && team.purpose !== "topic");
  const review = !!issue || !!peerReview || disputed && !limit;
  const check = !!(gap || channel || expired || conflict || unknown || review || !since || sensitive || row.reason === "contribution");
  const pause = held || tomorrow || !!team && !scheduled || busy || !!r.dismissed;
  const typical = reading && row.metrics.regular && row.median && !gap ? row.median : null;
  const later = age >= (typical ? Math.max(2, typical + 1) : 7);
  const eventToday = !!event?.day && event.day <= today && (event.through ?? event.day) >= today;
  const soon = !!event?.day && event.day > today && at(event.day) <= now + 7 * DAY;
  const dated = eventToday || due || scheduled;
  const returns = r.exchanges?.returns ?? 0;
  const mutual = r.exchanges?.days ?? 0;
  const balanced = r.exchanges?.balanced ?? 0;
  const known = !!(balanced || mutual > 1 || returns || r.welcome || r.appreciation);
  const quiet = !!fan && !fresh && (later || !!topic || known || eventToday || soon);
  const taskLine = line(r.task?.ref);
  const taskAt = time(taskLine) || millis(r.task?.at ?? null);
  const taskQuestion = taskAt > since && r.task?.question ? taskLine : undefined;
  const recentTask = taskAt > since && now - taskAt < DAY;
  const recentOther = recentTask || !!other && now - time(other) < DAY;
  const afterQuestion = r.latest === "us" && !!r.questions && !!r.asked;
  // A single old question need not hide a relationship. Keep it in Written too, and
  // never upgrade repeated attempts, a direct pending question, or a duplicate on another page.
  const olderQuestion = afterQuestion && r.questions === 1 && age >= 7 && (r.us?.count ?? 0) <= 2 && !r.attempts &&
    !row.queue && !r.prompt && taskAt <= since && !sensitive && !recentOther && !!r.asked?.kind && r.asked.kind !== "personal" &&
    (!!r.welcome || !!topic && (balanced >= 3 || !!r.appreciation) && (topic.since ?? 0) < 60 && now - time(topic.line) <= 100 * DAY);
  const care = !!since && !held && !r.dismissed && !busy && !channel && !gap && !unknown && !tomorrow && (!team || scheduled || due)
    && (!obligation || due || scheduled && team?.purpose === "topic") && !peer && !r.beside && (!issue || continued)
    && (!still || olderQuestion) && !present && (!old || dated) && (dated || quiet);
  const written = r.latest === "us" && (fresh || !care || afterQuestion || !!r.prompt) || !!r.beside || peer?.side === "us" || taskAt > since && taskLine?.side === "task";
  const shift = present || obligation || care || due || scheduled || !!w.holder?.mine && w.holder.active ||
    !old && check && !!since && (unknown || !!expired || review || !!gap && incoming);
  const flags: Record<Section, boolean> = {
    today: shift, incoming, promises: obligation, care, written, check, pauses: pause, old, all: true,
  };
  const main: Section = present ? "incoming" : obligation ? "promises" : held || busy || r.dismissed ? "pauses" : care ? "care" :
    review ? "check" : old ? "old" : written && !gap && !unknown ? "written" : pause ? "pauses" : check ? "check" : incoming ? "incoming" : "all";
  function why() {
    if (limit) return rules[limit];
    if (w.restricted) return "Ограничение";
    if (r.distance) return subject[r.distance.kind];
    if (issue?.kind) return subject[issue.kind];
    if (peerIncoming) return "Фан писал на другой странице";
    if (conflict) return "Разные сроки";
    if (question) return "Вопрос фана";
    if (greeting) return us ? "Поздоровался после паузы" : "Поздоровался";
    if (repeated) return "Фан писал снова";
    if (attached) return "Вложение";
    if (present) return following ? "После нашего вопроса" : "Фан писал последним";
    if (obligation) return orders[0]?.code ?? (request ? "Просьба" : promise?.kind === "callback" ? "Обещали вернуться" : "Обещание");
    if (held) return "Сверить границу";
    if (r.dismissed) return "Не предлагать · ChatGoose";
    if (busy) return "В работе";
    if (due) return "Личное напоминание";
    if (scheduled) return "Дата команды";
    if (channel) return "Доступ к чату";
    if (gap) return gapLabel;
    if (unknown) return "Сверить отправку";
    if (peer || r.beside) return "На другой странице";
    if (old) return "90+ дней";
    if (tomorrow) return "Напомнить позже";
    if (r.prompt) return promptLabels[r.prompt.kind];
    if (afterQuestion) return questionKinds[r.asked?.kind ?? "personal"];
    if (taskQuestion) return "Вопрос из задания";
    if (taskAt > since && taskLine?.side === "task") return "Позже писали по заданию";
    if (written) return "Команда писала";
    if (eventToday) return "Событие сегодня";
    if (care) {
      if (r.welcome) return subject.welcome;
      if (returns) return "Возвращался после паузы";
      return topic ? "Личная тема" : "Поддержать связь";
    }
    if (check) return "Сверить данные";
    return incoming ? "Последнее слово фана" : "Недавний диалог";
  }
  const branchStamp = r.branches?.map((b) => [millis(b.at), b.side, Number(!!b.outside), Number(!!b.attention)].join(".")).join("_");
  const basis = [row.version, r.signature, row.teamDate?.revision, w.remind?.revision, Number(!!r.beside), Number(!!w.restricted), ...edited.map((tag) => w[tag]?.revision),
    w.boundary?.revision, w.holder?.revision, Number(!!w.holder?.active), Number(!!limit), Number(due), Number(!!expired),
    ...orders.map((o) => o.code + "." + o.version)].join("|");
  const changes = [r.fan?.last, r.us?.last, r.task?.ref ?? taskAt, r.fundraiser, branchStamp, Number(!!r.beside)].join("|");
  return {
    id, board, row, r, w, mark, orders, dates, line, fan, us, other, topic, event, promise, request, nuance, team, peer, flags, main, busy, eventToday,
    limit, disputed, gap, channel, unsigned, unknown, still, question, attached, following, present, held, expired, spoken,
    deadline, conflict, due, since, fanAt, typical, reason: why(), basis, seen: w.seen?.basis === basis, readable: !!reading,
    notes, issue, continued, sensitive, review, gapLabel, peerIncoming, outside, messageAt, inputAge, changes, greeting, repeated, age, later, soon,
    returns, balanced, mutual, known, recentTask, recentOther, taskQuestion, peerReview, afterQuestion, olderQuestion, position: 0,
  };
}

export type Person = ReturnType<typeof contactRow>;
const byId = (a: Person, b: Person) => a.id.localeCompare(b.id);

function careGroup(p: Person) {
  if (p.due || p.team || p.eventToday) return 0;
  const caution = p.olderQuestion || p.r.prompt ? 4 : p.sensitive || p.continued || p.peerReview || p.recentTask ? 3 :
    p.taskQuestion || p.recentOther || p.age < 2 || p.typical && p.age < p.typical ? 2 : p.row.queue || (p.r.us?.count ?? 0) >= 3 && p.r.latest === "us" ? 1 : 0;
  const connection = p.r.welcome ? 0 : (p.topic || p.r.appreciation) && (p.mutual >= 2 || p.returns || (p.r.exchanges?.fanTexts ?? 0) >= 12) ? 1
    : p.topic || p.soon || p.r.appreciation || p.returns >= 3 || p.balanced >= 3 ? 2 : p.known ? 3 : 4;
  return 1 + caution * 5 + connection;
}

function byCare(a: Person, b: Person) {
  const started = (p: Person) => Math.min(3, p.returns - (p.r.exchanges?.afterQuestion ?? 0));
  return careGroup(a) - careGroup(b) || a.position - b.position || started(b) - started(a) ||
    Math.min(5, b.mutual) - Math.min(5, a.mutual) || a.since - b.since || byId(a, b);
}

const attention = (p: Person) => p.unknown || p.conflict || p.expired ? 0 : p.issue || p.peerReview ? 1 : p.disputed ? 2 :
  p.sensitive ? 3 : p.gap && p.flags.incoming ? 4 : p.gap ? 5 : p.channel ? 7 : 6;
const recent = (p: Person) => p.inputAge < 1 ? 0 : p.inputAge < 7 ? 1 : p.inputAge < 30 ? 2 : 3;
const intent = (p: Person) => p.issue || p.peerReview ? 0 : p.question ? 1 : p.greeting || p.repeated || p.outside ? 2 :
  p.attached ? 3 : p.following ? 4 : 5;
function byIncoming(a: Person, b: Person) {
  return recent(a) - recent(b) || intent(a) - intent(b) || b.messageAt - a.messageAt || byId(a, b);
}
const lane = (p: Person) => p.present && recent(p) === 0 ? 0 : p.flags.promises || p.due ? 1 : p.review || p.unknown ? 2 :
  p.present && recent(p) === 1 ? 3 : p.flags.care ? 4 : p.present ? 5 : 6;
export function bySection(section: Section) {
  return (a: Person, b: Person): number => {
    let order = section;
    if (section === "today") {
      const first = lane(a) - lane(b);
      if (first) return first;
      order = (["incoming", "promises", "check", "incoming", "care", "incoming", "check"] as const)[lane(a)]!;
    }
    if (order === "incoming") return byIncoming(a, b);
    if (order === "promises") return a.deadline - b.deadline || Number(b.conflict) - Number(a.conflict) || byId(a, b);
    if (order === "care") return byCare(a, b);
    if (order === "pauses") return Number(!!b.limit) - Number(!!a.limit) || Number(b.disputed) - Number(a.disputed) || b.since - a.since || byId(a, b);
    if (order === "check") return attention(a) - attention(b) || b.since - a.since || byId(a, b);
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
    // In a tie alternate the pages of the combined list. Compute within-page positions
    // before applying a search or a filter so that both comparison columns stay stable.
    const positions = new Map<number, number>();
    for (const p of all.filter((x) => x.flags.care).sort(byCare)) {
      const group = careGroup(p);
      p.position = positions.get(group) ?? 0;
      positions.set(group, p.position + 1);
    }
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
