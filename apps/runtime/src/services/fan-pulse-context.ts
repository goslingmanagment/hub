import type { FanPulseRow } from "@agency_hub_core/contracts";
import type { PulseEvent } from "@agency_hub_core/db";
import { contactBoundary } from "./fan-source-review.ts";
import { DAY, HOUR } from "./fan-pulse-metrics.ts";
import type { PulseAssessment } from "./fan-pulse-review.ts";

const normalize = (s: string) => s.slice(0, 2000).replace(/<[^>]{1,120}>/gu, " ").replace(/[’‘]/gu, "'").replace(/\s+/gu, " ").trim();
const plain = (s: string) => s.toLowerCase().replace(/[\p{P}\p{S}\p{M}]/gu, " ").replace(/\s+/gu, " ").trim();
const prompt = /\b(?:tell me (?:more|what|how|when|about|if|which|your)|let me know|what (?:about|do|is|are|would)|how (?:about|are|did|was)|where (?:do|are|can)|when (?:is|are|can|will)|(?:can|could|would) (?:you|i)|do you (?:have|offer|think|want)|please (?:send|show|tell)|i (?:was )?(?:wonder|wondering) if)\b|(?:^|\s)(?:скажи|расскажи|подскажи|как (?:у тебя|дела|прош[ёе]л)|можно ли|когда будешь|сколько стоит)(?!\p{L})/iu;
const close = /\b(?:good ?night|sweet dreams|sleep well|bye|night night|no need to (?:answer|reply)|never ?mind)\b|(?:^|\s)(?:спокойной ночи|я спать|сладких снов|доброй ночи|до завтра|не нужно отвечать)(?!\p{L})/iu;
const reaction = /^(?:(?:well|h+m+|oh|aha|ah|haha+|ye+a+h?) )*(?:yep|yeah|yes|no|nope|nah|ok(?:ay)?|k|sure|of course|i (?:know|did|am|told (?:you|u))|i am i admit it|indeed|exactly|fair enough|lol|lmao|wow|mmm+|(?:ha){1,}|(?:he){2,}|got it|thx|ty|thanks?(?: you)?|thank you(?: \p{L}+)?|да|ага|неа|нет|ясно|ок|хорошо|ладно|спасибо|понял|ахаха+)$/iu;
const space = /\b(?:(?:need|give me) (?:some |a little )?(?:time|space)(?: to (?:think|tell|process|myself|decide))?|(?:i'll|ill|i will) (?:answer|reach out|write|text you|message you|reply) (?:you )?(?:when|(?:a little )?later|once)|not ready to talk|rather not (?:say|talk)|please wait|leave it to me)\b|(?:дай(?:те)? мне время|мне нужно время|сам (?:напишу|отвечу)|пока не готов общаться)/iu;
const budget = /\b(?:can'?t (?:afford|spend|buy|pay)|(?:no|out of|short on|not enough) (?:more )?(?:cash|money|funds)|spent (?:all|too much|enough|my (?:limit|budget))|(?:limit|limiting|cut back on) (?:my )?spending|over (?:my )?budget|(?:i'm|im|i am) broke|wait (?:for|until|till) (?:my )?(?:payday|paycheck)|too expensive)\b|(?:нет денег|не могу (?:покупать|платить|позволить)|слишком дорого|до зарплаты|денег нет)/iu;
const permission = /\b(?:source material|(?:ai|artificial intelligence) (?:creator|model|character|training)|deepfake|train (?:a |an |my )?(?:model|ai)|commercial use|rights? to (?:use|publish)|(?:use|repost|reuse|publish|share) (?:some of |any of |a few of )?your (?:videos?|images?|photos?|content|likeness))\b|(?:для обучения|использовать (?:твои|ваши) (?:видео|фото)|нейросет)/iu;
const complaint = /\b(?:(?:not|wasn'?t|isn'?t) (?:like )?(?:what |as )?i (?:expected|asked|ordered|paid|wanted)|(?:not|never|didn'?t) (?:get|receive|got|received) (?:what|my|the)|disappointed|refund|charged twice|rip ?off|scamm?ed|still waiting for (?:my|the))\b|(?:не то что (?:я )?(?:заказывал|просил)|верни(?:те)? деньги|так и не получил)/iu;
const refuses = /\b(?:(?:i )?(?:can'?t|cannot|won'?t|don'?t) (?:do|offer|share|meet|give|send|make)|not something i (?:can|will|do)|not comfortable|only (?:here|on this (?:site|platform))|out of (?:the )?question|off limits|against the rules)\b|(?:я не (?:могу|делаю|готова)|только на (?:сайте|площадке))/iu;
const escalates = /\b(?:no amount of money|not even for|(?:meet|see you) (?:in person|irl)|how much (?:to|for you to) (?:meet|come over|visit)|(?:give|send) me your (?:address|number))\b|(?:ни за какие деньги|даже за деньги|встретимся лично)/iu;
const withdrawn = /\b(?:never ?mind|forget it|no need to (?:answer|reply)|(?:the )?subject is closed|put it behind us)\b|(?:отбой|не нужно отвечать|тема закрыта)/iu;
const personalReply = /\b(?:i (?:really )?miss(?:ed)? (?:you|u)|been (?:a while|a long time)|hope you(?:'re| are) (?:good|ok|well))\b|(?:скучаю|соскучился|давно не общались)/iu;
const promise = /\b(?:i(?:'ll| will|ll) (?:send|check|ask|find out|look into|let you know|get back to you|tell you tomorrow)|(?:talk|text you|see you) tomorrow|as i promised)\b|(?:завтра (?:напишу|расскажу|пришлю)|узнаю и (?:напишу|скажу)|обещаю (?:прислать|узнать))/iu;
const nextTime = /\bnext time (?:we (?:talk|chat|speak) )?i(?:'ll| will|ll) (?:give|send|tell|show|share)\b|(?:в следующий раз|при следующем разговоре) (?:я )?(?:расскажу|покажу|пришлю)/iu;
const offer = /\b(?:(?:go |should |can )?(?:unlock|buy|purchase|watch|check out) (?:the |my |that |this |it)|(?:offer|discount|unlock|price) (?:for|is)|send (?:me )?(?:a )?tip|waiting for your feedback|tip (?:goal|menu)|for just \$|pay (?:me|for)|just \$\d+|special offer)\b|(?:купить|разблокируй|скидк[аи]|пришли типс)/iu;
const thanks = /\b(?:thank(?:s+| ?you+| u+)|thx|tysm|appreciate (?:your|the|it|that)|grazie|merci|danke)\b|(?:спасиб|благодар)/iu;
const support = /\b(?:tips?|support|generosity|donation|contribution|gift|present|helping|generous)\b|(?:поддерж|подарок|чаевые|типс|взнос)/iu;
const oldSubject = /\b(?:seems? (?:to be )?fading|losing interest|interest (?:is |might be )?(?:decreasing|fading)|if you (?:ever )?(?:feel like|want to) tell me|(?:nothing|not) (?:else )?to add)\b|(?:нет настроения|пропадает интерес)/iu;
const subjects: [NonNullable<FanPulseRow["topic"]>, RegExp][] = [
  ["pet", /\b(?:cat|dog|pet|kitten|puppy|pets)\b|(?:собак|кот[аё])/iu],
  ["travel", /\b(?:trip|travel|flight|airport|vacation|hotel|hiking|walk|abroad|(?:few|couple of|\d+) days? (?:in|abroad))\b|(?:поездк|отпуск|прогулк)/iu],
  ["project", /\b(?:project|finally finished|new place|moved in|launch|renovation)\b|(?:проект|ремонт|переезд)/iu],
  ["work", /\b(?:work|job|office|shift|meeting|study|exam|school)\b|(?:работ|экзамен|смен[аеу])/iu],
  ["hobby", /\b(?:sports?|game|guitar|concert|song|music|book|movie|film|series|tv show|match|gym|training|drone|hobby)\b|(?:фильм|музык|игр[аыу]|книг)/iu],
  ["food", /\b(?:baking|bread|coffee|dinner|cook(?:ing)?|breakfast|lunch|restaurant|pizza|bakery)\b|(?:пицц|ужин|обед|завтрак)/iu],
  ["plans", /\b(?:plans?|weekend|tomorrow|birthday|party|holiday)\b|(?:выходн|завтра|план[ыа])/iu],
];

/** The contact view uses the same vocabulary, before any priority or eligibility rules. */
export const contactPatterns = { subjects, budget, permission, complaint, escalates, prompt, close, reaction, withdrawn, offer };
const words = (e: PulseEvent) => normalize(e[10] ?? "");
// A bare "how much" in the middle of a compliment is not a request.
const amountOrDuration = /(?:^|[.!?:,]\s*|\b(?:so|also|and|but|btw|hey|wondering|curious) )how (?:much|long)\b|\bhow (?:much|long) (?:is|are|do|does|did|would|will|can|for|until|till)\b/iu;
const asks = (e: PulseEvent) => e[3] || prompt.test(words(e)) || amountOrDuration.test(words(e));

// Disambiguate only after the fan comes back with words. Leave the rest of the line
// and all other lines intact so a separate request to stop still wins.
function boundaryWords(e: PulseEvent, lastWords: number) {
  const text = words(e);
  if (lastWords - e[0] < 12 * HOUR || /\b(?:never (?:text|message|contact|write|dm)|n?ever again|anymore|for good)\b/iu.test(text)) return text;
  return text
    .replace(/\b(?:she|he|they) (?:needed|had) to stop (?:texting|messaging|contacting) me\b/giu, " ")
    .replace(/\bso (?:that )?(?:she|he|they)(?: will| would|'ll|'d) leave me alone\b/giu, " ")
    .replace(/^(?:and|but|how come) you don'?t (?:text|message|dm) me\s*[?？]/iu, " ")
    .replace(/^(?:then |you )?(?:better|should) stop (?:texting|messaging) and (?:go to (?:sleep|bed)|get some (?:sleep|rest))\b/iu, " ");
}

// A farewell is about this turn, not a standing request never to contact the person.
const farewell = /\b(?:this (?:is|will be) (?:the )?last message you(?:'ll| will)? (?:ever )?(?:receive|get) from me|you (?:will never|won't) hear from me again)[\s\p{P}\p{S}\p{M}]*$/iu;
const priceLimit = /\b(?:(?:do not|don'?t) have (?:the |that |a )?(?:type of |kind of )?budget for|nowhere near (?:doing (?:anything|that) in )?(?:that|this|your) (?:pay|price) range)\b/iu;
const shortThanks = /^(?:(?:ok(?:ay)?|no) )?(?:thanks|thank you)(?: (?:love|dear|honey|sweetie))?$/iu;
const shortAnswer = /^(?:(?:yes|yeah|yep|yup|sure|absolutely|of course)(?: please)?|please do|да|ага|давай|конечно)$/iu;

export function readContext(events: PulseEvent[], fallback: string[], incoming: number, outgoing: number, tip: number,
  now: number, saved: PulseAssessment) {
  const personal = events.filter((e) => e[1] === "in" || e[1] === "out");
  const allIn = personal.filter((e) => e[1] === "in");
  const fans = allIn.slice(-20);
  const allOut = personal.filter((e) => e[1] === "out");
  const team = allOut.slice(-20);
  const turn = fans.filter((e) => e[0] > outgoing);
  const sent = personal.filter((e) => e[1] === "out" && e[0] > incoming);
  const last = fans.at(-1);
  const text = last?.[10] != null ? words(last) : normalize(fallback.at(-1) ?? "");
  const lastWords = allIn.findLast((e) => /\p{L}/u.test(words(e).replace(/https?:\/\/\S+/giu, "")))?.[0] ?? 0;
  const fanLines = [...fallback, ...allIn.map((e) => boundaryWords(e, lastWords))].filter(Boolean).map((s) => ({ kind: "fan" as const, text: s, tipText: "" }));
  const teamText = team.at(-1) ? words(team.at(-1)!) : "";
  const ended = withdrawn.test(text) || farewell.test(text);
  const open = !ended && (turn.some(asks) || (incoming > outgoing && /[?？]/u.test(text)));
  // A sign-off can follow a question in the same turn. Preserve every opt-out and trust check.
  const lastLine = open ? text.replace(/\bgood ?night\b|спокойной ночи/giu, "") : text;
  const boundary = contactBoundary(fanLines, [{ kind: "fan", text: lastLine, tipText: "" }]);
  // Only point to the exact line that tripped the stop rule. A fallback excerpt has no reliable timestamp.
  const stop = boundary === "opt_out" ? allIn.findLast((event) =>
    contactBoundary([{ kind: "fan", text: boundaryWords(event, lastWords), tipText: "" }], []) === "opt_out") : undefined;
  const ending = !open && (close.test(text) || /\bi(?:'m| am) off to bed\b/iu.test(text));
  const simple = plain(text);
  // Only an adjacent exchange in the same session. A one-word answer can leave
  // the team with the turn, but says nothing about a purchase or permission to send.
  const prior = events.at(-2);
  const answeredQuestion = !open && turn.length === 1 && last !== undefined && events.at(-1) === last
    && prior?.[1] === "out" && prior[3] && !prior[4] && !prior[5] && !prior[6] && !prior[7]
    && incoming - outgoing < 6 * HOUR && !last[5] && !last[7] && shortAnswer.test(simple);
  const tiny = !open && (!!text && (!simple || reaction.test(simple.replace(/ (?:lol|haha+)$/u, "")) || shortThanks.test(simple))
    || !!last?.[7] && /^https?:\/\/\S+$/iu.test(text));
  const closed = ending || tiny;
  const questions = sent.filter(asks);
  const sessions = sent.filter(([at], i) => !i || at - sent[i - 1]![0] >= 6 * HOUR).length;
  const substantive = turn.some((e) => personalReply.test(words(e))) ||
    turn.reduce((n, e) => n + (e[7] ? 0 : plain(words(e)).length), 0) >= 80;
  const slot = saved?.facts;
  const sameFan = slot && slot.incoming === Math.floor(incoming / 1000);
  // A new campaign invalidates the old approval for outreach, but it cannot
  // lift a manual restriction on an otherwise unchanged conversation.
  const sameAfterCampaign = sameFan && slot.outgoing === Math.floor(outgoing / 1000)
    && events.some(([at, kind]) => kind === "fundraiser" && at > slot.at * 1000);
  const still = sameFan && (!saved?.review.changed || sameAfterCampaign);
  const held = still && slot.guarded;
  const lastFans = fans.slice(-4);
  const restricted = lastFans.some((e) => permission.test(words(e))) && (incoming > outgoing || held);
  const refusal = team.slice(-3).some((e) => refuses.test(words(e)));
  const dissatisfied = lastFans.some((e) => complaint.test(words(e))) && incoming >= now - 30 * DAY;
  const wantsSpace = space.test(text) || lastFans.some((e) => incoming - e[0] < 6 * HOUR && space.test(words(e)))
    || (sameFan && slot.scope === "space");
  const pressure = turn.some((e) => escalates.test(words(e))) || (refusal && turn.length > 0 && !closed && !wantsSpace);
  const quoted = sent.some((e) => /(?:\$\s*\d|\d+\s*(?:\$|usd\b|dollars?\b))/iu.test(words(e)));
  const budgetSince = fans.findLast((e) => (budget.test(words(e)) || priceLimit.test(words(e)) || quoted && /\btoo much\b/iu.test(words(e))) && e[0] >= now - 30 * DAY)?.[0];
  const waiting = sent.some((e) => promise.test(words(e))) && outgoing > now - 21 * DAY;
  const attachment = turn.some((e) => e[8] || e[6] && !e[10]?.trim());
  const caution: FanPulseRow["caution"] = restricted ? "approval" : pressure ? "consent"
    : dissatisfied ? "complaint" : wantsSpace ? "space" : budgetSince ? "budget" : attachment ? "attachment"
      : waiting ? "promise" : sameFan ? slot.caution : null;
  const replies = tip ? allOut.filter((e) => e[0] > tip && !e[4] && !e[5]) : [];
  const tipReplyAt = replies[0]?.[0] ?? 0;
  const acknowledgedAt = replies.find((e, i) => !!e[2] && thanks.test(words(e)) && e[0] - tip <= 2 * DAY
    && (support.test(words(e)) || i < 2 && e[0] - tip <= 10 * 60_000
      || i === 0 && e[0] - tip <= 6 * HOUR && !allIn.some((f) => f[0] > tip && f[0] < e[0])
      || slot?.ack === Math.floor(e[0] / 1000)))?.[0] ?? 0;
  const approaches = sent.filter(([at], i) => at !== acknowledgedAt &&
    (i === 0 ? at - incoming >= 2 * DAY : at - sent[i - 1]![0] >= DAY)).length;
  // Only surface a topic that can be traced to the fan's own words. A short last turn
  // often follows the substantive message by several bubbles.
  const source = fans.findLast((e) => e[0] > now - 14 * DAY && !e[7] && !e[5] && !asks(e)
    && !budget.test(words(e)) && subjects.some(([, match]) => match.test(words(e))));
  const topic = source ? subjects.find(([, match]) => match.test(words(source)))![0] : null;
  const reactionOnly = tiny && sent.length === 1 && !!sent[0]![2] && !sent[0]![4]
    && /^https?:\/\/(?:www\.)?(?:klipy\.com|giphy\.com|tenor\.com)\//iu.test(teamText);
  const social = !open && !closed && (still && slot.kind === "social" || /(?:\blol\b|\bhaha+\b|😂|😅|😉|😁)/iu.test(text));
  return {
    hardStop: boundary === "opt_out", stopAt: stop?.[0], sensitive: boundary === "end" && !ending || ended, ending, tiny, social, open, closed,
    approaches, substantive, answeredQuestion,
    held, reader: still && slot.intent === "reader", caution, acknowledged: !!acknowledgedAt, acknowledgedAt, tipReplyAt,
    topic, topicAt: source?.[0] ?? 0,
    fanPromise: nextTime.test(text) && !open, reactionOnly, thanked: thanks.test(teamText), sent, questions, sessions, refusal,
    offer: quoted || sent.some((e) => e[4] || offer.test(words(e))),
    leftOpen: oldSubject.test(teamText) || oldSubject.test(text) || withdrawn.test(teamText),
    ping: !!sent[0] && sent[0][0] >= incoming + 2 * DAY,
    unknown: incoming > 0 && incoming === outgoing || sent.some((e) => !e[2] || e[5] || e[6]),
  };
}
export type PulseContext = ReturnType<typeof readContext>;
