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
const finance = /\b(?:financial (?:issues?|trouble|situation|problems?|difficulties)|money is tight|tight (?:on money|budget)|broke right now|low on (?:cash|funds|money)|struggl\w* financially|can't afford)\b|тяжело с деньгами/iu;
const distance = /\b(?:if i (?:ever )?(?:need|want) (?:any|some)thing.{0,45}(?:text|message|write|contact|reach out)|(?:write to|text|message|contact) you myself|give me (?:some |a little )?space|need (?:some |a little )?space|rather not talk|not ready to talk|don't push me)\b|сам напишу.{0,35}если|не навязывай|не хочу общаться/iu;
const avoid = /https?:\/\/|\b(?:tips?|tipp(?:ed|ing)|paid|payments?|pay(?:ing)?|purchas(?:e[sd]?|ing)|prices?|money|financial|payday|discount|unlock|sale|custom|contribut(?:e[ds]?|ing|ions?)|donat(?:e[sd]?|ions?|ing)|fundrais(?:ers?|ing)|funding|pledg(?:e[ds]?|ing)|bought|nsfw|nudes?|porn|pussy|dick|sex|sexy|boobs?|asshole|tits?|breasts?|cum|jerk(?:ing|ed)?|strap(?:on)?|naughty|slept with you|naked|video of you|photos? of you|paywall|fuck\w*|masturbat\w*|mistress|good boy|onlyfans|fansly|fetish|costs?|expensive|savings?|meds|medication|hospital|violence|died|passed away|funeral|cancer|abuse|suicide)\b|[$€£]|(?:купить|оплат|платить|сбор средств|взнос|донат|больниц|умер|похорон)/iu;
const pledge = /\b(?:(?:i|we)(?:'ll| will|ll) (?:send|check|ask|find out|look into|let you know|get back to you|tell you tomorrow|finish|deliver|have (?:it|that) ready|film)|(?:it|that|video|custom)(?:'ll| will| is going to) be (?:ready|done)|as i promised)\b|постараюсь (?:успеть|сделать)|обещаю (?:прислать|снять|узнать)|завтра (?:уточню|пришлю)/iu;
const tentative = /\b(?:try(?:ing)?|do my best|hope)\b.{0,58}\b(?:ready|finish|deliver|send|make it|have it|by|film|check|find out)\b|постара[ею]|попробую/iu;
const deadline = /\b(?:this weekend|by the weekend|(?:by|for|before|until|on) christmas|(?:by|for|before|until) (?:the )?new year|tomorrow|(?:on|by|until|this) (?:saturday|sunday|monday|tuesday|wednesday|thursday|friday)|(?:january|february|march|april|may|june|july|august|september|october|november|december) \d{1,2}(?:st|nd|rd|th)?)\b|на выходных|к выходным|завтра|до нового года/iu;
const plan = /\b(?:busy|away|trip|travell?ing|plans?|exam|holiday|leaving|visiting|work|concert|vacation|day off|working|flight|moving|birthday|party|out of town)\b|занят|уезжаю|экзамен|отпуск|работаю/iu;
const delivery = /\b(?:custom|ready|shoot|film|finish|deliver|send (?:it|the video)|have it|my video)\b|заказ|сниму|будет готов/iu;

type Line = { ref: string; at: number; side: ContactLine["side"]; author: string | null; words: string; text: string; media: number; reply: string | null };
const toLine = ([ref, at, side, author, text, media, reply]: ContactFragment): Line =>
  ({ ref, at, side, author, words: normalize(text), text, media, reply });
const preview = ({ ref, at, side, author, text, media }: Line): ContactLine => ({ ref, at: iso(at), side, author, text: pulsePreviewText(text), media });

/** The date belongs to the line, never the day it was read. A weekend is a range, not a deadline on Saturday. */
function calendar(line: Line): Pick<ContactSource, "day" | "through"> {
  const mentions = line.words.match(new RegExp(deadline.source, "giu"));
  const found = mentions?.length === 1 ? mentions[0]!.toLowerCase() : undefined;
  if (!found || /\b(?:last|not|missed|was|were|had|went) (?:on |by |for )?(?:this )?(?:weekend|christmas|saturday|sunday|new year)\b/iu.test(line.words) || /\b(?:next|last|not) (?:this )?(?:week|month|year)\b/iu.test(line.words)) return {};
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

function nuance(text: string): ContactSource["kind"] | null {
  if (finance.test(text) || patterns.budget.test(text)) return "budget";
  if (patterns.complaint.test(text) && /\b(?:order|refund|custom|charged|paid|purchase|bought|receive|disappointed|scamm?ed|video|content)\b|заказ|деньги|оплат/iu.test(text)) return "complaint";
  if (patterns.permission.test(text)) return "permission";
  if (patterns.escalates.test(text)) return "consent";
  return null;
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
  for (const l of recent) {
    const text = l.words;
    if (l.side === "fan") {
      const kind = nuance(text);
      if (kind && !result.nuances.some((n) => n.kind === kind)) result.nuances.push({ ref: use(l), kind });
      if (!result.topic || (result.related?.length ?? 0) < 2) {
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
    const trying = tentative.test(text);
    const commitment = l.side === "us" && (trying || pledge.test(text)) && !patterns.offer.test(text);
    if (!result.promise && commitment && (input.custom || now - l.at < 21 * DAY) && !isQuestion(l)) {
      result.promise = { ref: use(l), kind: trying ? "try" : "commitment", ...calendar(l) };
    }
    if ((commitment || delivery.test(text)) && deadline.test(text) && (result.dates?.length ?? 0) < 3) {
      (result.dates ??= []).push({ ref: use(l), kind: l.side === "fan" ? "request" : trying ? "try" : "date", ...calendar(l) });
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
