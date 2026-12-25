import type { FanPulsePage } from "@agency_hub_core/contracts";
import { millsToDollarsNumber, pulseAccessPending, pulseRecentConversation, pulseRecentlyDue, pulseTaskState, spenderTierOf } from "@agency_hub_core/shared";
import { action, cues, lanes, markKey, millis, readyToWrite, subject, teamWroteLast, titles, whale, type Collection, type Marks, type Row } from "./model.js";

export const fields = {
  amount: ["Траты за всё время", { any: "Любая сумма", "50": "От $50", "100": "От $100", "250": "От $250", "500": "От $500", "600": "От $600", "1000": "От $1 000" }],
  tier: ["Группа Spenders", { any: "Все группы", Whale: "Whale · $600+", Top: "Top · $350–600", Prime: "Prime · $150–350", Base: "Base · $50–150", Low: "Low · $25–50", Micro: "До $25" }],
  state: ["Что проверить", { any: "Все ситуации", urgent: "В первую очередь", ready: "Пора написать", review: "Тема требует проверки", pending: "Есть входящие", fundraiser: "Сбор без новых личных сообщений", sent: "Задание или отправка", confirmed: "Подтверждено в чате", reconcile: "Сверить отправку", unmatched: "Задание без совпадения", unresolved: "Исход неизвестен", restricted: "Ограничение", reading: "Читают без диалога", early: "Стали писать реже" }],
  mine: ["Мой контакт", { any: "Все", yes: "Я писал за 30 дней", no: "Не писал за 30 дней" }],
  subscription: ["Подписка", { any: "Все", yes: "Подписан", no: "Без подписки" }],
  task: ["Задание", { any: "Все", assigned: "С заданием", mine: "Мои задания", free: "Без задания" }],
  mark: ["В этой вкладке", { any: "Все отметки", open: "Без отметки", seen: "Просмотрено", later: "Отложено" }],
  lane: ["Действие", { any: "Любое действие", ...lanes }],
  chat: ["Переписка", { any: "Все", yes: "С чатом", no: "Без чата" }],
} as const;
export type Field = keyof typeof fields;
export type Filters = { [K in Field]: keyof (typeof fields)[K][1] };
export const initial: Filters = { amount: "any", tier: "any", state: "any", mine: "any", subscription: "any", task: "any", mark: "any", lane: "any", chat: "any" };
export const keys = Object.keys(initial) as Field[];
export const applied = (f: Filters) => keys.filter((key) => f[key] !== "any");

export function filtered(r: Row, f: Filters, marks: Marks) {
  if (f.amount !== "any" && millsToDollarsNumber(r.grossMills) < Number(f.amount)) return false;
  if (f.tier !== "any" && spenderTierOf(r.grossMills) !== f.tier) return false;
  if (f.mine !== "any" && !!r.lastByMe !== (f.mine === "yes")) return false;
  if (f.state === "urgent" && !r.needsAttention) return false;
  if (f.state === "ready" && !r.reconnect) return false;
  if (f.state === "review" && (readyToWrite(r) || !["return", "personal", "check"].includes(r.lane))) return false;
  if (f.state === "pending" && !r.metrics.pendingSince) return false;
  if (f.state === "fundraiser" && !r.fundraiser?.afterDialogue) return false;
  if (f.state === "sent" && r.dispatch === "none") return false;
  if ((f.state === "confirmed" || f.state === "unmatched" || f.state === "unresolved") && !receiptKinds[f.state](r)) return false;
  if (f.state === "reconcile" && !reconcile(r)) return false;
  if (f.state === "restricted" && !r.caution && r.reason !== "boundary" && r.reason !== "chargeback") return false;
  if (f.state === "reading" && r.reason !== "reader") return false;
  if (f.state === "early" && !r.metrics.declining) return false;
  if (f.subscription !== "any" && r.subscribed !== (f.subscription === "yes")) return false;
  if (f.chat !== "any" && r.hasChat !== (f.chat === "yes")) return false;
  if (f.lane !== "any" && f.lane !== r.lane) return false;
  if (f.task === "mine" && !r.queue?.mine) return false;
  if (f.task === "assigned" && !r.queue) return false;
  if (f.task === "free" && r.queue) return false;
  return f.mark === "any" || (marks.get(markKey(r)) ?? "open") === f.mark;
}

export const confirmed = (r: Row) => r.dispatch === "sent" || r.dispatch === "post";
export const receiptKinds = {
  confirmed, unmatched: (r: Row) => r.dispatch === "record", unresolved: (r: Row) => r.dispatch === "pending",
};
export const reconcile = (r: Row) => receiptKinds.unmatched(r) || receiptKinds.unresolved(r);

export function matches(r: Row, key: string, masked: boolean) {
  if (!key) return true;
  if (/^#\d+$/.test(key)) return r.rank === Number(key.slice(1));
  if (masked) return false;
  const link = key.match(/\/(?:messages|my\/chats\/chat)\/(\d+)(?:[/?#]|$)/u);
  if (link) return r.conversation === link[1];
  const query = key.replace(/^@/, "");
  return [r.alias, r.name, r.handle, r.ref, r.conversation, r.author, r.otherContact?.author, r.otherContact?.pageLabel, r.queue?.name, r.queue?.by,
    r.topic && subject[r.topic], r.cue && cues[r.cue].title, action(r), titles[r.reason], lanes[r.lane]].some((s) => s?.toLowerCase().includes(query));
}

// One signal per row, assigned by Hub. Refining the group never changes its suggested action.
const radar = [
  ["Все", () => true],
  ["В приоритете", (r: Row) => r.contact?.stage === "priority"],
  ["5–6 дней", (r: Row) => r.contact?.stage === "watch"],
  ["Новые", (r: Row) => r.contact?.group === "new"],
  ["Редкие", (r: Row) => r.contact?.group === "rare"],
  ["Повторно", (r: Row) => !!r.contact?.attempts],
] as const;
export function teamContactGaps(now: number) {
  const since = now - 30 * 86_400_000;
  // Keep the team column and the gap in agreement, including a known contact on another page.
  const quiet = (r: Row) => r.account === "seen" && r.hasChat && !r.access && !r.partial && !r.historyPaused && r.reason !== "history"
    && millis(r.otherContact?.at ?? r.lastOut) < since;
  const paid = (r: Row) => quiet(r) && !!r.lastPaid && millis(r.lastPaid) >= since && millis(r.lastPaid) <= now;
  return { quiet, paid };
}
function roster(now: number) {
  const { quiet, paid } = teamContactGaps(now);
  return [
    ["Все", () => true],
    ["Мы не писали 30 д", quiet, "За 30 суток личных сообщений команды не видно. Рассылки и сборы не считаются. Чаты с пробелами в истории исключены."],
    ["Платили, мы не писали", paid, "За 30 суток видим оплату, но нет личных сообщений команды. Включены платежи в обработке. Сверьте срок и ограничения в карточке."],
    ["Киты", whale],
    ["От $250", (r: Row) => r.important],
    ["Вернулись", (r: Row) => r.recentReturn],
    ["С чатом", (r: Row) => r.hasChat],
    ["Без чата", (r: Row) => !r.hasChat],
  ] as const;
}
const decisions = [
  ["Все", () => true],
  ["К контакту", readyToWrite],
  ["Проверить", (r: Row) => !readyToWrite(r) && ["check", "personal", "return"].includes(r.lane)],
  ["Уже писали", (r: Row) => r.lane === "hold" && ["confirmed", "post", "repeat", "question", "fundraiser", "ourOffer"].includes(r.reason)],
  ["Пауза", (r: Row) => r.lane === "hold" && !["confirmed", "post", "repeat", "question", "fundraiser", "ourOffer"].includes(r.reason)],
  ["Наблюдать", (r: Row) => r.lane === "wait" || r.lane === "archive"],
] as const;
const changes = [
  ["Все", () => true],
  ["Фан первым", (r: Row) => r.review?.checkpoint?.first === "fan"],
  ["Команда", (r: Row) => r.review?.checkpoint?.first === "team"],
  ["Без личных реплик", (r: Row) => r.review?.checkpoint?.first === "quiet"],
  ["Есть пробел", (r: Row) => r.review?.checkpoint?.first === "ambiguous"],
] as const;
const oldChat = (r: Row) => r.contact?.stage === "backlog";
const shift = (now: number) => [
  ["Все", () => true],
  ["Киты", whale],
  ["Важные", (r: Row) => r.needsAttention],
  ["Давние 90+ д", oldChat, "Срок проверки наступил. Фан не писал и не платил 90 дней или дольше. Сверьте переписку перед контактом."],
  ["Пауза 5–6 д", (r: Row) => r.contact?.stage === "watch"],
  ["Пауза 7+ д", (r: Row) => r.contact?.stage === "priority"],
  ["Без ответа", (r: Row) => r.reason === "missedReply"],
  ["Срок прошёл 30+ д назад", (r: Row) => !!r.nextCheck && Date.parse(r.nextCheck) <= now - 30 * 86_400_000],
] as const;
const taskConflict = (r: Row, now: number) => ["conflict", "ended"].includes(pulseTaskState(r.queue?.timing, now));
const paused = (now: number) => [
  ["Все", () => true],
  ["Уже писали", teamWroteLast],
  ["С датой", (r: Row) => !!r.nextCheck],
  ["Без даты", (r: Row) => !r.nextCheck],
  ["С заданием", (r: Row) => !!r.queue],
  ["Сверить сроки", (r: Row) => taskConflict(r, now)],
  ["Исход неизвестен", receiptKinds.unresolved],
  ["Сверить задание", receiptKinds.unmatched],
  ["Ограничения", (r: Row) => ["boundary", "space", "withdrawn", "paused"].includes(r.reason)],
] as const;
const assignments = (now: number) => [
  ["Все", () => true],
  ["Сверить сроки", (r: Row) => taskConflict(r, now)],
  ["Без даты окончания", (r: Row) => r.queue?.timing?.endsAt === null],
  ["Отложены", (r: Row) => pulseTaskState(r.queue?.timing, now) === "deferred"],
  ["Приостановлены", (r: Row) => r.queue?.timing?.paused === true],
] as const;

/** Include every newly due chat, then split the rest over sixty Moscow days.
 * The rotation is a convenience for manual review and never gates the shift. */
export function dailyBacklog(page: string, now: number) {
  const day = Math.floor((now + 3 * 3_600_000) / 86_400_000);
  const offset = [...page].reduce((n, c) => (n * 31 + c.charCodeAt(0) * 17) % 60, 0);
  return (r: Row) => oldChat(r) && (pulseRecentlyDue(r, now) || (r.member % 60 + offset) % 60 === day % 60);
}
const checks = (page: string, now: number) => [
  ["Все", () => true],
  ["Переписка за 24 ч", (r: Row) => pulseRecentConversation(r, now), "Фан или команда писали за последние сутки. Сверьте статус чата перед ответом."],
  ["Давние 90+ д", oldChat],
  ["Сегодня из 90+", dailyBacklog(page, now), "Здесь чаты со сроком за последние сутки и часть давних чатов по очереди. Весь список есть в «На смену» → «Давние 90+ д»."],
  ["Архив без даты", (r: Row) => r.reason === "history" && !r.nextCheck],
  ["Фан назвал дату", (r: Row) => !!r.reminder && r.reminder.kind !== "weekend"],
  ["Нужна тема", (r: Row) => !r.reconnect && (r.lane === "return" || r.lane === "personal")],
  ["Без ответа", (r: Row) => r.reason === "missedReply"],
  ["Срок наступил", (r: Row) => !!r.nextCheck && Date.parse(r.nextCheck) <= now],
  ["Вне смены", (r: Row) => !r.shift],
] as const;
const afterGoal = [
  ["Все", () => true],
  ["Пора писать", (r: Row) => r.lane === "answer" || r.shift && r.reconnect],
  ["Проверить", (r: Row) => r.shift && !readyToWrite(r)],
  ["Пауза", (r: Row) => !r.shift && r.lane === "hold"],
  ["Наблюдать", (r: Row) => !r.shift && r.lane !== "hold" && r.lane !== "answer"],
] as const;
const access = [
  ["Все", () => true],
  ["Входящее или оплата", (r: Row) => r.access?.signal === "message" || r.access?.signal === "payment"],
  ["Был онлайн", (r: Row) => r.access?.signal === "online"],
  ["Подписаны", (r: Row) => r.subscribed],
  ["С чатом", (r: Row) => r.hasChat],
] as const;
const unavailable = (fansly: boolean) => [
  ["Все", () => true],
  ["Сверить доступ", pulseAccessPending],
  ...fansly ? [] : [["Профиль недоступен", (r: Row) => r.access?.issue === "pageUnavailable"] as const],
  [fansly ? "Виден публично" : "Блокировка", (r: Row) => r.account === "blocked"],
  [fansly ? "Не найден" : "Удаление", (r: Row) => r.account === "deleted"],
] as const;
const outside = { fansly: unavailable(true), onlyfans: unavailable(false) };
const channel = [
  ["Все", () => true],
  ["Нет чата", (r: Row) => !r.hasChat],
  ["Приём закрыт", (r: Row) => r.access?.issue === "closed"],
  ["С чатом", (r: Row) => r.hasChat],
] as const;
export function segmentsFor(view: Collection, platform?: FanPulsePage["platform"], page = "", now = Date.now()) {
  if (view === "access") return access;
  if (view === "other") return outside[platform ?? "fansly"];
  if (view === "channel") return channel;
  if (view === "afterGoal") return afterGoal;
  if (view === "risk") return radar;
  if (view === "cohort" || view === "reviewed") return changes;
  if (view === "whaleRisk" || view === "whales") return decisions;
  if (view === "shift") return shift(now);
  if (view === "pause") return paused(now);
  if (view === "tasks" || view === "mine") return assignments(now);
  if (view === "check") return checks(page, now);
  return view === "all" ? roster(now) : [];
}
