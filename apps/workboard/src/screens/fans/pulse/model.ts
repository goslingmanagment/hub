import type { FanPulseRow } from "@agency_hub_core/contracts";

export type Row = FanPulseRow;
export type Mark = "seen" | "later";
export type Marks = ReadonlyMap<string, Mark>;
// The evidence digest already covers the member. Never persist an id, a fan name or messages.
export const markKey = (r: Row) => r.version;
export const risk = (r: Row) => r.signal === "fade" || r.signal === "lost";
export const paymentWatch = (r: Row) => r.signal === "pay" || r.signal === "quiet" || r.signal === "start";
export const visible = (r: Row) => r.account === "seen";
// The server assigns “missing” instead of a signal whenever contactability is unconfirmed.
export const inRadar = (r: Row) => visible(r) && r.hasChat && (risk(r) || paymentWatch(r) || r.signal === "soon");
export const shortName = (r: Row, mask: boolean) => mask ? "Фан " + (r.rank ? "№" + r.rank : "· архив") : r.name;
export const lastIsFan = (r: Row) => !!r.lastIn && (!r.lastOut || r.lastIn > r.lastOut);
export const millis = (t: string | null) => t ? Date.parse(t) : 0;
export const accountLabel = {
  legacy: "Архив", deleted: "Удалён", blocked: "Блокировка", unchecked: "Требует проверки",
  seen: "Виден на странице", unknown: "Ещё не проверен",
};
export const signalLabel = {
  fade: "Реже обычного", lost: "Долгая пауза", soon: "На подходе", pay: "Пауза в оплатах",
  quiet: "Тихий подписчик", start: "Новый контакт", few: "Мало истории", stable: "В своём ритме",
  archive: "Более 60 дней", never: "Нет входящих", missing: "Нет доступа",
};
export const lanes = {
  answer: "Ответить", return: "Вернуть", personal: "Личное без продажи", check: "Проверить",
  wait: "Наблюдать", hold: "Пауза", archive: "Вне очереди",
};
export const reasons = {
  access: "Нет подтверждённого доступа к диалогу. Не начинать контакт.",
  history: "В архиве есть пробел или ещё не дошли сообщения. Сверить последние реплики.",
  boundary: "В последних репликах есть просьба о паузе или завершение диалога. Не писать следом.",
  unknown: "У последней отправки нет подтверждённого автора. Сначала сверить переписку.",
  queued: "Есть активное задание. Сначала проверить, кому оно назначено и что уже сделано.",
  dispatch: "В очереди есть недавняя отметка или незавершённая отправка. Сверить её с чатом, не дублировать.",
  hold: "Диалог уже взят в работу или отложен. Дождаться освобождения.",
  order: "Есть незакрытый кастом или вопрос по нему. Сверить статус заказа.",
  chargeback: "Есть возврат или оспоренный платёж. Сначала проверить его статус.",
  elsewhere: "На другой доступной странице есть недавняя активность или задание. Сверить действия команды.",
  repeat: "Команда уже возвращалась к разговору или отправила предложение. Дождаться новой реплики.",
  question: "В чате остался вопрос от команды. Не повторять его до ответа.",
  paid: "Был недавний платёж. Не добавлять ещё одно предложение.",
  tip: "После последнего ответа пришли чаевые. Проверить, заметила ли их команда.",
  waiting: "Последнее личное сообщение от фана. Проверить, остался ли вопрос без ответа.",
  rhythm: "Пауза вышла за обычный ритм. Перечитать последний обмен и проверить, осталась ли открытая тема.",
  recent: "Контакт был недавно или обычный интервал ещё не прошёл. Дать время на ответ.",
  low: "Пока нет трёх интервалов между днями общения. Сравнение будет доступно позже.",
  inactive: "Нет недавних входящих. Диалог оставлен в истории.",
  review: "Изменился ритм покупок или общения. Проверить историю до следующего контакта.",
  early: "Настал срок ранней проверки. Сверить последние сообщения и привычный интервал общения.",
};
export function elapsed(asOf: string, value: string | null) {
  if (!value) return "—";
  const minutes = Math.max(0, Math.floor((Date.parse(asOf) - Date.parse(value)) / 60_000));
  if (minutes < 1) return "сейчас";
  if (minutes < 60) return minutes + " мин";
  if (minutes < 1440) return Math.floor(minutes / 60) + " ч";
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor(minutes / 60) % 24;
  return days + " д" + (days < 7 && hours ? " " + hours + " ч" : "");
}

export const sortLabels = {
  priority: "По приоритету", rank: "Место в Spenders", gross: "За всё время", gap: "Дольше молчат",
  last: "Недавно писали", seen: "Недавно заходили", paid: "Последние оплаты", tip: "Последние чаевые",
};
export type Sort = keyof typeof sortLabels;
function score(r: Row) {
  const priority = { answer: 9, personal: 8, return: 7, check: 5, wait: 3, hold: 2, archive: 0 };
  return priority[r.lane] * 100 + (r.queue?.mine ? 240 : 0) + (r.important ? 30 : 0) + (r.recentReturn ? 20 : 0)
    + (risk(r) ? 10 : 0) + (r.reason === "order" || r.reason === "tip" ? 65 : 0);
}
export function compare(key: Sort) {
  return (a: Row, b: Row) => {
    if (key === "gap" && a.lastIn !== b.lastIn) return (millis(a.lastIn) || Infinity) - (millis(b.lastIn) || Infinity);
    if (key === "rank" && a.rank !== b.rank) return (a.rank ?? Infinity) - (b.rank ?? Infinity);
    if (key === "seen") return millis(b.seenAt) - millis(a.seenAt);
    if (key === "tip") return millis(b.lastTip) - millis(a.lastTip);
    if (key === "last") return millis(b.lastIn) - millis(a.lastIn);
    if (key === "paid") return millis(b.lastPaid) - millis(a.lastPaid);
    if (key === "priority" && score(a) !== score(b)) return score(b) - score(a);
    return b.grossMills - a.grossMills || a.member - b.member;
  };
}

export function collections(rows: Row[], marks: Marks, asOf: string) {
  const tipsFrom = millis(asOf) - 7 * 86_400_000;
  const current = rows.filter(visible);
  const paused = (r: Row) => marks.get(markKey(r)) === "later";
  const focus = [...current].filter((r) => !paused(r) && (
    ["answer", "personal", "return"].includes(r.lane)
    || r.lane === "check" && (r.queue?.mine || ["tip", "order", "dispatch"].includes(r.reason))))
    .sort(compare("priority")).slice(0, 30);
  return {
    shift: { label: "На смену", rows: focus },
    risk: { label: "Риск потери", rows: current.filter(inRadar) },
    answer: { label: "Ответить", rows: current.filter((r) => r.lane === "answer") },
    return: { label: "Вернуть", rows: current.filter((r) => r.lane === "return") },
    personal: { label: "Личное", rows: current.filter((r) => r.lane === "personal") },
    check: { label: "Проверить", rows: current.filter((r) => r.lane === "check") },
    all: { label: "Все видимые", rows: current },
    soon: { label: "На подходе", rows: current.filter((r) => r.signal === "soon") },
    whales: { label: "От $250", rows: current.filter((r) => r.important) },
    tips: { label: "Чаевые за 7 дней", rows: current.filter((r) => r.lastTip && millis(r.lastTip) >= tipsFrom) },
    tasks: { label: "С заданием", rows: current.filter((r) => r.queue) },
    mine: { label: "Мои задания", rows: current.filter((r) => r.queue?.mine) },
    pause: { label: "Пауза", rows: current.filter((r) => r.lane === "hold") },
    later: { label: "Отложены", rows: current.filter(paused) },
    seen: { label: "Просмотрено", rows: current.filter((r) => marks.get(markKey(r)) === "seen") },
    other: { label: "Вне доступа", rows: rows.filter((r) => !visible(r) && r.account !== "legacy") },
    archive: { label: "Архив", rows: rows.filter((r) => r.account === "legacy") },
  };
}
export type Collection = keyof ReturnType<typeof collections>;
