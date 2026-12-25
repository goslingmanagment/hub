import { createHash } from "node:crypto";
import { PULSE_TALK_DAYS, type ContactFragment, type ContactRecord, type PulseChat, type PulseFacts, type PulseTask } from "@agency_hub_core/db";
import {
  moscowDayOfMs, pulsePreviewText, type ContactEntry, type ContactLine, type ContactReading, type ContactSignal, type ContactWork,
  type ContactSource, type ContactTopic, type ContactTurn, type WbViewer,
} from "@agency_hub_core/shared";
import { contactPatterns as patterns } from "./fan-pulse-context.ts";
import { fanQueuePolicy } from "./fan-queue-rules.ts";
import { DAY, HOUR, ms } from "./fan-pulse-metrics.ts";
import { contactRequest, dayOf } from "./fan-pulse-reminder.ts";
import { contactBoundary } from "./fan-source-review.ts";

const normalize = (text: string) => text.replace(/<[^>]{1,120}>/gu, " ").replace(/[’‘]/gu, "'").replace(/\s+/gu, " ").trim();
const iso = (at: number) => new Date(at).toISOString();
const isQuestion = (line: Line) => {
  const clean = line.words.replace(/https?:\/\/\S+/giu, "");
  return /[?？]/u.test(clean) || patterns.prompt.test(clean);
};
const topics: [ContactTopic, RegExp][] = [
  ["support", /\b(?:good luck (?:with|on|for)|fingers crossed|proud of you|rooting for you)\b|держу кулаки|желаю удачи/iu],
  ["language", /\b(?:speak (?:more than|a (?:little|bit)|some|english|russian|french|spanish|japanese|chinese|german|italian|portuguese)|teach me|translate|phrase|language|pronunciation|inflection|learn(?:ing)? (?:some |a little )?(?:english|russian|french|spanish|japanese|chinese|german|italian|portuguese))\b|учить язык|по-русски/iu],
  ["hobby", /\b(?:piano|guitar|cycling|bjj|photography|painting|workouts?)\b|пианин|фотографи/iu],
  ["nature", /\b(?:garden(?:ing)?|house ?plants?|flowers?|blooms?|beach walk|sunrise|sunset)\b|цвет[ыок]|растени|закат/iu],
  ["pet", /\b(?:dogs|cats|pets|puppies|kittens|mouse toys|cat tree|scratching post|vet visit|adopted a|my (?:pup|puppy|kitten|dog|cat))\b|кошк|собак|питом/iu],
  ["food", /\b(?:food|lunch|cooking|dinner|baked|homemade|restaurant|breakfast)\b|ужин|обед|готовлю/iu],
  ["travel", /\b(?:google\b.{0,64}\b(?:pictures|photos)|mountains?(?! man)|hike|road trip|beach|flight|travell?ing)\b/iu],
  ["travel", /\b(?:I'm|I am|I was|I'm staying|arrived|I live|back) in [A-Z][\p{L}-]{2,}/u],
  ["style", /\b(?:style|outfits?|cosplay|costumes?)\b|наряд|образ[ыа]/iu],
  ["friends", /\b(?:with my friends|with my family|family reunion|visited my)\b|с друзьями|с семьёй/iu],
  ...patterns.subjects,
];
const personal = /\b(?:my|our|we|me|i|mine|friends|family)\b|(?:^| )(?:я|мо[йяеи]|мне|мы|нас) /iu;
const finance = /\b(?:financial (?:issues?|trouble|situation|problems?|difficulties)|money is tight|tight (?:on money|budget)|broke right now|low on (?:cash|funds|money)|struggl\w* financially|can't afford|(?:i'm|i am|we're|i live) on a (?:tight |limited )?budget|(?:have|need) to pay (?:my |the )?bills)\b|тяжело с деньгами/iu;
const distance = /\b(?:if i (?:ever )?(?:need|want) (?:any|some)thing.{0,45}(?:text|message|write|contact|reach out)|(?:write to|text|message|contact) you myself|give me (?:some |a little )?space|need (?:some |a little )?space|rather not talk|not ready to talk|don't push me)\b|сам напишу.{0,35}если|не навязывай|не хочу общаться/iu;
const avoid = /https?:\/\/|\b(?:tips?|tipp(?:ed|ing)|paid|payments?|pay(?:ing)?|purchas(?:e[sd]?|ing)|prices?|money|financial|payday|discount|unlock|sale|custom|contribut(?:e[ds]?|ing|ions?)|donat(?:e[sd]?|ions?|ing)|fundrais(?:ers?|ing)|funding|pledg(?:e[ds]?|ing)|bought|nsfw|nudes?|porn|pussy|dick|sex|sexy|boobs?|asshole|tits?|breasts?|cum|jerk(?:ing|ed)?|strap(?:on)?|naughty|slept with you|naked|video of you|photos? of you|paywall|fuck\w*|masturbat\w*|mistress|good boy|onlyfans|fansly|fetish|costs?|expensive|savings?|meds|medication|hospital|violence|died|passed away|funeral|cancer|abuse|suicide)\b|[$€£]|(?:купить|оплат|платить|сбор средств|взнос|донат|больниц|умер|похорон)/iu;
const quote = /(?:[$€£]\s*\d|\d+\s*(?:[$€£]|usd\b|dollars?\b)|\b(?:the price is|would cost)\b)/iu;
const objection = /\b(?:that(?:'s| is)|it(?:'s| is)) (?:a (?:little|bit) )?too much(?: for me)?[^\p{L}]*$/iu;
const future = /\b(?:(?:i|we)(?:'ll| will|ll)|i'm going to|we're going to|i promise to) /iu;
const effort = /\b(?:(?:i|we)(?:'ll| will|ll) (?:try(?: (?:my|our) best)?|do (?:my|our) best)|(?:i|we) hope) to /iu;
const ready = /\b(?:it|that|video|custom|order)(?:'ll| will| is going to) be (?:ready|done)\b/iu;
const deliver = /^(?:(?:send|deliver|film|shoot|finish|make) (?:you |over )?(?:it|that|everything|(?:your|the|this|a|my) (?:custom|order|video|clip|set|photos?|pictures?|file|link))|(?:have|get) (?:it|that|(?:the|your) (?:custom|video|order)) (?:ready|done))\b/iu;
const notice = /^let you know (?:once|when) (?:it'?s|it is|the video is|your order is) ready\b/iu;
const followUp = /^(?:find out|look into (?:it|that)|ask (?:the team|about)|check (?:with|on (?:it|that))|get back to you)\b/iu;
const conditional = /\b(?:if|maybe|probably|might|once you|when you (?:tip|buy|pay|unlock)|(?:send|sent) (?:me |over )?(?:a |the |your |another |separate )?tip|open the (?:video|photos?) first)\b|(?:если|может быть|после оплаты)/iu;
const deadline = /\b(?:this weekend|by the weekend|(?:by|for|before|until|on) christmas|(?:by|for|before|until) (?:the )?new year|tomorrow|(?:on|by|until|this) (?:saturday|sunday|monday|tuesday|wednesday|thursday|friday)|(?:january|february|march|april|may|june|july|august|september|october|november|december) \d{1,2}(?:st|nd|rd|th)?)\b|на выходных|к выходным|завтра|до нового года/iu;
const plan = /\b(?:busy|away|trip|travell?ing|plans?|exam|holiday|leaving|visiting|work|concert|vacation|day off|working|flight|moving|birthday|party|out of town)\b|занят|уезжаю|экзамен|отпуск|работаю/iu;
const customRequest = /\b(?:my|the|our|your|that|this) (?:custom|order|video|clip)\b|мой заказ|моё видео/iu;

type Line = { ref: string; at: number; side: ContactLine["side"]; author: string | null; words: string; text: string; media: number; reply: string | null };
const toLine = ([ref, at, side, author, text, media, reply]: ContactFragment): Line =>
  ({ ref, at, side, author, words: normalize(text), text, media, reply });
const preview = ({ ref, at, side, author, text, media }: Line): ContactLine => ({ ref, at: iso(at), side, author, text: pulsePreviewText(text), media });

/** The date belongs to the line, never the day it was read. A weekend is a range, not a deadline on Saturday. */
function calendar(line: Line): Pick<ContactSource, "day" | "through"> {
  const mentions = line.words.match(new RegExp(deadline.source, "giu"));
  const found = mentions?.length === 1 ? mentions[0]!.toLowerCase() : undefined;
  if (!found || /\bchristmas (?:break|vacation|holidays?)\b/iu.test(line.words) || /\b(?:last|not|missed|was|were|had|went) (?:on |by |for )?(?:this )?(?:weekend|christmas|saturday|sunday|new year)\b/iu.test(line.words) || /\b(?:next|last|not) (?:this )?(?:week|month|year)\b/iu.test(line.words)) return {};
  const local = new Date(moscowDayOfMs(line.at));
  if (/weekend|выходны/iu.test(found)) {
    const saturday = local.getTime() + ((6 - local.getUTCDay()) % 7 - (local.getUTCDay() === 0 ? 7 : 0)) * DAY;
    return { day: iso(saturday).slice(0, 10), through: iso(saturday + DAY).slice(0, 10) };
  }
  const value = found.includes("christmas") ? "december 25" : /new year|нового года/u.test(found) ? "january 1" : found.replace(/^(?:on|by|until|this) /u, "");
  const at = dayOf(line.at, value);
  return at && at >= local.getTime() && at <= local.getTime() + 90 * DAY ? { day: iso(at).slice(0, 10) } : {};
}

function lastRun(lines: Line[], side: "fan" | "us"): Line[] {
  const end = lines.findLastIndex((l) => l.side === side);
  let start = end;
  while (start > 0 && lines[start - 1]!.side === side) start--;
  return end < 0 ? [] : lines.slice(start, end + 1);
}

function answerTo(question: Line, lines: Line[]) {
  const direct = lines.find((l) => l.side === "fan" && l.reply === question.ref && l.at >= question.at);
  if (direct) return { state: "direct" as const, answer: direct };
  const after = lines[lines.indexOf(question) + 1];
  if (!after || after.side !== "fan") return { state: (lines.some((l) => l.side === "fan" && l.at > question.at) ? "unclear" : "none") as "unclear" | "none" };
  const touches = question.words.toLowerCase().match(/[\p{L}\d]{4,}/gu)?.some((word) =>
    !/^(?:what|when|where|your|that|have|this|some|would|could|about|know|were|with|then)$/u.test(word) && after.words.toLowerCase().includes(word));
  const yesNo = /^(?:do|did|can|will|are|have|is|was|would|could) /iu.test(question.words) && /^(?:yes|yeah|yep|sure|no|nah|nope)\b/iu.test(after.words);
  const likely = !after.reply && after.at - question.at < 6 * HOUR && !isQuestion(after) && (touches || yesNo);
  return { state: likely ? "likely" as const : "unclear" as const, answer: after };
}

function complaint(text: string): boolean {
  // The speaker can be talking about a different transaction, a joke or somebody else's feelings.
  if (/\b(?:my customer|the customer|my client|ebay|amazon|not disappointed|never (?:been )?disappointed|yet to be disappointed|you(?:'re| are| could be) (?:too )?disappointed)\b/iu.test(text)) return false;
  if (/\b(?:you (?:scammed|overcharged|charged) me|charged (?:me )?twice|(?:want|need|request(?:ed)?|ask(?:ed)? for) (?:a |my |the )?refund|(?:don't|do not) trust (?:you|this chat))\b|верни(?:те)? деньги|списали дважды/iu.test(text)) return true;
  if (/\b(?:improve the experience|do better)\b/iu.test(text) && /\b(?:suspicious|fake|not really you)\b/iu.test(text)) return true;
  return patterns.complaint.test(text) && /\b(?:(?:my|your|the|this|that) (?:order|custom|video|content|purchase)|what i (?:ordered|paid for|asked for)|disappointed (?:with|by|in) (?:you|your)|still waiting for (?:my|the)|refund (?:me|my))\b|заказ|деньги|оплат/iu.test(text);
}

function nuance(text: string): ContactSource["kind"] | null {
  if (complaint(text)) return "complaint";
  if (finance.test(text) || patterns.budget.test(text)) return "budget";
  if (patterns.permission.test(text)) return "permission";
  if (patterns.escalates.test(text)) return "consent";
  return null;
}

// Read the action and its timing in the same sentence. A wish for tomorrow, a class,
// or a promise to look something up has no bearing on the delivery date of an order.
function statement(line: Line, input: ContactInput) {
  const completed = line.at <= (input.completedAt ?? 0);
  for (const words of line.words.split(/(?:[.!;…]+|(?<=[?？]))/u)) {
    if (!words || conditional.test(words) || patterns.offer.test(words)) continue;
    const dated = deadline.test(words);
    if (line.side === "fan") {
      if (input.custom && !completed && dated && customRequest.test(words)
        && /\b(?:ready|make|finish|send|deliver|expect|get|receive|have)\b|готов|пришл/iu.test(words)) {
        return { kind: "request" as const, delivery: true, ...calendar({ ...line, words }) };
      }
      continue;
    }
    if (isQuestion({ ...line, words })) continue;
    const attempt = effort.exec(words);
    const verb = attempt ?? future.exec(words);
    const action = verb ? words.slice(verb.index + verb[0].length) : "";
    const ru = /(?:постараюсь|попробую|обещаю) (?:успеть|сделать|прислать|снять|отправить)|завтра (?:пришлю|отправлю|сниму)|будет готов[оа]? (?:к |на |завтра)/iu.test(words);
    const delivery = ready.test(words) || ru || notice.test(action) || deliver.test(action)
      && (!/^make it\b/iu.test(action) || input.custom || customRequest.test(words));
    const follow = followUp.test(action) || dated && /^(?:check|let you know|tell you|ask)\b/iu.test(action)
      || /обещаю (?:узнать|уточнить)|завтра (?:уточню|узнаю)/iu.test(words);
    if (!(delivery || follow) || delivery && completed) continue;
    const trying = !!attempt || /постараюсь|попробую/iu.test(words);
    return { kind: trying ? "try" as const : "commitment" as const, delivery, ...calendar({ ...line, words }) };
  }
}

function topicOf(line: Line) {
  if (line.side !== "fan" || isQuestion(line) || line.words.length < 8 || avoid.test(line.words) || nuance(line.words)
    || patterns.withdrawn.test(line.words) || patterns.close.test(line.words) || distance.test(line.words)) return;
  if (/\b(?:like (?:a |my )?(?:dog|cat|puppy|kitten)|mountain man|good (?:puppy|girl|boy)|puppy eyes|little pet|lingerie|take (?:your|my) clothes off)\b/iu.test(line.words)) return;
  // Keep the literal setting. “Make it work”, a physical ability to walk, a greeting or a
  // figurative compliment are weak evidence of a job, a trip or a personal plan.
  if (/\b(?:your mountains?|work (?:it )?out|make .{0,26}work for|(?:wish|wishing) .{0,32}(?:merry|happy)|don'?t plan|not (?:my|a) pet)\b/iu.test(line.words)) return;
  const excerpt = pulsePreviewText(line.words);
  const kind = topics.find(([, match]) => match.test(excerpt))?.[0];
  if (!kind || !personal.test(line.words) && !["support", "nature", "language"].includes(kind) && !/\bgoogle\b/iu.test(excerpt)) return;
  if (kind === "travel" && /\bwalk\b/iu.test(excerpt) && !/\b(?:a walk|walk (?:in|on|by|along)|beach walk|trip|vacation)\b/iu.test(excerpt)) return;
  if (kind === "work" && /\bwork\b/iu.test(excerpt) && !/\b(?:(?:from|for|at|to|of|my|after|about|before|off|with|on|back|finished|leave|busy|more|much|long|hard) work|i work|work (?:day|today|tomorrow|tonight|schedule|shift))\b/iu.test(excerpt)) return;
  return { ref: line.ref, kind };
}

export interface ContactInput {
  fragments: ContactFragment[];
  events: PulseChat["events"];
  task: PulseTask;
  complete: boolean;
  custom: boolean;
  completedAt?: number | null;
  dismissed?: PulseFacts["dismissed"];
  uncertain?: string;
  instructions?: PulseFacts["instructions"];
}

/** Facts of the personal conversation. No money, order in a sales queue or name participates in this reading.
 * Retain only the union of short excerpts the indicators actually use. */
export function contactSignals(input: ContactInput, now: number): ContactSignal {
  const all = input.fragments.filter((one) => one[1] <= now).map(toLine);
  if (!input.task.fromChat) {
    const matched = all.filter((line) => line.side === "us" && line.at === input.task.confirmation?.at);
    if (matched.length === 1) matched[0]!.side = "task";
  }
  const lines = all.filter((l) => l.side === "fan" || l.side === "us");
  const keep = new Set<string>();
  const taskRule = input.instructions ? fanQueuePolicy(input.instructions, { ...input.instructions, text: null }).condition : null;
  const use = (l: Line) => { keep.add(l.ref); return l.ref; };
  const result: ContactSignal = {
    lines: [], attempts: 0, questions: 0, starts: [], nuances: [], latest: null,
    ...(taskRule && { taskRule }),
    ...(input.dismissed && { dismissed: { at: iso(input.dismissed.at), by: input.dismissed.by } }),
    ...(!input.complete && { gap: true }), ...(input.custom && { order: true }), ...(input.uncertain && { uncertain: input.uncertain }),
  };
  const tail = lines.at(-1);
  if (tail) result.latest = tail.side === "fan" ? "fan" : "us";
  const turn = (run: Line[]): ContactTurn => {
    const last = run.at(-1)!;
    const questions = run.filter(isQuestion);
    const attachment = run.findLast((l) => l.media > 0);
    run.slice(-3).forEach(use);
    return {
      last: use(last), count: run.length, since: iso(run[0]!.at), questions: questions.length,
      ...(questions.length && { question: use(questions[0]!) }), ...(attachment && { attachment: use(attachment) }),
      media: run.reduce((n, l) => n + l.media, 0),
    };
  };
  const incoming = lastRun(lines, "fan"), outgoing = lastRun(lines, "us");
  if (incoming.length) result.fan = turn(incoming);
  if (outgoing.length) result.us = turn(outgoing);
  const other = all.findLast((l) => l.side !== "us" && l.side !== "fan" && l.at >= (tail?.at ?? 0));
  if (other) result.other = use(other);
  const lastFan = incoming.at(-1)?.at ?? 0;
  if (input.events.some((e) => e[5] && e[0] >= Math.min(lastFan, outgoing.at(-1)?.at ?? 0))) result.pending = true;
  // A question after a long break can start its own approach. A confirmed direct response never does.
  if (result.latest === "us") {
    let previous = lastFan;
    for (const line of outgoing) {
      const gap = line.at - previous;
      if ((gap >= 12 * HOUR || gap >= 6 * HOUR && isQuestion(line)) && !incoming.some((l) => l.ref === line.reply)) {
        result.attempts++;
        result.starts.push(iso(line.at));
      }
      if (isQuestion(line)) result.questions++;
      previous = line.at;
    }
    result.starts = result.starts.slice(-4);
  }
  const asked = lines.filter((l) => l.side === "us" && isQuestion(l) && !patterns.offer.test(l.words)).slice(-4).reverse();
  for (const question of asked) {
    const { state, answer } = answerTo(question, lines);
    const pair = { ref: use(question), ...(answer && { reply: use(answer) }) };
    if (!result.asked) result.asked = { ...pair, match: result.gap && state === "none" ? "unclear" : state };
    else (result.earlier ??= []).push(pair);
  }
  const recent = lines.filter((l) => now - l.at < 90 * DAY).reverse();
  for (const [index, l] of recent.entries()) {
    const text = l.words;
    if (l.side === "fan") {
      const prior = recent[index + 1];
      const priceReply = prior?.side === "us" && l.at - prior.at <= HOUR && quote.test(prior.words) && objection.test(text);
      let refusal: Line | undefined;
      if (/(?:\b(?:show (?:me )?your face|reveal your face|meet (?:in person|irl)|your phone number)\b|покажешь лицо|решила открыться|дашь (?:мне )?номер)/iu.test(text)) {
        for (let i = index - 1; i >= Math.max(0, index - 3); i--) {
          const answer = recent[i]!;
          if (answer.side !== "us" || answer.at - l.at > HOUR) break;
          if (/^(?:no|nope|нет|не буду|не хочу|i won't|i don't do that)[^\p{L}]*$/iu.test(answer.words)) { refusal = answer; break; }
        }
      }
      const kind = refusal ? "consent" : nuance(text) ?? (priceReply ? "budget" : null);
      if (kind && !result.nuances.some((n) => n.kind === kind)) {
        const context = refusal ?? (priceReply ? prior : undefined);
        result.nuances.push({ ref: use(l), kind, ...(context && { context: use(context) }) });
      }
      if (!kind && (!result.topic || (result.related?.length ?? 0) < 2)) {
        const picked = topicOf(l);
        if (picked && !result.topic) result.topic = { ...picked, ref: use(l) };
        else if (picked && result.topic?.kind !== picked.kind && !result.related?.some((t) => t.kind === picked.kind)) {
          (result.related ??= []).push({ ...picked, ref: use(l) });
        }
      }
      if (!result.event && plan.test(text) && deadline.test(text) && personal.test(text) && !isQuestion(l) && !kind && !avoid.test(text)) {
        result.event = { ref: use(l), kind: "date", ...calendar(l) };
      }
      const timing = !result.request && !kind && !avoid.test(text) && deadline.exec(text);
      if (timing && contactRequest(text, timing, recent.filter((x) => x.side === "fan" && x.at > l.at).map((x) => x.words))) {
        const date = calendar(l);
        const due = date.day && Date.parse(date.day + "T00:00:00+03:00");
        if (due && now - due <= 7 * DAY && !recent.some((x) => x.at > l.at && x.at >= due)) {
          result.request = { ref: use(l), kind: "request", ...date };
        }
      }
    }
    if (result.promise && (!input.custom || (result.dates?.length ?? 0) >= 3)) continue;
    const claim = statement(l, input);
    if (!claim) continue;
    const { delivery, ...source } = claim;
    if (!result.promise && l.side === "us" && (input.custom && delivery || now - l.at < 21 * DAY)) {
      result.promise = { ref: use(l), ...source };
    }
    if (input.custom && delivery && source.day && (result.dates?.length ?? 0) < 3) {
      (result.dates ??= []).push({ ref: use(l), ...source, kind: source.kind === "commitment" ? "date" : source.kind });
    }
  }
  for (const line of lines.filter((l) => l.side === "fan").reverse()) {
    if (contactBoundary([{ kind: "fan", text: line.words, tipText: "" }], []) === "opt_out") {
      result.distance = { ref: use(line), kind: "stop" };
      break;
    }
    if (!result.distance && distance.test(line.words)) result.distance = { ref: use(line), kind: "distance" };
  }
  result.lines = all.filter((l) => keep.has(l.ref)).map(preview);
  result.signature = createHash("sha256").update(JSON.stringify([
    lines.filter((l) => keep.has(l.ref)), result.gap, result.pending, result.order, result.uncertain, taskRule,
    result.promise, result.request, result.dates, result.nuances, result.dismissed,
  ])).digest("hex").slice(0, 20);
  return result;
}

/** Never send even an old editor's name, page, time, note or quote by way of a page outside the reader's grant. */
export function contactForViewer(signal: ContactSignal, entries: readonly ContactRecord[], peers: readonly number[],
  page: number, viewer: Pick<WbViewer, "userId" | "chatPages">): ContactReading {
  const can = (id: number) => page === id || viewer.chatPages === null || !!viewer.chatPages?.has(id);
  const result: ContactWork = {};
  for (const row of entries) {
    const { revision, at, by, memo, day, line, missing, condition, basis } = row;
    if (row.slot === "holder") {
      const active = !!row.active && !(row.page === page && signal.lines.some((l) => l.side === "us" && ms(l.at) > ms(at)));
      result.holder = can(row.page)
        ? { revision, active, mine: row.holder === viewer.userId, name: row.name ?? null, at, page: row.label }
        : { revision, active, hidden: true };
    } else if (row.slot === "seen" || row.slot === "remind") {
      if (row.author === viewer.userId && row.page === page) {
        if (row.slot === "seen") result.seen = { revision, ...(basis && { basis }) };
        else result.remind = { revision, ...(day && { day }) };
      }
    } else {
      const entry: ContactEntry = { revision, at, by, ...(day && { day }), ...(line && { line }), ...(memo && { memo }), ...(missing && { missing }) };
      if (row.slot === "boundary") {
        if (can(row.page)) result.boundary = { ...entry, ...(condition && { condition }), page: row.label, mine: row.author === viewer.userId };
        else if (condition && row.active !== false) result.restricted = true;
      } else if (row.page === page) result[row.slot] = entry;
    }
  }
  return { ...signal, work: result, ...(peers.some((id) => !can(id)) && { beside: true }) };
}

/** The facts needed by a private, source-backed reading. */
export function contactComplete(facts: PulseFacts, chat: PulseChat | undefined, now: number) {
  return facts.history === "complete" && !facts.historyPaused && !facts.missingTimes.length &&
    !chat?.partial && ms(facts.head) <= Math.max(ms(chat?.last), now - PULSE_TALK_DAYS * DAY);
}
