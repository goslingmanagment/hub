import type { FanSourceAnalysis } from "@agency_hub_core/contracts";
import type { ArchivedLine } from "@agency_hub_core/db";

type Review = FanSourceAnalysis;
type Line = ArchivedLine;
type Facts = {
  status: string | null;
  started: string | null;
  closed: string | null;
  before: number;
  archiveBehind: boolean;
  paid: boolean;
  conversation: Line[];
};

const question = /[?？]|\b(?:how much|how long|what(?:'s| is) the price|can (?:i|you)|could (?:i|you)|where (?:do|are)|do you (?:have|offer)|please (?:send|show))\b|(?<![\p{L}\p{M}\p{N}_])(?:сколько|можно ли|можешь|подскажи|покажешь|какая цена)(?![\p{L}\p{M}\p{N}_])/iu;
const choice = /\b(?:what(?:'s| is)? your fav(?:ou?rite)?|which (?:one|set) (?:should|would|do|is)|(?:you|please) (?:choose|recommend|pick)|help me (?:choose|pick)|any recommendations?)\b|(?<![\p{L}\p{M}\p{N}_])(?:что (?:посоветуешь|выбрать)|помоги выбрать|какой лучше)(?![\p{L}\p{M}\p{N}_])/iu;
const handoff = /\b(?:(?:deliver|send|bring|hand|give|pick up|meet)\b.{0,50}\bin person|(?:send|give) me (?:your|the) (?:home |shipping )?address|meet (?:in real life|offline|irl))\b|(?<![\p{L}\p{M}\p{N}_])(?:встретимся лично|лично передать|дай (?:свой )?адрес)(?![\p{L}\p{M}\p{N}_])/iu;
const session = /\b(?:do you (?:do|offer) (?:a )?(?:private |video )?(?:live|calls?|sessions?)|(?:book|schedule|pay for|arrange) (?:a |the )?(?:live |video |private )?(?:call|session)|(?:live|video|private) (?:call|session))\b|(?<![\p{L}\p{M}\p{N}_])(?:видеозвонок|личный созвон)(?![\p{L}\p{M}\p{N}_])/iu;
const greeting = /^(?:hi+|he+y+|hello+|hiya|good (?:morning|evening)|привет\p{L}*|здравствуй(?:те)?|добрый (?:день|вечер))(?:\s+[\p{L}'-]+){0,3}[\p{P}\p{S}\p{M}\s]*$/iu;
const goodbye = /\b(?:never mind|nevermind|no need to (?:answer|reply)|i(?:'ll|ll| will) stop bothering|forget it|good ?night|bye)\b|(?<![\p{L}\p{M}\p{N}_])(?:отбой|передумал|спокойной ночи|не нужно отвечать)(?![\p{L}\p{M}\p{N}_])/iu;
const optOut = /\b(?:stop (?:messaging|texting|sending|contacting)|(?:do not|don'?t) (?:message|text|contact|write to|dm) me|leave me alone|unsubscribe me)\b|(?<![\p{L}\p{M}\p{N}_])(?:не (?:пиши(?:те)?|надо (?:мне )?писать)|перестань(?:те)? (?:мне )?писать|оставь(?:те)? меня в покое)(?![\p{L}\p{M}\p{N}_])/iu;
const trust = /\b(?:who (?:is|am i) (?:really )?(?:replying|talking to)|are you (?:a |an )?(?:bot|agency|manager)|managing your chats|is (?:it|this) (?:really )?you|your (?:agency|manager) (?:texts?|writes?|replies))\b|(?<![\p{L}\p{M}\p{N}_])(?:ты бот|кто (?:мне )?отвечает|тут менеджер|ты сама пишешь)(?![\p{L}\p{M}\p{N}_])/iu;

type ContactLine = Pick<Line, "kind" | "text" | "tipText">;

function content(m: ContactLine) {
  return [m.text, m.tipText].map((s) => s.slice(0, 2000).replace(/<[^>]{1,120}>/gu, " ")).join(" ")
    .replace(/[’‘]/gu, "'").replace(/\s+/gu, " ").trim();
}

// Remove only a quoted question about the other speaker's words, or the fan's own
// promise to stop. A separate refusal in the same line still applies.
function asksToStop(m: ContactLine) {
  const request = content(m)
    .replace(/\b(?:was that you saying|did you say|are you saying)\s*['"“]leave me alone[^'"”?!]{0,80}['"”]\s*[?？]/giu, " ")
    .replace(/\bi(?:'ll|ll| will| should| can| need to| have to| am going to)\s+stop (?:messaging|texting|sending|contacting)\b/giu, " ");
  return optOut.test(request);
}

/** A prior stop request still matters after a renewal, even with a saved editorial review. */
export function contactBoundary(history: readonly ContactLine[], conversation: readonly ContactLine[]) {
  if (history.some((m) => m.kind === "fan" && asksToStop(m))) return "opt_out";
  const lastFan = conversation.findLast((m) => m.kind === "fan");
  if (lastFan && (trust.test(content(lastFan)) || (goodbye.test(content(lastFan)) && !question.test(content(lastFan))))) return "end";
  return null;
}

function review(group: Review["group"], rank: number, title: string, reason: string, action: string,
  ...references: [Line, string][]): Review {
  const evidence = references.map(([m, label]) => ({ ref: m.ref, label }));
  return { group, rank, title, reason, action, evidence };
}

/**
 * A conservative reading of Hub's current subscription period when no editorial review still fits.
 * The queue names things to check, never a missed sale or a verdict on a chatter. Do not copy
 * transcript bodies into the list. A thread can end with several incoming lines after one reply.
 */
export function automaticReview({ status, started, closed, before, archiveBehind, paid, conversation }: Facts): Review {
  if (closed) return review("end", 0, "Период подписки завершён", "Сведения относятся к последнему периоду подписки.", "Не ставить в очередь на ответ.");
  if (status && ["unavailable", "restricted", "blocked", "gone"].includes(status)) {
    return review("tech", 0, "Доступ к чату ограничен", "По последней проверке отправка недоступна.", "Не писать, пока доступ не подтверждён.");
  }
  if (archiveBehind) return review("tech", 0, "В чате есть более новое сообщение",
    "Оно ещё не попало в архив. Последний автор и счётчики могут измениться.", "Дождаться обновления переписки.");
  if (!started) return review("unknown", 0, "Начало подписки неизвестно",
    "В Hub нет даты для этой ссылки. Нельзя отделить предыдущую переписку.", "Сверить источник и период.");
  const last = conversation.at(-1);
  if (!last) return review("first", 0, before ? "Переписка была до подписки" : "Первого контакта пока не видно",
    before ? "В архиве есть ранняя история. За новый период личных реплик пока не видно." : "После подписки в архиве нет личных реплик. Рассылки не учитываются.",
    before ? "Перед первым контактом посмотреть предыдущую переписку." : "Проверить начало подписки и доступность чата.");
  const incoming = conversation.filter((m) => m.kind === "fan");
  const fromFan = incoming.at(-1);
  if (!fromFan) {
    const single = conversation.length === 1;
    return review("quiet", 0, single && last.kind === "hi" ? "Только приветствие" : "Фан пока не ответил",
      single ? "В этом периоде видно одно исходящее и ни одного входящего." : "Уже писали несколько раз подряд. Входящих за период не видно.",
      "Не дублировать сообщение.", [last, single ? "Первое сообщение" : "Последнее исходящее"]);
  }

  const refusal = incoming.findLast(asksToStop);
  if (refusal) return review("rest", 0, "Просил не писать", "В этом периоде есть просьба прекратить контакт.",
    "Не инициировать переписку. Если фан вернулся сам, проверить контекст.", [refusal, "Просьба фана"]);

  // A reply alone does not settle a delivery boundary or a paid-session question. Surface only a
  // recent, concrete request; never infer that a particular transaction paid for it.
  const recent = conversation.slice(-12).filter((m) => m.kind === "fan");
  const delivery = recent.findLast((m) => handoff.test(content(m)));
  if (delivery) return review("lead", 9, "Личная встреча или доставка",
    "Фан упомянул личную передачу или адрес. Проверьте контекст и границы общения.",
    "Передать тимлиду. Не сообщать адрес и не договариваться о встрече.", [delivery, "Реплика фана"]);
  if (last.kind === "fan" && goodbye.test(content(last)) && !question.test(content(last))) {
    return review("rest", 0, "Фан завершил разговор", "В последней реплике нет нового вопроса.",
      "Не возобновлять разговор без повода.", [last, "Конец диалога"]);
  }
  const sent = conversation.slice(conversation.indexOf(fromFan) + 1);
  const priced = sent.some((m) => (m.priceMills ?? 0) > 0);
  const terms = paid && !priced && recent.findLast((m) => session.test(content(m)) && question.test(content(m)));
  if (terms) return review("check", 10, "Проверить условия сессии",
    "Фан спрашивал о формате. За период есть оплата, её связь с запросом неизвестна.",
    "Сверить договорённость и назначение платежа.", [terms, "Вопрос о формате"],
    ...(last === terms ? [] : [[last, "Последняя реплика"] as [Line, string]]));

  if (last.kind !== "fan") {
    return review("rest", 0, priced ? "Отправили платное сообщение" : "Последнее сообщение от нас",
      priced ? "После входящего отправили предложение. Само сообщение не подтверждает покупку."
        : sent.length > 1 ? "После последней реплики фана писали несколько раз." : "После реплики фана есть личное исходящее.",
      "Дождаться реакции. Не повторять сообщение.", [fromFan, "Последнее от фана"], [last, "Последнее от нас"]);
  }

  const waiting = conversation.slice(conversation.findLastIndex((m) => m.kind !== "fan") + 1);
  const doubt = waiting.findLast((m) => trust.test(content(m)));
  if (doubt) return review("check", 0, "Сомневается, кто отвечает",
    "Вопрос касается того, кто ведёт переписку.", "Если продолжит разговор, честно ответить, кто ведёт чат.",
    [doubt, "Вопрос об авторе"]);
  const tip = waiting.findLast((m) => (m.tipMills ?? 0) > 0 && !!content(m));
  if (tip) return review("check", 10, "Сообщение с чаевыми",
    "После сообщения с чаевыми в архиве нет личного ответа.", "Прочитать подпись к чаевым и сверить договорённость.",
    [tip, "Сообщение с чаевыми"]);
  const pick = waiting.findLast((m) => choice.test(content(m)));
  if (pick) return review("reply", 12, "Просьба помочь с выбором",
    "Фан просит рекомендацию. В архиве после этого нет личного ответа.", "Уточнить, между какими вариантами он выбирает.",
    [pick, "Просьба фана"]);
  const ask = waiting.findLast((m) => question.test(content(m)));
  if (ask) return review("reply", paid ? 11 : 12, "Вопрос без личного ответа",
    "После вопроса фана в архиве не видно личного исходящего.", "Проверить вопрос в контексте беседы.",
    [ask, "Вопрос фана"], ...(last === ask ? [] : [[last, "Последнее от фана"] as [Line, string]]));
  if (waiting.length === conversation.length && greeting.test(content(last))) {
    return review("reply", 14, "Фан поздоровался первым", "Личного ответа в текущем периоде пока нет.",
      "Проверить приветствие и доступность чата.", [last, "Приветствие фана"]);
  }
  if (waiting.length === conversation.length && /[\p{L}\p{N}]/u.test(content(last))) {
    return review("check", 16, "Фан написал первым", "В архиве нет личного исходящего после подписки.",
      "Прочитать первое обращение и решить, нужен ли ответ.", [last, "Последнее от фана"]);
  }
  return review("rest", 0, "Фан писал последним", "Явного вопроса в последних репликах не видно.",
    "Дождаться нового обращения.", [last, "Последнее от фана"]);
}
