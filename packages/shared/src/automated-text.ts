/**
 * The one rule of an automated page message (a welcome after a follow, a renewal): a page message with no reported
 * author whose text, lower-cased and cut to words, opens like one of the pages' automated texts (its first 40
 * characters). Such a message answers nobody and is nobody's personal message: «Разбор смены» and «Смены»
 * (`shiftChatsOf`), «Доля без автора» (`listPageAuthorshipDays`), the reply times of «Продажи» and «Статистика»
 * (`listReplyDelayCounts`) and a traffic source's conversations (`sourceFanOf`) all decide it here.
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
