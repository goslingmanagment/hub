import {
  REPLY_DELAY_LOOKBACK_DAYS,
  listAllAutomatedTexts,
  listAutomatedTextCandidates,
  listReplyDelayCounts,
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

/** The automated-message openings a page message is matched against: the first 40 characters of each, words only. */
export function autoOpenings(texts: readonly string[]): string[] {
  return [...new Set(texts.map((text) => normalizedText(text).slice(0, 40)).filter((opening) => opening.length >= 6))];
}

/** The text of a page message without an author is an automated one's (`autoOpenings`). Pure. */
export function isAutomatedText(text: string, openings: readonly string[]): boolean {
  const words = normalizedText(text);
  return words !== "" && openings.some((opening) => words.startsWith(opening));
}

/**
 * The automated messages' texts among the pages' outgoing messages without an author in [from, to) (each its first
 * AUTOMATED_TEXT_PREFIX_CHARS, as `listPageAuthorshipDays` and `listReplyDelayCounts` take them): the database narrows,
 * `isAutomatedText` decides. `pages` "all" — the live agency's (realm.ts).
 */
export async function readAutomatedSentTexts(
  db: Database,
  input: { from: Date; to: Date; pages: "all" | readonly number[] },
): Promise<string[]> {
  const openings = autoOpenings(await listAllAutomatedTexts(db));
  if (openings.length === 0) return [];
  const candidates = await listAutomatedTextCandidates(db, { ...input, openings });
  return candidates.filter((text) => isAutomatedText(text, openings));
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
