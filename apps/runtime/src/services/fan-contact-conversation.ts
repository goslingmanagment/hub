import type { ContactFragment, PulseChat } from "@agency_hub_core/db";
import {
  moscowDayOfMs, type ContactExchanges, type ContactLine, type ContactQuestion, type ContactSignal, type ContactTurn,
} from "@agency_hub_core/shared";
import { contactPatterns as patterns } from "./fan-pulse-context.ts";
import { DAY, HOUR } from "./fan-pulse-metrics.ts";

export const iso = (at: number) => new Date(at).toISOString();
export const normalize = (text: string) => text.replace(/<[^>]{1,120}>/gu, " ").replace(/[’‘]/gu, "'").replace(/\s+/gu, " ").trim();
export const toLine = ([ref, at, side, author, text, media, reply, priced = false]: ContactFragment) =>
  ({ ref, at, side, author, words: normalize(text), text, media, reply, priced });
export type Line = ReturnType<typeof toLine>;
export type Conversation = { all: Line[]; lines: Line[]; events: PulseChat["events"]; now: number };
export const excerpt = ({ ref, at, side, author, text, media }: Line): ContactLine => ({
  ref, at: iso(at), side, author, text: text.trim().replace(/\s+/gu, " "), media,
});

const withoutLinks = (s: string) => s.replace(/https?:\/\/\S+/giu, "").trim();
const hasWords = (l: Line) => /[\p{L}\d]/u.test(withoutLinks(l.words));
const hello = /^(?:hi+|he+y+|hello+|howdy|hiya+|good (?:morning|evening)|morning+|long time|i miss(?:ed)? (?:you|u)|it's been a while|hope you|just checking in|как ты|привет\p{L}*|доброе утро|я скучаю)(?!\p{L})/iu;
const checkingIn = /^(?:(?:just (?:saying |wanted to say |stopping by to say )?)?(?:a )?(?:quick |little )?(?:hello|hi)|просто (?:хотел |хотела )?поздороваться)(?!\p{L})/iu;
const greeting = (line: Line) => {
  const text = line.words.replace(/^[^\p{L}]+/u, "");
  return !line.reply && (hello.test(text) || checkingIn.test(text));
};
export function isQuestion(line: Line) {
  const clean = withoutLinks(line.words);
  if (/[?？]/u.test(clean)) return true;
  if (!patterns.prompt.test(clean)) return false;
  // Indirect speech and an invitation to get in touch later are not unanswered questions.
  if (/\b(?:tell me|let me know) (?:when(?:ever)? (?:you|u) (?:can|want|have|feel|need)|if (?:you|u) (?:ever )?(?:want|need|have|feel|would like))\b/iu.test(clean)) return false;
  return /(?:^|[.!,:…]\s*|\b(?:so|also|and|but|please|btw|then|hey) )(?:(?:tell|let) me|what |how |where |when |(?:can|could|would) (?:you|i)|do you |please |i (?:was )?wonder|скажи|расскажи|подскажи|как |можно ли|когда |сколько )/iu.test(clean);
}
function questionKind(l: Line): ContactQuestion {
  const offers = patterns.offer.test(l.words) && !/\b(?:like|love|prefer|want) to watch (?:lately|recently|in your free time)\b/iu.test(l.words);
  if (l.priced || offers ||
    /\b(?:(?:wanna|want to|like to|ready to) (?:see|watch|open|unlock|buy|order|get) (?:it|more|this|that|my|a|the|one|me|another|something)|(?:want|wanna) (?:the |a |my )?(?:full|video|custom|more)|how (?:much|many) (?:can|would) (?:you|u)|(?:offer|discount|unlock|tips?|payday|price|purchase))\b|[$€£]|хочешь (?:увидеть|посмотреть)|купишь/iu.test(l.words)) return "offer";
  if (/\b(?:did (?:you|u) (?:like|enjoy) (?:it|that|them|the (?:video|photos?))|(?:the|this|that) (?:video|clip) (?:was )?(?:enough|good)|feedback|what (?:did|do) (?:you|u) think of (?:it|them|that))\b|понравил(?:ось|ись|ся|ась)/iu.test(l.words)) return "feedback";
  if (/^(?:he+y+|hello|hi|ps+st)[, ]*(?:[\p{L}]{1,18})?[?？]+[^\p{L}]*$/iu.test(l.words)) return "moment";
  return /\b(?:(?:are |r )?(?:you|u) (?:there|here|around|awake|free|busy|online|ready)|right now|tonight|still up|did (?:you|u) (?:already )?(?:fall asleep|go to bed)|(?:how(?:'s| is| was)? (?:your|ur) day (?:going|been)|how was (?:your|ur) day)|what (?:are|r) (?:you|u) (?:doing|up to)|any plans for today)\b|ты (?:тут|здесь|на связи|спишь|занят)|чем занят/iu.test(l.words) ? "moment" : "personal";
}

export function lastRun(lines: Line[], side: "fan" | "us"): Line[] {
  const end = lines.findLastIndex((l) => l.side === side);
  let start = end;
  while (start > 0 && lines[start - 1]!.side === side) start--;
  return end < 0 ? [] : lines.slice(start, end + 1);
}

function turn(run: Line[], previous?: Line): ContactTurn {
  const last = run.at(-1)!;
  const questions = run.filter(isQuestion);
  const attachment = run.findLast((l) => l.media > 0);
  const words = run.findLast(hasWords);
  const resumes = run.filter((l, i) => l.at - ((i ? run[i - 1] : previous)?.at ?? l.at) >= DAY && !l.reply);
  const latest = resumes.at(-1);
  const hi = last.side === "fan" && run.findLast((l, i) => {
    if (!greeting(l) || last.at - l.at >= 6 * HOUR) return false;
    // A fan sometimes reopens the chat with a GIF immediately before saying hello.
    const first = i > 0 && !hasWords(run[i - 1]!) && l.at - run[i - 1]!.at < 10 * 60_000 ? i - 1 : i;
    const prior = first ? run[first - 1] : previous;
    if (!prior) return true;
    const after = run[first]!.at - prior.at;
    // A delayed review can begin with "hey" even though it continues the preceding exchange.
    if (after < DAY && prior.side === "us" && /\b(?:feedback|hear what|what you think|enjoy|how you like)\b|отзыв/iu.test(prior.words)
      && /\b(?:great|amazing|loved|enjoyed|wonderful|liked|thanks? for|thank you for)\b|понравил/iu.test(l.words)) return false;
    return after >= 6 * HOUR;
  });
  return {
    last: last.ref, since: iso(run[0]!.at), count: run.length, questions: questions.length,
    ...(questions.length && { question: questions.at(-1)!.ref }), ...(questions.length > 1 && { firstQuestion: questions[0]!.ref }),
    ...(attachment && { attachment: attachment.ref }), ...(words && words !== last && { words: words.ref }),
    ...(latest && { resumed: { at: iso(latest.at), times: resumes.length } }), ...(hi && { greeting: hi.ref }),
    media: run.reduce((n, l) => n + l.media, 0),
  };
}

const filler = new Set(("what when where which that they their then this those some know would could should about have having were your yours with " +
  "more want there here time today week weekend days hours been just feel think really very good like love baby babe thanks sorry other everything " +
  "doing going already again never first always question когда тебя если можно может всегда завтра здесь такой даже только тоже почему чтобы меня есть знаю ничего сегодня тебе очень сколько после время этом хорошо привет давно").split(" "));
export const terms = (words: string) => (withoutLinks(words).toLowerCase().match(/\p{L}{4,}/gu) ?? []).filter((v) => !filler.has(v));
function plausible(question: Line, answer: Line) {
  if (answer.reply || !hasWords(answer) || isQuestion(answer) || greeting(answer)) return false;
  if (/\b(?:to answer|answering) your question\b|отвечая на твой вопрос/iu.test(answer.words)) return true;
  const answerTerms = new Set(terms(answer.words));
  if (terms(question.words).some((term) => answerTerms.has(term))) return true;
  if (answer.at - question.at >= 6 * HOUR) return false;
  if (questionKind(question) === "offer" && /^(?:absolutely|for sure|yes please|of course|sure|definitely|конечно|да)[^\p{L}]*$/iu.test(answer.words)) return true;
  if (/^(?:do|did|can|will|are|have|is|was|would|could) /iu.test(question.words)
    && /^(?:yes|yeah|yep|sure|no|nah|nope)\b(?! (?:problem|worries|idea|pressure|thanks|time))/iu.test(answer.words)) return true;
  return /\b(?:how (?:many|much|long|old)|what (?:time|date|day)|when (?:are|is|will))\b|сколько|какого числа/iu.test(question.words)
    && /^(?:\d|tomorrow|tonight|this (?:evening|week)|next week|завтра|вечером)/iu.test(answer.words);
}

// Any explicit reply is stronger than proximity. Campaigns can be absent from the excerpts,
// so check the event stream too. No inference across a new conversation or another question.
export function interruption({ events }: Conversation, a: Line, b: Line) {
  return events.some(([at, kind, , , , pending]) => at >= a.at && at <= b.at && (pending || kind === "bulk" || kind === "fundraiser"));
}
function answerTo(question: Line, c: Conversation, gap: boolean): NonNullable<ContactSignal["asked"]> {
  const { lines, all } = c;
  const direct = lines.find((l) => l.side === "fan" && l.reply === question.ref && l.at >= question.at);
  const pair = { ref: question.ref, kind: questionKind(question) };
  if (direct) return { ...pair, match: "direct", reply: direct.ref };
  const after = all[all.indexOf(question) + 1];
  if (!after || after.side !== "fan") {
    const later = lines.some((l) => l.side === "fan" && l.at > question.at);
    return { ...pair, match: gap || later ? "unclear" : "none" };
  }
  const elapsed = after.at - question.at;
  if (gap || after.reply || elapsed > 14 * DAY || interruption(c, question, after)) return { ...pair, match: "unclear" };
  if (plausible(question, after)) return { ...pair, match: "likely", reply: after.ref };
  const nearby = elapsed < 6 * HOUR && !greeting(after) && !isQuestion(after) && hasWords(after);
  return { ...pair, match: "unclear", ...(nearby && { reply: after.ref }) };
}

// The last millisecond at age 90 days still counts. Even a non-personal line can interrupt a return.
const exchangeEnd = (at: number) => at + 90 * DAY + 1;

/** First line that will leave the exchange window in this chronological conversation. */
export function nextExchangeExpiry({ all, now }: Conversation): number {
  const first = all.find((line) => now < exchangeEnd(line.at));
  return first ? exchangeEnd(first.at) : Infinity;
}

/** A return is a two-way exchange, not a count of sends. All activity breaks the silence,
 * including mailings and tips without excerpts. A reply to an old quote is not a new start. */
function exchanges({ all, events, now }: Conversation): ContactExchanges {
  const counts = new Map<string, { us: number; fan: number }>();
  const result: ContactExchanges = { fanTexts: 0, days: 0, balanced: 0, returns: 0, afterQuestion: 0 };
  let us = false, fan = false, asked = false, last = 0, index = 0;
  let start: { line: Line; afterQuestion: boolean; refs: Set<string> } | undefined;
  for (const l of all) {
    if (exchangeEnd(l.at) <= now) continue;
    while (index < events.length && events[index]![0] < l.at) {
      const [at, kind, , , , pending] = events[index++]!;
      if (at > last && (pending || kind === "bulk" || kind === "fundraiser")) start = undefined;
      last = Math.max(last, at);
    }
    const quiet = l.at - last >= DAY;
    last = l.at;
    if (l.side !== "us" && l.side !== "fan") { start = undefined; continue; }
    const words = hasWords(l) && !l.priced;
    if (words) {
      if (l.side === "fan") result.fanTexts++;
      const day = moscowDayOfMs(l.at);
      const n = counts.get(day) ?? { us: 0, fan: 0 };
      n[l.side]++;
      counts.set(day, n);
    }
    if (l.side === "fan") {
      if (quiet && us && fan && words && !l.reply) start = { line: l, afterQuestion: asked, refs: new Set() };
      start?.refs.add(l.ref);
      fan ||= words;
      asked = false;
    } else {
      if (start && words && l.at - start.line.at < DAY && (!l.reply || start.refs.has(l.reply))) {
        result.returns++;
        if (start.afterQuestion) result.afterQuestion++;
        result.example = { ref: start.line.ref, reply: l.ref };
      }
      us ||= words;
      asked ||= isQuestion(l);
      start = undefined;
    }
  }
  for (const n of counts.values()) {
    if (n.us && n.fan) result.days++;
    if (n.us >= 2 && n.fan >= 2) result.balanced++;
  }
  return result;
}

function openPrompt(l: Line): ContactSignal["prompt"] {
  const s = l.words;
  if (isQuestion(l) || /\b(?:no need to|don'?t have to|no pressure|whenever you (?:feel like|want))\b/iu.test(s)) return;
  if (/\b(?:tell me more|i'm listening(?:, [\p{L}]+)?[^\p{L}]*$)|расскажи (?:мне )?(?:ещ[её]|подробнее)/iu.test(s) &&
    !/\b(?:don'?t|never|doesn'?t|can'?t|wish you would|asked (?:me|you) to) tell me more\b|не рассказывай/iu.test(s)) return { ref: l.ref, kind: "request" };
  if (/\b(?:waiting for your (?:review|feedback|reaction)|(?:waiting|want|wanna|love) to hear what (?:you|u) (?:thought|think)|tell me what you thought)\b|жду (?:твоего )?отзыва/iu.test(s)) return { ref: l.ref, kind: "feedback" };
  if (/\b(?:(?:you|u) (?:just |still |really )?(?:dis+a+p+e+a+r+\w*|vanished|went (?:so )?quiet|never replied|never answered|owe me an answer)|left me hanging|haven'?t heard (?:back )?from (?:you|u))\b|ты (?:пропал|молчишь|не ответил)/iu.test(s)) return { ref: l.ref, kind: "nudge" };
  if (/\b(?:i (?:still )?(?:wanna|want to|would like to|need to|am waiting to) (?:hear|know|find out) (?:you|what|if|when|who|whether|how|which)|waiting for (?:you to|your (?:reply|answer))|please (?:explain|reply|answer)|explain (?:it )?(?:please|to me|what|why))\b|жду (?:ответа|твоего ответа)|пожалуйста ответь/iu.test(s)) return { ref: l.ref, kind: "request" };
}

export function conversationSignals(c: Conversation, gap: boolean, keep: Set<string>): ContactSignal {
  const { lines, all, events } = c;
  const tail = lines.at(-1);
  const result: ContactSignal = {
    lines: [], attempts: 0, questions: 0, starts: [], nuances: [], latest: tail ? tail.side === "fan" ? "fan" : "us" : null,
    exchanges: exchanges(c),
  };
  const incoming = lastRun(lines, "fan"), outgoing = lastRun(lines, "us");
  for (const [run, side] of [[incoming, "fan"], [outgoing, "us"]] as const) {
    if (!run.length) continue;
    result[side] = turn(run, lines[lines.indexOf(run[0]!) - 1]);
    for (const l of run.slice(-3)) keep.add(l.ref);
  }
  const other = all.findLast((l) => l.side !== "us" && l.side !== "fan" && l.at >= (tail?.at ?? 0));
  if (other) result.other = other.ref;
  const fundraiser = all.findLast((l) => l.side === "fundraiser");
  if (fundraiser) result.fundraiser = fundraiser.ref;
  const lastFan = incoming.at(-1)?.at ?? 0;
  if (events.some((e) => e[5] && e[0] >= Math.min(lastFan, outgoing.at(-1)?.at ?? 0))) result.pending = true;
  if (result.latest === "us") {
    let previous = lastFan;
    const refs = new Set(incoming.map((l) => l.ref));
    for (const l of outgoing) {
      const elapsed = l.at - previous;
      const question = isQuestion(l);
      if ((elapsed >= 12 * HOUR || elapsed >= 6 * HOUR && question) && (!l.reply || !refs.has(l.reply))) {
        result.attempts++;
        result.starts.push(iso(l.at));
      }
      if (question) result.questions++;
      else {
        const prompt = openPrompt(l);
        if (prompt) result.prompt = prompt;
      }
      previous = l.at;
    }
    result.starts = result.starts.slice(-4);
  }
  for (const q of lines.filter((l) => l.side === "us" && isQuestion(l)).slice(-4).reverse()) {
    const pair = answerTo(q, c, gap);
    if (!result.asked) result.asked = pair;
    else (result.earlier ??= []).push({ ref: pair.ref, ...(pair.reply && { reply: pair.reply }) });
  }
  return result;
}

/** A nearby turn, never evidence by itself that an issue was settled. */
export function following(c: Conversation, line: Line, window = 2 * DAY): Line | undefined {
  const pos = c.lines.indexOf(line);
  if (pos < 0) return;
  for (let i = pos + 1; i < c.lines.length; i++) {
    const next = c.lines[i]!;
    if (next.at - line.at > window) return;
    if (next.side !== line.side) {
      if (next.reply === line.ref) return next;
      if (next.reply || interruption(c, line, next)) return;
      return next;
    }
  }
}

export function reaction(c: Conversation, line: Line) {
  const next = following(c, line);
  const response = next && following(c, next);
  return { ...(next && { next: next.ref }), ...(response && { response: response.ref }) };
}
