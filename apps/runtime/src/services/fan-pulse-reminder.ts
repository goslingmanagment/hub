import type { FanPulseRow } from "@agency_hub_core/contracts";
import type { PulseEvent } from "@agency_hub_core/db";
import { DAY, dayIndex, HOUR } from "./fan-pulse-metrics.ts";

const weekday = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const russian = ["воскресенье", "понедельник", "вторник", "среду", "четверг", "пятницу", "субботу"];
const months = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const dates = /(?:^|[\s,])(?:on |в |во )?(tomorrow|завтра|sunday|monday|tuesday|wednesday|thursday|friday|saturday|воскресенье|понедельник|вторник|среду|четверг|пятницу|субботу|(?:the )?\d{1,2}(?:st|nd|rd|th|[- ]?го)|(?:january|february|march|april|may|june|july|august|september|october|november|december) \d{1,2}(?:st|nd|rd|th)?)(?![\p{L}\d])/giu;
const request = /\b(?:remind|message|text|dm|ask|contact) me\b|(?:напомни|напиши|спроси)(?:те)?(?: (?:мне|меня))?(?!\p{L})/iu;
const pay = /\b(?:i (?:get|will get) paid|i['’]m (?:getting )?paid|my (?:next )?(?:payday|paycheck|pay check|check)|payday is)\b|(?:у меня зарплата|получу зарплату)/iu;
const answer = /\b(?:it (?:will be|is)|it's|that's|on the)\b/iu;
const weekend = /\b(?:catch (?:up(?: with you)?|you)|(?:we'll|let's) (?:talk|chat)|i'll (?:text|message) you) (?:on |over )?(?:a |the |this )?weekend\b|(?:спишемся|поговорим|напишу(?: тебе)?) (?:в|на) выходны[ех]/iu;
const cancelled = /\b(?:never ?mind|forget (?:it|that)|cancel\w*|changed my mind|change of plans|put it behind us|subject is closed|not interested|no longer|don't remind|do not remind|no need to remind|another time|postpon\w*)\b|(?:передумал|не надо|не нужно|отмен|перенес|не напоминай)/iu;
const uncertain = /\b(?:if|maybe|might|not|instead|after|before|every|next (?:week|month|year)|last|yesterday|anytime|never|don't|won't|can't|no need)\b|(?:возможно|наверное|потом|если|после|вчера|не пиши|не напом)/iu;
const words = (e: PulseEvent) => (e[10] ?? "").replace(/<[^>]{1,120}>/gu, " ").replace(/[’‘]/gu, "'").toLowerCase().replace(/\s+/gu, " ").trim();

/** A calendar day in the board's time zone, always anchored to the utterance.
 * A bare ordinal is accepted only this month. Never roll a past date into next month. */
export function dayOf(at: number, label: string) {
  const local = dayIndex(at) * DAY;
  const day = new Date(local);
  const index = Math.max(weekday.indexOf(label), russian.indexOf(label));
  if (index >= 0) return local + ((index - day.getUTCDay() + 7) % 7 || 7) * DAY;
  if (label === "tomorrow" || label === "завтра") return local + DAY;
  const month = months.findIndex((name) => label.startsWith(name));
  const n = Number(label.match(/\d+/u)?.[0]);
  const date = new Date(Date.UTC(day.getUTCFullYear() + (month === 0 && day.getUTCMonth() === 11 ? 1 : 0),
    month >= 0 ? month : day.getUTCMonth(), n));
  return date.getUTCDate() === n ? date.getTime() : 0;
}

/** Keep the date next to the request. "Text me anytime. My exam is Monday"
 * and "Remind me how much the Friday show costs" are not requests for that day. */
function connected(text: string, date: RegExpMatchArray, trigger: RegExp) {
  const before = text.slice(0, date.index);
  const after = text.slice(date.index! + date[0].length);
  const part = before.split(/[.!?…;]/u).at(-1) ?? "";
  const start = trigger.exec(part);
  if (start && /^(?:\s|,|please|again|back|is|will be|on|in the morning|пожалуйста|будет|ещё раз)*$/iu.test(part.slice(start.index + start[0].length))) return true;
  return /^(?:\s|,|please|пожалуйста)*$/iu.test(part) && trigger.test(after.split(/[.!?…;]/u)[0] ?? "");
}

/** Only a date tied to a request in the same sentence can raise a personal reminder. */
export function contactRequest(text: string, match: RegExpMatchArray, later: string[]) {
  return request.test(text) && !uncertain.test(text) && !cancelled.test(text) && connected(text, match, request)
    && !later.some((words) => cancelled.test(words));
}

/** Read the fan's own timing, including a direct answer to a payday question.
 * The team's last explicit weekend plan can also delay a review, even on a weekday.
 * It can schedule a human check only. Campaigns cannot create or fulfil it. */
export function pulseReminder(events: PulseEvent[], now: number, purchase: number): FanPulseRow["reminder"] {
  const lines = events.filter((e) => e[0] > now - 45 * DAY && (e[1] === "in" || e[1] === "out"));
  let payday = 0;
  let found: FanPulseRow["reminder"] = null;
  for (const e of lines) {
    const [at, kind] = e;
    if (found && at >= Date.parse(found.due)) found = null;
    const text = words(e);
    if (!text || e[5] || e[7]) continue;
    if (cancelled.test(text)) {
      found = null;
      payday = 0;
      continue;
    }
    if (kind !== "in") {
      if (!found && e === lines.at(-1) && e[2] && !e[4] && !e[3] && weekend.test(text) && !uncertain.test(text)) {
        const due = dayOf(at, "saturday") - 3 * HOUR;
        if (now - at <= 21 * DAY) found = { kind: "weekend", at: new Date(at).toISOString(), due: new Date(due).toISOString() };
      }
      continue;
    }
    const requested = request.test(text);
    const paid = pay.test(text);
    const reply = payday && at - payday <= 6 * HOUR && answer.test(text);
    payday = 0;
    if (paid) payday = at;
    if (!requested && !paid && !reply) continue;
    const matches = [...text.matchAll(dates)];
    if (requested || paid || matches.length) found = null;
    const date = matches[0];
    if (!date || matches.length !== 1 || uncertain.test(text) || /\bnext\s*$/iu.test(text.slice(0, date.index))
      || /^\s*(?:\d{4}|\bof\b|январ|феврал|март|апрел|мая|июн|июл|август|сентябр|октябр|ноябр|декабр)/iu.test(text.slice(date.index + date[0].length))) continue;
    if (!connected(text, date, requested ? request : paid ? pay : answer)) continue;
    const due = dayOf(at, date[1]!) - 3 * HOUR;
    if (due <= at || due - at > 31 * DAY || now - due > 7 * DAY || !requested && purchase > at) continue;
    found = { kind: requested ? "request" : "payday", at: new Date(at).toISOString(), due: new Date(due).toISOString() };
  }
  return found;
}
