import { createHash } from "node:crypto";

import {
  REPLY_DELAY_LOOKBACK_DAYS,
  listAllAutomatedTexts,
  listAutomatedTextCandidates,
  listReplyDelayCounts,
  listTestPageIds,
  type Database,
  type ReplyDelayCountRow,
} from "@agency_hub_core/db";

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
/** How long the texts read of a window serve the same read again: a welcome new in the last minutes may wait this long. */
const SENT_TEXTS_TTL_MS = 5 * 60_000;
/** The reads kept at most, per database. */
const SENT_TEXTS_MAX = 128;

interface SentTextsEntry { until: number; texts: Promise<string[]> }
let sentTextsCache = new WeakMap<Database, Map<string, SentTextsEntry>>();

/** Forgets every read kept (`readAutomatedSentTexts`): a test that rewrites a window it read already. */
export function clearAutomatedSentTextsCache(): void {
  sentTextsCache = new WeakMap();
}

/** The realm of the pages read (realm.ts): "all" is the live agency's; pages of the test team, the test realm. */
async function realmOfPages(db: Database, pages: "all" | readonly number[]): Promise<"live" | "test"> {
  if (pages === "all") return "live";
  const test = new Set(await listTestPageIds(db));
  return pages.some((pageId) => test.has(pageId)) ? "test" : "live";
}

/**
 * The automated messages' texts among the pages' outgoing messages without an author in [from, to) (each as
 * `listPageAuthorshipDays` and `listReplyDelayCounts` take them, `automatedTextPrefixSql`): the database narrows,
 * `isAutomatedText` decides, by the templates of the pages' realm alone (a test page's never decides a live message).
 * `pages` "all" — the live agency's (realm.ts).
 *
 * The texts are read for whole UTC days around the window and kept SENT_TEXTS_TTL_MS for the same days, pages and
 * templates: the 30-day reads of «Продажи» and «Статистика» ask again and again. More days give more texts, never a
 * wrong one: a text is decided by itself, so a message of the window with an automated text is automated whatever
 * window found the text.
 */
export async function readAutomatedSentTexts(
  db: Database,
  input: { from: Date; to: Date; pages: "all" | readonly number[] },
): Promise<string[]> {
  if (input.pages !== "all" && input.pages.length === 0) return [];
  const realm = await realmOfPages(db, input.pages);
  const templates = await listAllAutomatedTexts(db, realm);
  const openings = autoOpenings(templates);
  if (openings.length === 0) return [];
  // A non-ASCII letter in a raw template (like Turkish `İ`, which lowercases to ASCII `i` + combining dot) can produce
  // an ASCII opening; keep the Unicode narrowing branch on whenever any template carries a non-ASCII letter or digit.
  const unicodeTemplates = templates.some((text) => /[\p{L}\p{N}]/u.test(text.replace(/[A-Za-z0-9]/g, "")));
  const from = new Date(Math.floor(input.from.getTime() / DAY_MS) * DAY_MS);
  const to = new Date(Math.ceil(input.to.getTime() / DAY_MS) * DAY_MS);
  const pagesKey = input.pages === "all" ? "all" : [...new Set(input.pages)].sort((a, b) => a - b).join(",");
  const key = [realm, pagesKey, from.toISOString(), to.toISOString(), openingsHashOf(openings), unicodeTemplates ? "u" : "a"].join("|");
  const now = Date.now();
  let kept = sentTextsCache.get(db);
  if (kept === undefined) {
    kept = new Map();
    sentTextsCache.set(db, kept);
  }
  const hit = kept.get(key);
  if (hit !== undefined && hit.until > now) return [...await hit.texts];
  for (const [one, entry] of kept) if (entry.until <= now) kept.delete(one);
  while (kept.size >= SENT_TEXTS_MAX) kept.delete(kept.keys().next().value!);
  const texts = listAutomatedTextCandidates(db, { from, to, pages: input.pages, openings, unicodeTemplates })
    .then((candidates) => candidates.filter((text) => isAutomatedText(text, openings)));
  const entry: SentTextsEntry = { until: now + SENT_TEXTS_TTL_MS, texts };
  kept.set(key, entry);
  // A failed read is never kept.
  texts.catch(() => { if (kept.get(key) === entry) kept.delete(key); });
  return [...await texts];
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
