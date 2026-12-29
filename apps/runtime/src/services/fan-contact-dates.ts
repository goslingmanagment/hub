import { moscowDayOfMs, type ContactSignal, type ContactSource } from "@agency_hub_core/shared";
import { delicate } from "./fan-contact-context.ts";
import { iso, reaction, type Conversation, type Line } from "./fan-contact-conversation.ts";
import { contactPatterns as patterns } from "./fan-pulse-context.ts";
import { DAY, HOUR } from "./fan-pulse-metrics.ts";
import { contactRequest, dayOf } from "./fan-pulse-reminder.ts";

const months = "january february march april may june july august september october november december".split(" ");
const russian = "января февраля марта апреля мая июня июля августа сентября октября ноября декабря".split(" ");
const month = `(?:${[...months, ...months.map((s) => s.slice(0, 3)), "sept", ...russian].join("|")})`;
const ordinal = String.raw`\d{1,2}(?:st|nd|rd|th)?`;
const named = String.raw`(?:${month}\.? ${ordinal}|(?:the )?${ordinal} (?:of )?${month})`;
const numeric = String.raw`\d{1,2}[./-]\d{1,2}(?:[./-]\d{4})?`;
const birthday = new RegExp(String.raw`(?<!\p{L})(?:(?:my (?:\d{1,2}(?:st|nd|rd|th) )?(?:birth ?day|b-?day)|мой день рождения|у меня (?:день рождения|др))(?: (?:is|was|will be|falls|будет))?(?: (?:on|the))?[:, ]+(${named}|${numeric})|(${named}|${numeric})[, ]+(?:(?:is|was) )?my (?:birth ?day|b-?day)|(?:i (?:was |am )?born|i'm born|я родил(?:ся|ась))(?: (?:on|the))?[:, ]+(${named}|${numeric}))(?![\p{L}\d])`, "iu");
const weekday = "(?:sunday|monday|tuesday|wednesday|thursday|friday|saturday)";
const date = new RegExp(String.raw`(?<!\p{L})(?:${named}|this weekend|by the weekend|(?:by|on|for|before|until) (?:the )?(?:christmas(?: day| eve)?|new year(?:'s (?:day|eve))?)|tomorrow|(?:on|by|until|this) ${weekday}|на выходных|к выходным|завтра|до нового года|(?:в|во) (?:воскресенье|понедельник|вторник|среду|четверг|пятницу|субботу))(?![\p{L}\d])`, "iu");
const relative = /\b(?:(?:under|within|up to|in|about|around|give me) (?:under |about )?(?:\d{1,2}(?: to \d{1,2})?|a|one|two|three|four|five|seven|ten|a few|a couple of) (?:days?|weeks?)|after (?:the )?(?:holidays|new year)|this (?:week|year))\b|в этом году|на этой неделе|через \d+ (?:дня|дней|недел)/iu;
const approximate = /\b(?:around|about|approximately|roughly|until|or so|no sooner than)\b|примерно|ориентир/iu;
const earlier = /\b(?:last (?:week|month|year)|(?:used to|thought|previously|was wrong|had been|forgot|mistaken|not actually|got home|yesterday|already|ago|remember when|postpon\w*)|(?:was|were|went|had) (?:on|for|by|until|this))\b|вчера|в прошлом|думал|оказалось|раньше/iu;
const risky = /\b(?:maybe|might|if|hopefully|wish|likely|i think|probably|not sure|not (?:on|until|this|tomorrow)|could|would|depends?|next (?:week|month|year))\b|возможно|наверное|если|может быть/iu;
const plan = /\b(?:busy|away|trip|travell?ing|plans?|exam|holiday|leaving|visiting|work|concert|vacation|day off|working|flight|moving|meeting|party|out of town|going (?:to|back|out)|flying|heading|shift|tournament|celebrat(?:e|ing))\b|занят|уезжаю|экзамен|отпуск|работаю|лечу|улетаю|корпоратив|еду |вылет/iu;
const own = /\b(?:i|my|we|our)\b|(?:^| )(?:я|у меня|мы|мне|мои?|мой|нам)(?!\p{L})/iu;
const avoid = /https?:\/\/|[$€£?？]|\b(?:money|cash|naked|porn|nudes?|tips?|custom|pay(?:ing|day)?|salary|fuck\w*|donate|fundraiser|price|contribute|spend|buy|offer|orders?|video|photos?|shoot|film|content|subscription|sexting|unlock|masturbate|sexy|sex|birthday|your (?:work|exam|party|family|trip)|work on (?:that|it)|work out|your plans|plans for you|someone else)\b|деньги|оплат/iu;
const withdrawn = /\b(?:cancel\w*|changed (?:my|our) (?:mind|plans)|change of plans|postpon\w+|(?:not|no longer) (?:going|doing|travell?ing|happening)|nevermind|was wrong)\b|передумал|отмен|перенес|изменились планы/iu;
const dayString = (value: number) => iso(value).slice(0, 10);

function monthAndDay(label: string) {
  const name = new RegExp(month, "iu").exec(label)?.[0].toLowerCase();
  const [a = 0, b = 0] = label.match(/\d+/gu)?.map(Number) ?? [];
  if (name) return { m: 1 + Math.max(months.findIndex((s) => s.startsWith(name)), russian.indexOf(name)), d: a };
  // No locale guess between two valid interpretations.
  if (a !== b && Math.max(a, b) <= 12) return;
  return { m: Math.min(a, b), d: Math.max(a, b) };
}
function nextOccurrence(label: string, local: number) {
  const pair = monthAndDay(label);
  if (!pair) return;
  const { m, d } = pair;
  const year = new Date(local).getUTCFullYear();
  for (const y of [year, year + 1]) {
    const t = Date.UTC(y, m - 1, d);
    const value = new Date(t);
    if (t >= local && value.getUTCMonth() === m - 1 && value.getUTCDate() === d) return t;
  }
}

/** A recurring date belongs to the fan. Do not infer it from congratulations, relatives or a correction. */
function dateOfBirth(line: Line, now: number): ContactSource | undefined {
  const sentence = sentences(line.words).find((s) => birthday.test(s));
  if (!sentence || earlier.test(sentence) || risky.test(sentence) || delicate(line.words) ||
    /[?？]|\b(?:wrong|not|mistake|actually thought)\b/iu.test(sentence)) return;
  const label = birthday.exec(sentence)?.slice(1).find(Boolean);
  if (!label) return;
  const local = Date.parse(moscowDayOfMs(now));
  const day = nextOccurrence(label, local);
  if (day && day - local <= 90 * DAY) return { ref: line.ref, kind: "birthday", day: dayString(day) };
}

type Calendar = Pick<ContactSource, "day" | "through" | "timing">;
function calendar(at: number, words: string): Calendar {
  const hits = [...words.matchAll(new RegExp(date.source, "giu"))];
  if (!hits.length) return relative.test(words) ? { timing: "relative" } : {};
  if (hits.length !== 1 || earlier.test(words) || /\b(?:christmas (?:break|vacation|holidays?)|(?:next|last|not) (?:this )?(?:week|month|year))\b/iu.test(words)) return { timing: "unclear" };
  const local = Date.parse(moscowDayOfMs(at));
  const label = hits[0]![0].toLowerCase();
  const nearby = words.slice(Math.max(0, hits[0]!.index - 20), hits[0]!.index);
  // An explicit return or reopening supplies an actual event on the stated day.
  const resume = /\buntil $/iu.test(nearby) && /^,? when (?:i |we |the \w+ )?(?:go back|return|reopens?|start (?:work|school))\b/iu
    .test(words.slice(hits[0]!.index + label.length));
  const timing = !resume && (approximate.test(nearby) || /^until /u.test(label)) ? "around"
    : /\b(?:by|before) |до нового года|к выходным/iu.test(nearby + label) ? "by" : undefined;
  if (/weekend|выходны/iu.test(label)) {
    const weekDay = new Date(local).getUTCDay();
    const saturday = local + (weekDay === 0 ? -1 : 6 - weekDay) * DAY;
    return { day: dayString(saturday), through: dayString(saturday + DAY), ...(timing && { timing }) };
  }
  const value = label.includes("christmas") ? label.endsWith("eve") ? "december 24" : "december 25"
    : /new year|нового года/u.test(label) ? label.endsWith("eve") ? "december 31" : "january 1" : label.replace(/^(?:on|by|until|this|в|во) /u, "");
  const point = /\d/u.test(value) ? nextOccurrence(value, local) : dayOf(at, value);
  const year = words.match(/\b20\d\d\b/u)?.[0];
  if (!point || point - local > 90 * DAY || year && String(new Date(point).getUTCFullYear()) !== year ||
    point - local === 7 * DAY && !/\d/u.test(value)) return { timing: "unclear" };
  return { day: dayString(point), ...(timing && { timing }) };
}

const conditional = /\b(?:if|maybe|probably|might|once you|when you (?:tip|buy|pay|unlock)|(?:send|sent) (?:me |over )?(?:a |the |your |another |separate )?tip|open the (?:video|photos?) first)\b|если|может быть|после оплаты/iu;
const custom = /\b(?:my|the|our|your|that|this) (?:custom|order|video|clip)\b|мой заказ|моё видео/iu;
const intent = /\b(?:(?:i|we)(?:'ll| will|ll| should| can| hope to|'m going to|'re going to)|i promise to) (?:(?:try(?: (?:my|our) best)?|do (?:my|our) best) to )?/iu;
const delivery = /^(?:(?:send|deliver|film|shoot|finish|make|record|edit) (?:(?:you|u|over) )?(?:it|that|everything|(?:your|the|this|a|my) (?:custom|order|video|clip|set|photos?|pictures?|file|link))|(?:have|get) (?:it|them|that|(?:the|your) (?:custom|video|order)) (?:ready|done)|take one for (?:you|u) now|come back with your (?:photos?|pictures?)|let you know (?:once|when) (?:it'?s|it is|the video is|your order is) ready)\b/iu;
const ready = /\b(?:it|that|video|custom|order)(?:'ll| will| should| is going to) be (?:ready|done)\b/iu;
const tentative = /\b(?:i (?:can(?!'t)|should|hope|think)|we (?:can|should|hope|think)|try to|do (?:my|our) best|try (?:my|our) best|should be|around|approximately|won't be able to|before the holidays)\b|постараюсь|попробую|примерно/iu;
const followUp = /^(?:find out|look into (?:it|that)|ask (?:the team|about)|check (?:with|on (?:it|that))|get back to you|let (?:you|u) know (?:when|as soon as) i (?:know|figure|find))\b/iu;
const callback = /^(?:text|message|write to|check on) (?:you|u) (?:tomorrow|when|later|after)|^check (?:in (?:with|on) you|your \w+ again) (?:later|tomorrow)/iu;
const ru = /(?:постараюсь|попробую|обещаю) (?:успеть|сделать|прислать|снять|отправить)|завтра (?:пришлю|отправлю|сниму)|будет готов[оа]? (?:к |на |завтра)/iu;
const waiting = /\b(?:i(?:'m| am) (?:still )?waiting to hear|any news on|any word on|did you (?:find out|check with))\b|жду ответа|получилось узнать/iu;
const sentences = (s: string) => s.split(/(?<=[.!?？…;])\s+|[;…]+/u).map((part) => part.trim());
type Orders = { custom: boolean; completedAt?: number | null; openedAt?: number | null };

function promise(l: Line, words: string, active: boolean, previous?: Line) {
  if (/\b(?:extra|additional|another) tip\b|[$€£]\s*\d|\d+\s*[$€£]/iu.test(words) || conditional.test(words) || patterns.offer.test(words) || /[?？]/u.test(words)) return;
  const verb = intent.exec(words);
  const action = verb ? words.slice(verb.index + verb[0].length) : "";
  const time = calendar(l.at, words);
  const dated = time.day || time.timing;
  const handover = active && (
    /\b(?:i won'?t be able to (?:send|film|finish)|(?:your|the) (?:custom|video) won'?t be ready)\b.{0,55}\buntil\b|будет готов[оа]?(?!\p{L})/iu.test(words)
    || /\bas soon as it'?s ready\b/iu.test(words) && !!previous && previous.side === "fan" && /\b(?:when|send|deliver)\b/iu.test(previous.words));
  const give = handover || ru.test(words) || ready.test(words) ||
    delivery.test(action) && !/^make it (?:hot|fun|hard|worth|good|easy|work)\b/iu.test(action)
    && (!/^make (?:it|everything)\b/iu.test(action) || active && !!dated || custom.test(words)) && (!/\bi can\b/iu.test(words) || active && dated);
  const check = followUp.test(action) || dated && /^(?:check|let you know|tell you|ask)\b/iu.test(action)
    || /обещаю (?:узнать|уточнить)|завтра (?:уточню|узнаю)/iu.test(words);
  const back = callback.test(action) || /завтра (?:напишу|расскажу)|напишу (?:завтра|позже)/iu.test(words);
  if (!give && !check && !back) return;
  const kind = back && !give ? "callback" : tentative.test(words) ? "try" : "commitment";
  const source: ContactSource = { ref: l.ref, kind, ...time };
  return { give: !!give, source };
}

function withEvidence(c: Conversation, l: Line, i: number, give: boolean, source: ContactSource) {
  const prior = c.lines[i - 1];
  if (prior?.side === "fan" && l.at - prior.at < HOUR && (prior.ref === l.reply || /[?？]/u.test(prior.words))) source.context = prior.ref;
  // A file can be unrelated. Keep its actual timestamp and the following turn without closing anything.
  if (give) {
    const file = c.lines.slice(i + 1, i + 12).find((m) => m.side === "us" && m.media && m.at - l.at < DAY);
    if (file) {
      source.next = file.ref;
      const response = reaction(c, file).next;
      if (response) source.response = response;
      return source;
    }
  }
  return { ...source, ...reaction(c, l) };
}

export function readDates(c: Conversation, lookback: Line[], input: Orders, result: ContactSignal) {
  const { lines, now } = c;
  const today = moscowDayOfMs(now);
  const validFrom = Math.max(input.completedAt ?? 0, (input.openedAt ?? 0) - 2 * DAY);
  const later: string[] = [];
  let birthdaySource: ContactSource | undefined;
  let changed = false;
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i]!;
    if (l.side === "fan") birthdaySource ??= dateOfBirth(l, now);
    if (now - l.at > 90 * DAY && !(input.custom && l.at > validFrom)) continue;
    const active = input.custom && l.at > validFrom;
    if (l.side === "fan") {
      const match = date.exec(l.words);
      if (match && !delicate(l.words)) {
        const time = calendar(l.at, l.words);
        if (!result.request && time.day && !avoid.test(l.words.replace(/[?？]/gu, "")) && contactRequest(l.words, match, later)) {
          const due = Date.parse(time.day + "T00:00:00+03:00");
          if (now - due <= 7 * DAY && !lines.some((m) => m.at > l.at && m.at >= due)) {
            result.request = { ref: l.ref, kind: "request", ...time, ...reaction(c, l) };
          }
        }
        if (!result.event && !changed && !withdrawn.test(l.words)) {
          for (const sentence of sentences(l.words)) {
            if (!own.test(sentence) || !plan.test(sentence) || avoid.test(sentence) || earlier.test(sentence) || risky.test(sentence)) continue;
            const t = calendar(l.at, sentence);
            if (t.day && (t.through ?? t.day) >= today && !t.timing) {
              result.event = { ref: l.ref, kind: "date", ...t, ...reaction(c, l) };
              break;
            }
          }
        }
      }
      changed ||= withdrawn.test(l.words);
      later.push(l.words);
    }
    if (!active && result.promise || (result.dates?.length ?? 0) >= 3) continue;
    for (const words of sentences(l.words)) {
      if (l.side === "fan") {
        if (active && custom.test(words) && date.test(words) && /\b(?:ready|make|finish|send|deliver|expect|get|receive|have)\b|готов|пришл/iu.test(words)) {
          (result.dates ??= []).push({ ref: l.ref, kind: "request", ...calendar(l.at, words), ...reaction(c, l) });
          break;
        }
        continue;
      }
      const claim = promise(l, words, active, lines[i - 1]);
      if (!claim || claim.give && l.at <= (input.completedAt ?? 0)) continue;
      const { source, give } = claim;
      if (!result.promise && (give && active || now - l.at < 21 * DAY || !give && later.some((s) => waiting.test(s)))) {
        result.promise = withEvidence(c, l, i, give, { ...source });
      }
      if (active && give && (source.day || source.timing)) {
        (result.dates ??= []).push({ ...source, kind: source.kind === "commitment" ? "date" : source.kind });
      }
      break;
    }
  }
  birthdaySource ??= lookback.map((l) => dateOfBirth(l, now)).findLast(Boolean);
  if (birthdaySource?.day && (!result.event?.day || birthdaySource.day <= result.event.day)) result.event = birthdaySource;
}
