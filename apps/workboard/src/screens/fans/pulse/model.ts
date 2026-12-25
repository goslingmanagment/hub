import { comparePulsePriority, pulseAccessPending, pulseOnShift, spenderTierOf } from "@agency_hub_core/shared";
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
export function fanIdentity(r: Row, mask: boolean) {
  if (mask) {
    const name = "Фан " + (r.rank ? "№" + r.rank : "· архив");
    return { name, handle: null, label: name, initial: "·" };
  }
  const username = r.handle?.trim().replace(/^@/, "");
  const name = r.alias || username || r.name;
  const handle = username && username.toLowerCase() !== name.replace(/^@/, "").toLowerCase() ? username : null;
  const initial = name.match(/[\p{L}\p{N}]/u)?.[0].toLocaleUpperCase() ?? Array.from(name)[0] ?? "?";
  return { name, handle, label: handle ? `${name} (${handle})` : name, initial };
}

export const millis = (t: string | null) => t ? Date.parse(t) : 0;
interface Times { lastIn: number; team: number; seenAt: number; lastTip: number; lastPaid: number; nextCheck: number; lastByMe: number }
// A row's moments in numbers, parsed once per row of an answer: sorting and grouping read them many times over.
const parsed = new WeakMap<Row, Times>();
function timesOf(r: Row): Times {
  let times = parsed.get(r);
  if (!times) {
    times = {
      lastIn: millis(r.lastIn), seenAt: millis(r.seenAt), lastTip: millis(r.lastTip),
      team: millis(r.otherContact?.at ?? r.lastOut),
      lastPaid: millis(r.lastPaid), nextCheck: millis(r.nextCheck), lastByMe: millis(r.lastByMe),
    };
    parsed.set(r, times);
  }
  return times;
}
export const accountLabel = {
  legacy: "Архив", deleted: "Удалён", blocked: "Блокировка", unchecked: "Требует проверки",
  seen: "Виден на странице", unknown: "Нет ответа",
};
export const accessTitle = {
  never: "Ещё не проверяли", omitted: "Нет ответа по ID", pageUnavailable: "Профиль недоступен", missing: "Профиль не виден",
  publicOnly: "Виден публично", notFound: "Профиль не найден", blocked: "Блокировка", deleted: "Удаление",
  closed: "Приём закрыт", restricted: "Ограничение", permission: "Доступ неясен",
  noChat: "Нет чата", hidden: "Чат скрыт", unavailable: "Чат недоступен",
};
export const accessSignal = { message: "Входящее", payment: "Оплата", online: "Онлайн", permission: "Права чата" };
export const signalLabel = {
  fade: "В приоритете", lost: "Долгая пауза", soon: "Пауза 5–6 дней", pay: "Пауза в оплатах",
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
  boundary: "Возможная просьба остановить общение. Сверьте контекст. До проверки не пишите.",
  unknown: "Проверьте автора, вложение или ссылку в последнем обмене. До сверки не писать.",
  queued: "Есть активное задание. Сначала проверить, кому оно назначено и что уже сделано.",
  dispatch: "В очереди есть недавняя отметка или незавершённая отправка. Сверить её с чатом, не дублировать.",
  hold: "Действует пауза команды. Дождитесь следующей проверки или новой реплики фана.",
  order: "Сверьте статус заказа. В закрытом кастоме тоже может остаться замечание.",
  chargeback: "Есть возврат или оспоренный платёж. Сначала проверить его статус.",
  elsewhere: "На другой доступной странице есть недавняя активность или задание. Сверить действия команды.",
  repeat: "Команда уже писала. Сверьте переписку и срок следующей проверки.",
  question: "В чате остался вопрос от команды. Не повторять его до ответа.",
  paid: "Был недавний платёж. Не добавлять ещё одно предложение.",
  tip: "Есть свежие чаевые. Явной благодарности в последних репликах не нашли. Проверьте историю, прежде чем благодарить. Без нового предложения.",
  waiting: "В последнем ходе фана есть вопрос или просьба. Ответьте по существу перед любым другим предложением.",
  rhythm: "Прошёл срок проверки. Сверьте последние реплики и решите, стоит ли возобновить разговор.",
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
  reaction: "Фан ответил коротко. Сверьте ответ с предыдущей репликой команды. Короткий ответ сам по себе не подтверждает покупку.",
  confirmedTip: "После чаевых уже поблагодарили. Сверьте, осталась ли личная тема, без повторного сбора.",
  oldTurn: "Реплика осталась в истории. Проверьте, актуальна ли просьба и не закрыли ли её в другом разговоре.",
  ourOffer: "Мы уже сделали предложение. Сверьте результат в чате. Не повторяйте продажу.",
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
  fundraiser: "В чате есть ссылка на сбор. Сверьте срок проверки и личные сообщения. Не повторяйте приглашение. На входящие можно отвечать сразу.",
  budgetTopic: "Сначала проверьте границы. Если фан по-прежнему хочет общаться, уместна только обычная беседа о его делах.",
  followUp: "На прошлый вопрос фан не ответил. Выберите новый повод из его рассказа. Не повторяйте вопрос и ничего не предлагайте.",
  checkIn: "Последний обмен завершился короткой реакцией. Обычная пауза прошла. Можно вернуться к личной теме, если она ещё актуальна.",
  fanPromise: "Фан сам обещал продолжить в следующий раз. Не требуйте обещанного. В срок сверки проверьте, появился ли новый повод для разговора.",
  reader: "Активность есть в подписке или покупках. Личного диалога в последнее время мало. Наблюдайте за новыми входящими.",
  complete: "После прошлого разбора общение уже продолжилось. Напоминать про старую тему не нужно.",
  stale: "В прошлый раз решили подождать. Проверьте контекст заново, прежде чем менять решение.",
  noTopic: "Проверьте историю и доступ к чату. Решите, уместно ли сейчас связаться с фаном.",
  reminder: "Фан назвал дату. Сверьте, о чём договорились, и что произошло с тех пор.",
  afterSupport: "За взнос уже поблагодарили, затем фан продолжил разговор. Вернитесь только к личной теме, без нового предложения.",
  missedReply: "Фан оставил сообщение больше недели назад. В личном чате нет нашего ответа. Перед ответом проверьте, осталась ли тема актуальной.",
  revisit: "Обычная пауза прошла. Проверьте, осталась ли в переписке тема, которую фан хотел продолжить.",
  teamDate: "Команда назначила проверку. Сверьте договорённость с последними сообщениями перед любым действием.",
};
export const subject: Record<NonNullable<Row["topic"]>, string> = {
  travel: "Поездка или прогулка", work: "Работа или учёба", hobby: "Досуг и увлечения", pet: "Питомцы",
  food: "Еда и готовка", plans: "Планы", project: "Личный проект",
};
export const cues: Record<NonNullable<Row["cue"]>, { title: string; next: string }> = {
  language: { title: "Урок языка", next: "Вспомнить, какое слово или фразу он учил, и узнать, хочет ли он выбрать следующую." },
  holidayMeal: { title: "За столом", next: "Он спрашивал про еду. Узнать, какое блюдо он любит готовить сам." },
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
  game: { title: "Игра фана", next: "Узнать, как ему игра, которую он выбрал в тот вечер." },
  holidayPlans: { title: "Планы на отдых", next: "Узнать, как идут сборы и чего он больше всего ждёт от отдыха." },
};

export const readyToWrite = (r: Row) => r.lane === "answer" || r.reconnect;
export const onPause = (r: Row) => r.lane === "hold" || r.lane === "wait";
export function resumeOn(r: Row) {
  if (!onPause(r) || r.nextCheck) return null;
  switch (r.reason) {
    case "queued": return "После задания";
    case "hold": return "Пауза команды";
    case "dispatch": return r.dispatch === "pending" ? "Исход неизвестен" : "После сверки отправки";
    case "confirmed": case "post": return "После проверки отправки";
    case "paused": case "boundary": return "До снятия ограничения";
    case "budget": case "space": case "withdrawn": return "Ждём инициативы фана";
    default: return "Ждём ответа фана";
  }
}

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
  reminder: "Сверить дату", afterSupport: "Личная тема", missedReply: "Без ответа", revisit: "Сверить тему",
  teamDate: "По плану команды",
};
export function teamContact(r: Row, mask: boolean) {
  const other = r.otherContact;
  const author = other ? other.author : r.author;
  const at = other?.at ?? r.lastOut;
  return { at, name: mask ? "Команда" : author || "Без подписи", page: mask ? null : other?.pageLabel };
}

// The clock starts at the latest of the first payment, the fan's turn and the team's contact.
// An older outgoing line is useful history but cannot count as outreach to a new payer.
export function startsWithPayment(r: Row) {
  const c = r.contact;
  if (c?.group !== "new" || c.attempts || r.partial || r.reason === "history") return false;
  const { lastIn, team, lastPaid } = timesOf(r);
  const start = millis(c.since);
  return start <= lastPaid && start > Math.max(lastIn, team);
}
const lastFromTeam = (r: Row) => !!r.otherContact || !!r.lastOut && (!r.lastIn || r.lastOut > r.lastIn);
export const teamWroteLast = (r: Row) => lastFromTeam(r) && !startsWithPayment(r);

export function action(r: Row) {
  if (r.access) return accessTitle[r.access.issue];
  const c = r.contact;
  if (c?.stage === "waiting") {
    if (startsWithPayment(r)) return titles.paid;
    if (lastFromTeam(r)) return "Уже писали";
    return "Пока рано";
  }
  if (r.reason === "history") return titles.history;
  if (c?.stage === "priority") return "В приоритете";
  if (c?.stage === "watch") return "На заметку";
  if (c?.stage === "backlog") return "Проверить · 90+ д";
  if (c && (r.reason === "noTopic" || r.reason === "rhythm" || r.reason === "oldTurn")) return "Срок подошёл";
  if (r.lane === "check" && r.fundraiser?.similarTask) return "Сверить отправку";
  if (r.reconnect) return "Пора написать";
  if (r.reason === "teamDate") return onPause(r) ? "Назначено" : "Пора проверить";
  if (r.reminder) return onPause(r) ? "Ждём дату" : "Сверить дату";
  if (r.lane === "check" && r.reason === "repeat") return "Сверить отклик";
  if (r.lane === "return") return r.verifiedTopic ? "Вернуть" : "Сверить тему";
  if (r.lane === "personal") return r.verifiedTopic ? "Личное" : "Проверить тему";
  if (r.lane === "answer") return "Ответить";
  if (r.lane === "check" && r.dispatch !== "none" && r.dispatch !== "post") return "Сверить чат";
  if (r.lane === "check" && r.reason === "reaction" && !r.contact) return titles.reaction;
  if (r.lane === "check" && ["reaction", "social", "closed", "question"].includes(r.reason)) return "Сверить тему";
  return titles[r.reason];
}
// Every row of a list counts from the same moment: it is parsed once.
let lastAsOf = { text: "", at: Number.NaN };
export function elapsed(asOf: string, value: string | null) {
  if (!value) return "—";
  if (asOf !== lastAsOf.text) lastAsOf = { text: asOf, at: Date.parse(asOf) };
  const minutes = Math.max(0, Math.floor((lastAsOf.at - Date.parse(value)) / 60_000));
  if (minutes < 1) return "сейчас";
  if (minutes < 60) return minutes + " мин";
  if (minutes < 1440) return Math.floor(minutes / 60) + " ч";
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor(minutes / 60) % 24;
  return days + " д" + (days < 7 && hours ? " " + hours + " ч" : "");
}

export const sortLabels = {
  priority: "По приоритету", rank: "Место в Spenders", gross: "За всё время", gap: "Дольше молчат",
  team: "Команда давно не писала",
  active: "Дни общения", spend30: "Траты за 30 дней", due: "Ближайшая проверка", author: "Писал я",
  last: "Недавно писали", seen: "Недавно заходили", paid: "Последние оплаты", tip: "Последние чаевые",
};
export type Sort = keyof typeof sortLabels;
export function compare(key: Sort, reverse = false) {
  const direction = reverse ? -1 : 1;
  return (a: Row, b: Row) => {
    if (key === "gap" && a.lastIn !== b.lastIn) return (timesOf(a).lastIn || Infinity) - (timesOf(b).lastIn || Infinity);
    if (key === "team") {
      const first = timesOf(a).team, second = timesOf(b).team;
      // Unknown is not proof of a long silence. Keep it last in either direction.
      if (first !== second) return !first ? 1 : !second ? -1 : direction * (first - second);
    }
    if (key === "rank" && a.rank !== b.rank) return (a.rank ?? Infinity) - (b.rank ?? Infinity);
    if (key === "seen") {
      const first = timesOf(a).seenAt, second = timesOf(b).seenAt;
      return reverse && first && second ? first - second : second - first;
    }
    if (key === "tip") return timesOf(b).lastTip - timesOf(a).lastTip;
    if (key === "last") return timesOf(b).lastIn - timesOf(a).lastIn;
    if (key === "paid") return timesOf(b).lastPaid - timesOf(a).lastPaid;
    if (key === "active") return b.metrics.active28 - a.metrics.active28;
    if (key === "spend30") return direction * (b.metrics.spend30Mills - a.metrics.spend30Mills);
    if (key === "due" && a.nextCheck !== b.nextCheck) return (timesOf(a).nextCheck || Infinity) - (timesOf(b).nextCheck || Infinity);
    if (key === "author") return timesOf(b).lastByMe - timesOf(a).lastByMe;
    if (key === "priority") return comparePulsePriority(a, b);
    return direction * (b.grossMills - a.grossMills) || a.member - b.member;
  };
}

/** The queues of the page, from one walk over its rows (`rows` keeps its order in each; «На смену» goes by priority). */
export function collections(rows: Row[], asOf: string) {
  const now = millis(asOf);
  const tipsFrom = now - 7 * 86_400_000;
  const due = now + 2 * 86_400_000;
  const group = (label: string) => ({ label, rows: [] as Row[] });
  const g = {
    shift: group("На смену"),
    reconnect: group("Пора написать"),
    risk: group("По сроку"),
    answer: group("Ответить"),
    return: group("Вернуть"),
    personal: group("Личное"),
    check: group("Проверить"),
    all: group("Все видимые"),
    soon: group("На подходе"),
    whales: group("Киты от $600"),
    whaleRisk: group("Киты в риске"),
    afterGoal: group("Киты после сбора"),
    cohort: group("Исходная группа"),
    reviewed: group("Ручной разбор"),
    important: group("От $250"),
    written: group("Я писал лично за 30 дней"),
    planned: group("Даты команды"),
    upcoming: group("Проверка за 48 ч"),
    returns: group("Вернулись за 48 ч"),
    guard: group("Ограничения"),
    sent: group("Отправки"),
    tips: group("Чаевые за 7 дней"),
    tasks: group("С заданием"),
    mine: group("Мои задания"),
    pause: group("Пауза"),
    later: group("Отложены"),
    seen: group("Просмотрено"),
    access: group("Сверить доступ"),
    channel: group("Чат недоступен"),
    other: group("Вне доступа"),
    archive: group("Архив"),
  };
  for (const r of rows) {
    if (r.review?.checkpoint) {
      g.cohort.rows.push(r);
      if (r.review.checkpoint.outcome) g.reviewed.rows.push(r);
    }
    if (r.account === "legacy") g.archive.rows.push(r);
    if (pulseAccessPending(r)) g.access.rows.push(r);
    if (!visible(r)) {
      if (r.account !== "legacy") g.other.rows.push(r);
      continue;
    }
    g.all.rows.push(r);
    if (r.reason === "access") g.channel.rows.push(r);
    const radar = inRadar(r);
    if (pulseOnShift(r, now)) g.shift.rows.push(r);
    if (r.reconnect) g.reconnect.rows.push(r);
    if (radar) g.risk.rows.push(r);
    if (r.lane === "answer" || r.lane === "return" || r.lane === "personal" || r.lane === "check") g[r.lane].rows.push(r);
    else if (onPause(r)) g.pause.rows.push(r);
    if (!r.reconnect && (r.lane === "return" || r.lane === "personal")) g.check.rows.push(r);
    if (r.signal === "soon") g.soon.rows.push(r);
    if (whale(r)) {
      g.whales.rows.push(r);
      if (radar) g.whaleRisk.rows.push(r);
      if (r.hasChat && r.signal !== "missing" && r.fundraiser?.afterDialogue) g.afterGoal.rows.push(r);
    }
    if (r.important) g.important.rows.push(r);
    if (r.lastByMe) g.written.rows.push(r);
    if (r.teamDate?.schedule) g.planned.rows.push(r);
    const { nextCheck, lastTip } = timesOf(r);
    if (nextCheck > now && nextCheck <= due) g.upcoming.rows.push(r);
    if (r.recentReturn) g.returns.rows.push(r);
    if (r.caution || r.reason === "boundary" || r.reason === "chargeback") g.guard.rows.push(r);
    if (r.dispatch !== "none") g.sent.rows.push(r);
    if (r.lastTip && lastTip >= tipsFrom) g.tips.rows.push(r);
    if (r.queue) g.tasks.rows.push(r);
    if (r.queue?.mine) g.mine.rows.push(r);
  }
  g.shift.rows.sort(compare("priority"));
  return g;
}
export type Collections = ReturnType<typeof collections>;
export type Collection = keyof Collections;

/** The same queues with the marks of this tab: a marked fan leaves «На смену» for the group of the mark. */
export function marked(groups: Collections, marks: Marks): Collections {
  if (marks.size === 0) return groups;
  const under = (mark: Mark) => ({ ...groups[mark], rows: groups.all.rows.filter((r) => marks.get(markKey(r)) === mark) });
  return {
    ...groups,
    shift: { ...groups.shift, rows: groups.shift.rows.filter((r) => !marks.has(markKey(r))) },
    later: under("later"),
    seen: under("seen"),
  };
}
