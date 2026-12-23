import { createHash } from "node:crypto";

import {
  REPLY_DELAY_LOOKBACK_DAYS,
  countArchivedMessages,
  listAllAutomatedTexts,
  listAutomatedTextCandidates,
  listAutomatedTextCandidatesOf,
  listReplyDelayCounts,
  type Database,
  type PageStretch,
  type ReplyDelayCountRow,
} from "@agency_hub_core/db";

import { memoOf, remembered } from "./read-memo.ts";

/**
 * The one rule of an automated page message (a welcome after a follow, a renewal): a page message with no reported
 * author whose text, lower-cased and cut to words, opens like one of the pages' automated texts (its first 40
 * characters). Such a message answers nobody and is nobody's personal message: «Разбор смены» and «Смены»
 * (`shiftChatsOf`), «Доля без автора» (`listPageAuthorshipDays`) and the reply times of «Продажи» and «Статистика»
 * (`listReplyDelayCounts`) all decide it here.
 */

const WORD_RE = /[\p{L}\p{N}_']+/gu;

export function wordsOf(text: string): string[] {
  return text.toLowerCase().match(WORD_RE) ?? [];
}

/** The text as a repeat and an automated message are compared: lower case, words only. */
export function normalizedText(text: string): string {
  return wordsOf(text).join(" ");
}

/**
 * The automated-message openings a page message is matched against: the first 40 characters of each, words only. Sorted:
 * the same templates read in any order give the same openings (and the same key of a stored shift, shift-numbers.ts).
 */
export function autoOpenings(texts: readonly string[]): string[] {
  return [...new Set(texts.map((text) => normalizedText(text).slice(0, 40)).filter((opening) => opening.length >= 6))].sort();
}

/** The text of a page message without an author is an automated one's (`autoOpenings`). Pure. */
export function isAutomatedText(text: string, openings: readonly string[]): boolean {
  const words = normalizedText(text);
  return words !== "" && openings.some((opening) => words.startsWith(opening));
}

/** The openings' hash, whatever their order (the key of a stored shift, shift-numbers.ts, and of the texts read here). Pure. */
export function openingsHashOf(openings: readonly string[]): string {
  return createHash("sha1").update([...openings].sort().join("\u0000")).digest("hex").slice(0, 12);
}

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

/** A page's texts of one UTC day are kept by the process, whatever connection or transaction asks. Today's this long. */
export const SENT_TEXTS_TODAY_MS = 60_000;
/** Those of a day that is over, while the archive has as many messages of it as when they were read. */
const SENT_TEXTS_PAST_MS = 6 * HOUR_MS;
/** A day still fills for a while after its end. */
const DAY_SETTLES_MS = 2 * HOUR_MS;
const SENT_TEXT_DAYS_MAX = 400;
/** A longer read (thirty days of every page) is kept whole, by its window: day by day it would push the others out. */
const SENT_TEXT_DAYS_READ = 100;

interface SentTextsOfDay { until: number; messages: number | null; texts: readonly string[] }
/** By page, day and templates, the last used at the end. */
const sentTextsOfDays = new Map<string, SentTextsOfDay>();

/** How long the texts read of a long window serve the same read again: a welcome new in the last minutes may wait this long. */
const SENT_TEXTS_TTL_MS = 5 * 60_000;
/** The long reads kept at most, per database (the api's memory has its own limits). */
const SENT_TEXTS_MAX = 128;

interface SentTextsEntry { until: number; texts: Promise<string[]> }
const sentTextsCache = new WeakMap<object, Map<string, SentTextsEntry>>();

/**
 * The automated messages' texts among the pages' outgoing messages without an author in [from, to) (each as
 * `listPageAuthorshipDays` and `listReplyDelayCounts` take them, `automatedTextPrefixSql`): the database narrows,
 * `isAutomatedText` decides. `pages` "all" — every page's.
 *
 * The texts are read for whole UTC days around the window. More days give more texts, never a wrong one: a text is decided
 * by itself, so a message of the window with an automated text is automated whatever window found the text. Kept in two
 * ways. A few days of the pages named (the sales of a day, a shift) — page by page and day by day in this process
 * (`textsOfDays`). The 30-day reads of «Продажи» and «Статистика» — SENT_TEXTS_TTL_MS for the same days, pages and
 * templates: in the api in the process's one memory (read-memo.ts), the same for both its pools; with the memory switched
 * off, in a map of the same life.
 */
export async function readAutomatedSentTexts(
  db: Database,
  input: { from: Date; to: Date; pages: "all" | readonly number[] },
): Promise<string[]> {
  if (input.pages !== "all" && input.pages.length === 0) return [];
  const templates = await listAllAutomatedTexts(db);
  const openings = autoOpenings(templates);
  if (openings.length === 0) return [];
  // A non-ASCII letter in a raw template (like Turkish `İ`, which lowercases to ASCII `i` + combining dot) can produce
  // an ASCII opening; keep the Unicode narrowing branch on whenever any template carries a non-ASCII letter or digit.
  const unicodeTemplates = templates.some((text) => /[\p{L}\p{N}]/u.test(text.replace(/[A-Za-z0-9]/g, "")));
  const from = new Date(Math.floor(input.from.getTime() / DAY_MS) * DAY_MS);
  const to = new Date(Math.ceil(input.to.getTime() / DAY_MS) * DAY_MS);
  const pages = input.pages === "all" ? "all" : [...new Set(input.pages)].sort((a, b) => a - b);
  const rule = `${openingsHashOf(openings)}|${unicodeTemplates ? "u" : "a"}`;
  if (pages !== "all" && pages.length * ((to.getTime() - from.getTime()) / DAY_MS) <= SENT_TEXT_DAYS_READ) {
    return textsOfDays(db, { from, to, pages, rule, openings, unicodeTemplates });
  }
  const key = [pages === "all" ? "all" : pages.join(","), from.toISOString(), to.toISOString(), rule].join("|");
  const read = async () => {
    const candidates = await listAutomatedTextCandidates(db, { from, to, pages, openings, unicodeTemplates });
    return candidates.filter((text) => isAutomatedText(text, openings));
  };
  return [...await remembered({ db }, `sentTexts|${key}`, {
    drops: [],
    freshMs: SENT_TEXTS_TTL_MS,
    serveMs: SENT_TEXTS_TTL_MS,
    bypass: () => keptSentTexts(memoOf({ db }) ?? db, key, read),
  }, read)];
}

/**
 * The texts of a few whole days, those kept and those read now. Whoever computes a day's sales (the scheduler by its
 * marks, the worker by its passes) has them alike within SENT_TEXTS_TODAY_MS: a message that reaches the archive days
 * late changes its day's count, and the day is read again. Only what was read is kept, never a read under way: each
 * reader has a transaction of its own, and its snapshot.
 */
async function textsOfDays(
  db: Database,
  input: { from: Date; to: Date; pages: readonly number[]; rule: string; openings: readonly string[]; unicodeTemplates: boolean },
): Promise<string[]> {
  const now = Date.now();
  const parts: { key: string; stretch: PageStretch; past: boolean; kept: SentTextsOfDay | undefined }[] = [];
  for (let at = input.from.getTime(); at < input.to.getTime(); at += DAY_MS) {
    for (const pageId of input.pages) {
      const key = `${pageId}|${at}|${input.rule}`;
      const kept = sentTextsOfDays.get(key);
      parts.push({
        key, stretch: { pageId, from: new Date(at), to: new Date(at + DAY_MS) }, past: at + DAY_MS + DAY_SETTLES_MS <= now,
        kept: kept !== undefined && kept.until > now ? kept : undefined,
      });
    }
  }
  const past = parts.filter((part) => part.past);
  const counts = await countArchivedMessages(db, past.map((part) => part.stretch));
  const messagesOf = new Map(past.map((part, at) => [part.key, counts[at]!]));
  const missing = parts.filter((part) => part.kept === undefined || part.kept.messages !== (messagesOf.get(part.key) ?? null));
  const read = await listAutomatedTextCandidatesOf(db, {
    stretches: missing.map((part) => part.stretch), openings: input.openings, unicodeTemplates: input.unicodeTemplates,
  });
  const fresh = new Map(missing.map((part, at): [string, SentTextsOfDay] => [part.key, {
    until: now + (part.past ? SENT_TEXTS_PAST_MS : SENT_TEXTS_TODAY_MS),
    messages: messagesOf.get(part.key) ?? null,
    texts: read[at]!.filter((text) => isAutomatedText(text, input.openings)),
  }]));
  const found = new Set<string>();
  for (const { key, kept } of parts) {
    const day = fresh.get(key) ?? kept!;
    sentTextsOfDays.delete(key);
    sentTextsOfDays.set(key, day);
    for (const text of day.texts) found.add(text);
  }
  while (sentTextsOfDays.size > SENT_TEXT_DAYS_MAX) sentTextsOfDays.delete(sentTextsOfDays.keys().next().value!);
  return [...found];
}

/** The texts of a long window without the api's memory: kept SENT_TEXTS_TTL_MS per `scope`. */
function keptSentTexts(scope: object, key: string, read: () => Promise<string[]>): Promise<string[]> {
  const now = Date.now();
  let kept = sentTextsCache.get(scope);
  if (kept === undefined) {
    kept = new Map();
    sentTextsCache.set(scope, kept);
  }
  const hit = kept.get(key);
  if (hit !== undefined && hit.until > now) return hit.texts;
  for (const [one, entry] of kept) if (entry.until <= now) kept.delete(one);
  while (kept.size >= SENT_TEXTS_MAX) kept.delete(kept.keys().next().value!);
  const texts = read();
  const entry: SentTextsEntry = { until: now + SENT_TEXTS_TTL_MS, texts };
  kept.set(key, entry);
  // A failed read is never kept.
  const byKey = kept;
  texts.catch(() => { if (byKey.get(key) === entry) byKey.delete(key); });
  return texts;
}

/**
 * The replies by delay (`listReplyDelayCounts`) of «Продажи → Ответы» and the person's «Статистика» alike: an automated
 * message without an author is no reply (a welcome a second after a follow), and the fan's wait goes on to the real one.
 */
export async function readReplyDelayCounts(
  db: Database,
  input: { from: Date; to: Date; pages: "all" | readonly number[]; burstMinFans: number; delayBounds: readonly number[] },
): Promise<ReplyDelayCountRow[]> {
  if (input.pages !== "all" && input.pages.length === 0) return [];
  const automatedTexts = await readAutomatedSentTexts(db, {
    from: new Date(input.from.getTime() - REPLY_DELAY_LOOKBACK_DAYS * 86_400_000), to: input.to, pages: input.pages,
  });
  return listReplyDelayCounts(db, { ...input, automatedTexts });
}
