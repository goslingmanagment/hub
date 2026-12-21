import { spenderTierOf } from "@agency_hub_core/shared";
import type { FanPulseRow } from "@agency_hub_core/contracts";

export type Row = FanPulseRow;
export type Mark = "seen" | "later";
export type Marks = ReadonlyMap<string, Mark>;
// The evidence digest already covers the member. Never persist an id, a fan name or messages.
export const markKey = (r: Row) => r.version;
export const risk = (r: Row) => r.signal === "fade" || r.signal === "lost";
export const paymentWatch = (r: Row) => r.signal === "pay" || r.signal === "quiet" || r.signal === "start";
export const whale = (r: Row) => spenderTierOf(r.grossMills) === "Whale";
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
export const reasons: Record<Row["reason"], string> = {
  access: "Нет подтверждённого доступа к диалогу. Не начинать контакт.",
  history: "В архиве есть пробел или ещё не дошли сообщения. Сверить последние реплики.",
  boundary: "В последних репликах есть просьба о паузе или завершение диалога. Не писать следом.",
  unknown: "Проверьте автора, вложение или ссылку в последнем обмене. До сверки не писать.",
  queued: "Есть активное задание. Сначала проверить, кому оно назначено и что уже сделано.",
  dispatch: "В очереди есть недавняя отметка или незавершённая отправка. Сверить её с чатом, не дублировать.",
  hold: "Диалог уже взят в работу или отложен. Дождаться освобождения.",
  order: "Есть незакрытый кастом или вопрос по нему. Сверить статус заказа.",
  chargeback: "Есть возврат или оспоренный платёж. Сначала проверить его статус.",
  elsewhere: "На другой доступной странице есть недавняя активность или задание. Сверить действия команды.",
  repeat: "Команда уже писала лично. Дождитесь новой реплики фана.",
  question: "В чате остался вопрос от команды. Не повторять его до ответа.",
  paid: "Был недавний платёж. Не добавлять ещё одно предложение.",
  tip: "Есть свежие чаевые. Явной благодарности в последних репликах не нашли. Проверьте историю, прежде чем благодарить. Без нового предложения.",
  waiting: "В последнем ходе фана есть вопрос или просьба. Ответьте по существу перед любым другим предложением.",
  rhythm: "Пауза вышла за обычный ритм. Перечитать последний обмен и проверить, осталась ли открытая тема.",
  recent: "Контакт был недавно или обычный интервал ещё не прошёл. Дать время на ответ.",
  low: "Пока нет трёх интервалов между днями общения. Сравнение будет доступно позже.",
  inactive: "Нет недавних входящих. Диалог оставлен в истории.",
  review: "Изменился ритм покупок или общения. Проверить историю до следующего контакта.",
  early: "Настал срок ранней проверки. Сверьте последние сообщения и привычный интервал общения.",
  approval: "Фан просит разрешение на использование материалов. Согласуйте с моделью или владельцем. Не обещайте согласие.",
  complaint: "Фан недоволен результатом. Проверьте, о чём договаривались и чем закончился разговор. Не предлагайте новую покупку.",
  consent: "В переписке есть отказ или спорный запрос. Сверьте границы модели до ответа. Не обещайте исключений.",
  promise: "Проверьте, что команда обещала сделать и был ли результат. Сначала закройте договорённость.",
  attachment: "Сначала посмотрите вложение или уточните содержание сообщения на площадке. По одной отметке нельзя понять запрос.",
  budget: "Фан обозначил предел расходов. Не предлагайте покупки и не напоминайте о сборе.",
  space: "Фан попросил время. Дождитесь его инициативы, даже если обычная пауза уже прошла.",
  closed: "Похоже, разговор завершён. Срочного ответа не требуется. Продолжение уместно только при наличии новой темы.",
  reaction: "Похоже на короткую реакцию или согласие. Проверьте предыдущую реплику. Не дублируйте закрытый вопрос.",
  confirmedTip: "После чаевых уже поблагодарили. Сверьте, осталась ли личная тема, без повторного сбора.",
  oldTurn: "Реплика осталась в истории. Проверьте, актуальна ли просьба и не закрыли ли её в другом разговоре.",
  ourOffer: "В последнем ходе уже было предложение. Подождите ответа, не повторяйте продажу.",
  support: "Подтверждён взнос в сбор на этой странице. Не приглашайте повторно.",
  confirmed: "Сообщение из задания найдено в этом чате. Проверьте новые входящие отдельно. Не повторяйте отправку.",
  post: "В чате нашли отправленную по заданию ссылку на сбор. Не повторяйте приглашение. Проверьте, что было дальше.",
  renewal: "Между двумя обращениями была подписка. Сверьте, было ли второе сообщение только благодарностью. Без напоминания.",
  sparse: "Пока мало дней общения. Через две недели тишины можно перечитать диалог и проверить, осталась ли личная тема.",
  later: "Пауза укладывается в обычный ритм. Вернитесь к проверке в указанное время, если не появятся новые сообщения.",
  topic: "Перечитайте последнюю личную тему. Проверьте, есть ли естественное продолжение и не задавали ли уже тот же вопрос.",
  returning: "После перерыва фан писал в разные дни. К сроку сверки проверьте, осталась ли личная тема, которую он сам поддерживал.",
  paused: "При разборе заметили ограничение. Сначала проверьте, что изменилось с тех пор.",
  contribution: "Есть взнос и ещё один повод проверить чат. Сверьте ответ и благодарность, не повторяйте просьбу.",
  withdrawn: "В переписке уже обозначили границу или оставили инициативу фану. Без новой просьбы тему не поднимать.",
  social: "Реплика продолжает лёгкую беседу. Проверьте, осталась ли живая тема. Быстрого ответа на вопрос здесь не требуется.",
  newTurn: "После последнего сообщения команды фан продолжил диалог. Прочитайте весь его ход и ответьте в контексте.",
  fundraiser: "Ссылку отправили меньше шести часов назад. Дайте фану время, затем вернитесь к личной теме. На входящие можно отвечать сразу.",
  budgetTopic: "Сначала проверьте границы. Если фан по-прежнему хочет общаться, уместна только обычная беседа о его делах.",
  followUp: "На прошлый вопрос фан не ответил. Выберите новый повод из его рассказа. Не повторяйте вопрос и ничего не предлагайте.",
  checkIn: "Последний обмен завершился короткой реакцией. Обычная пауза прошла. Можно вернуться к личной теме, если она ещё актуальна.",
  fanPromise: "Фан сам обещал продолжить в следующий раз. Не требуйте обещанного. В срок сверки проверьте, появился ли новый повод для разговора.",
  reader: "Активность есть в подписке или покупках. Личного диалога в последнее время мало. Наблюдайте за новыми входящими.",
  complete: "После прошлого разбора общение уже продолжилось. Напоминать про старую тему не нужно.",
  stale: "В прошлый раз решили подождать. Проверьте контекст заново, прежде чем менять решение.",
  noTopic: "Пауза дольше трёх недель. Убедитесь, что есть актуальная тема и полная история. Без повода не писать.",
};
export const subject: Record<NonNullable<Row["topic"]>, string> = {
  travel: "Поездка или прогулка", work: "Работа или учёба", hobby: "Досуг и увлечения", pet: "Питомцы",
  food: "Еда и готовка", plans: "Планы", project: "Личный проект",
};
export const cues: Record<NonNullable<Row["cue"]>, { title: string; next: string }> = {
  dogOutside: { title: "Прогулки с собакой", next: "Спросить, стало ли собаке спокойнее на улице." },
  newPet: { title: "Новый питомец", next: "Спросить, как питомец осваивается дома." },
  shortTrip: { title: "Отдых в поездке", next: "Спросить, удалось ли выкроить немного времени для себя в поездке." },
  longDrive: { title: "Дальняя дорога", next: "Узнать, как прошла долгая дорога и удалось ли отдохнуть с пути." },
  officeParty: { title: "Корпоратив", next: "Спросить, как прошёл корпоратив и что больше всего запомнилось." },
  workload: { title: "Загрузка на работе", next: "Спросить, стало ли посвободнее на работе." },
  movieTitle: { title: "Кино и перевод", next: "Вспомнить разговор о переводе названия и спросить, какой ещё фильм он бы посоветовал." },
  exam: { title: "Экзамен", next: "Спросить, как прошёл экзамен. Дать ему самому рассказать о результате." },
  concert: { title: "Концерт", next: "Узнать, удалось ли попасть на концерт и что запомнилось." },
  newHome: { title: "Переезд", next: "Спросить, как обживается на новом месте." },
};

export const readyToWrite = (r: Row) => r.lane === "answer" ||
  (r.lane === "personal" || r.lane === "return") && (!!r.cue || r.verifiedTopic);

export const titles: Record<Row["reason"], string> = {
  access: "Нет доступа", history: "Сверить архив", boundary: "Не писать", unknown: "Сверить отправку",
  queued: "Сверить задание", dispatch: "Сверить отправку", hold: "У команды", order: "Сверить кастом",
  chargeback: "Спор по оплате", elsewhere: "Другая страница", repeat: "Уже писали", question: "Задали вопрос",
  paid: "Недавно оплатил", tip: "Сверить чаевые", waiting: "Ответить", rhythm: "Пауза дольше нормы",
  recent: "Дать время", low: "Мало истории", inactive: "Давно нет реплик", review: "Сверить активность",
  early: "Сверить ритм", approval: "Согласовать права", complaint: "Разобрать жалобу", consent: "Сверить границы",
  promise: "Сверить обещание", attachment: "Вложение", budget: "Лимит расходов", space: "Просил время",
  closed: "Попрощались", reaction: "Короткий ответ", confirmedTip: "Поблагодарили", oldTurn: "Сверить давность",
  ourOffer: "Уже предложили", support: "Уже поддержал", confirmed: "Уже написали", post: "Сбор отправлен",
  renewal: "Была подписка", sparse: "Редкий диалог", later: "Пока рано", topic: "Личная тема", returning: "После паузы",
  paused: "Есть ограничение", contribution: "Сверить взнос", withdrawn: "Тема закрыта", social: "Лёгкая беседа",
  newTurn: "Ответить", fundraiser: "Ссылка на сбор", reader: "Наблюдать", complete: "Уже общаются",
  stale: "Обновить разбор", noTopic: "Сверить тему",
  budgetTopic: "Только общение", followUp: "Новый повод", checkIn: "Личная тема", fanPromise: "Обещал вернуться",
};
export function action(r: Row) {
  if (r.lane === "check" && r.fundraiser?.similarTask) return "Сверить отправку";
  if (r.cue && readyToWrite(r)) return "Пора писать";
  if (r.lane === "return") return r.verifiedTopic ? "Вернуть" : "Сверить тему";
  if (r.lane === "personal") return r.verifiedTopic ? "Личное" : "Проверить тему";
  if (r.lane === "answer") return "Ответить";
  if (r.lane === "check" && r.dispatch !== "none" && r.dispatch !== "post") return "Сверить чат";
  if (r.lane === "check" && ["reaction", "social", "closed", "question"].includes(r.reason)) return "Сверить тему";
  return titles[r.reason];
}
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
  active: "Дни общения", spend30: "Траты за 30 дней", due: "Ближайшая проверка", author: "Писал я",
  last: "Недавно писали", seen: "Недавно заходили", paid: "Последние оплаты", tip: "Последние чаевые",
};
export type Sort = keyof typeof sortLabels;
export function compare(key: Sort) {
  return (a: Row, b: Row) => {
    if (key === "gap" && a.lastIn !== b.lastIn) return (millis(a.lastIn) || Infinity) - (millis(b.lastIn) || Infinity);
    if (key === "rank" && a.rank !== b.rank) return (a.rank ?? Infinity) - (b.rank ?? Infinity);
    if (key === "seen") return millis(b.seenAt) - millis(a.seenAt);
    if (key === "tip") return millis(b.lastTip) - millis(a.lastTip);
    if (key === "last") return millis(b.lastIn) - millis(a.lastIn);
    if (key === "paid") return millis(b.lastPaid) - millis(a.lastPaid);
    if (key === "active") return b.metrics.active28 - a.metrics.active28;
    if (key === "spend30") return b.metrics.spend30Mills - a.metrics.spend30Mills;
    if (key === "due" && a.nextCheck !== b.nextCheck) return (millis(a.nextCheck) || Infinity) - (millis(b.nextCheck) || Infinity);
    if (key === "author") return millis(b.lastByMe) - millis(a.lastByMe);
    if (key === "priority" && a.priority !== b.priority) return b.priority - a.priority;
    return b.grossMills - a.grossMills || a.member - b.member;
  };
}

export function collections(rows: Row[], marks: Marks, asOf: string) {
  const tipsFrom = millis(asOf) - 7 * 86_400_000;
  const current = rows.filter(visible);
  const paused = (r: Row) => marks.get(markKey(r)) === "later";
  const focus = current.filter((r) => r.shift && !marks.has(markKey(r))).sort(compare("priority"));
  const frozen = rows.filter((r) => r.review?.checkpoint);
  const due = millis(asOf) + 2 * 86_400_000;
  return {
    shift: { label: "На смену", rows: focus },
    risk: { label: "Риск потери", rows: current.filter(inRadar) },
    answer: { label: "Ответить", rows: current.filter((r) => r.lane === "answer") },
    return: { label: "Вернуть", rows: current.filter((r) => r.lane === "return") },
    personal: { label: "Личное", rows: current.filter((r) => r.lane === "personal") },
    check: { label: "Проверить", rows: current.filter((r) => r.lane === "check") },
    all: { label: "Все видимые", rows: current },
    soon: { label: "На подходе", rows: current.filter((r) => r.signal === "soon") },
    whales: { label: "Киты от $600", rows: current.filter(whale) },
    whaleRisk: { label: "Киты в риске", rows: current.filter((r) => whale(r) && inRadar(r)) },
    afterGoal: { label: "Киты после сбора", rows: current.filter((r) => whale(r) && inRadar(r) && r.fundraiser?.afterDialogue) },
    cohort: { label: "Исходная группа", rows: frozen },
    reviewed: { label: "Ручной разбор", rows: frozen.filter((r) => r.review?.checkpoint?.outcome) },
    important: { label: "От $250", rows: current.filter((r) => r.important) },
    written: { label: "Я писал лично за 30 дней", rows: current.filter((r) => r.lastByMe) },
    upcoming: { label: "Проверка за 48 ч", rows: current.filter((r) => millis(r.nextCheck) > millis(asOf) && millis(r.nextCheck) <= due) },
    returns: { label: "Вернулись за 48 ч", rows: current.filter((r) => r.recentReturn) },
    guard: { label: "Ограничения", rows: current.filter((r) => r.caution || r.reason === "boundary" || r.reason === "chargeback") },
    sent: { label: "Отправки за 48 ч", rows: current.filter((r) => r.dispatch !== "none") },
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
