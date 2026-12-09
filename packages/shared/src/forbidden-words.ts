// A model's forbidden words (0461 `model_forbidden_words`): the pure half — how a term and a text are normalised and
// where a term is found. The dictionary lives in Hub; the check is services/forbidden-words.ts (runtime), which reads
// the model's live words and runs `findForbiddenWords` over a new post's text, and over a page change's text.
//
// Normalisation: NFKC, lower case, combining marks dropped (`tëen` = `teen`), invisible characters dropped
// (zero-width, joiners, bidi marks, soft hyphen, variation selectors), the common Cyrillic and Greek look-alikes of
// Latin letters read as Latin (`tееn` with Cyrillic `е` = `teen`).
//
// Matching works on words: runs of letters and digits; an apostrophe inside a word joins it (`daddy's` = `daddys`) and
// a possessive `'s` is also read without it (`daddy's` = `daddy`). A term of one or more words matches:
//   - its words in a row (`daddy's girl` = `daddy's girl`),
//   - or the same letters across up to four neighbouring words or as one word (`#daddysgirl`, `step sister`),
//   - and a one-word term also its plural (`teens`, `schoolgirls`).
// `hashtag_prefix` adds every hashtag that starts with the term: `step` catches `#stepsister`, `#stepbro`; it never
// matches inside a word (`doorstep`, `instep`, `#doorstep` pass).

export const FORBIDDEN_WORD_MATCH_KINDS = ["word", "hashtag_prefix"] as const;
export type ForbiddenWordMatchKind = (typeof FORBIDDEN_WORD_MATCH_KINDS)[number];

export const FORBIDDEN_WORD_SEVERITIES = ["blocking", "warning"] as const;
export type ForbiddenWordSeverity = (typeof FORBIDDEN_WORD_SEVERITIES)[number];

/** The longest term the dictionary keeps (the table's CHECK). */
export const FORBIDDEN_WORD_TERM_MAX = 64;

export interface ForbiddenWordRule {
  id: number;
  term: string;
  matchKind: ForbiddenWordMatchKind;
  severity: ForbiddenWordSeverity;
}

export interface ForbiddenWordHit {
  rule: ForbiddenWordRule;
  /** The words as the normalised text has them (with `#` for a hashtag): what the person reads back. */
  found: string;
}

// Zero-width and format characters, bidi controls, soft hyphen, word joiners, variation selectors, BOM, Mongolian
// vowel separator, Hangul fillers, the tag block: code point ranges, inclusive.
const INVISIBLE_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x00ad, 0x00ad], [0x034f, 0x034f], [0x061c, 0x061c], [0x115f, 0x1160], [0x17b4, 0x17b5], [0x180b, 0x180f],
  [0x200b, 0x200f], [0x202a, 0x202e], [0x2060, 0x206f], [0x3164, 0x3164], [0xfe00, 0xfe0f], [0xfeff, 0xfeff],
  [0xffa0, 0xffa0], [0xfff0, 0xfff8], [0xe0000, 0xe01ef],
];

function invisible(codePoint: number): boolean {
  return INVISIBLE_RANGES.some(([from, to]) => codePoint >= from && codePoint <= to);
}

function withoutInvisible(text: string): string {
  let out = "";
  for (const char of text) if (!invisible(char.codePointAt(0) ?? 0)) out += char;
  return out;
}
const COMBINING_RE = /\p{M}/gu;

/** Cyrillic and Greek letters that read as Latin ones in lower case. */
const LOOKALIKES: Readonly<Record<string, string>> = {
  "а": "a", "в": "b", "е": "e", "ё": "e", "к": "k", "м": "m", "н": "h", "о": "o", "р": "p", "с": "c", "т": "t",
  "у": "y", "х": "x", "і": "i", "ї": "i", "ј": "j", "ѕ": "s", "ԁ": "d", "ԛ": "q", "ԝ": "w", "һ": "h", "ӏ": "l",
  "α": "a", "β": "b", "ε": "e", "ι": "i", "κ": "k", "ν": "v", "ο": "o", "ρ": "p", "τ": "t", "υ": "u", "χ": "x",
  "ɡ": "g", "ı": "i",
};
const LOOKALIKE_RE = new RegExp(`[${Object.keys(LOOKALIKES).join("")}]`, "gu");

const APOSTROPHES = "'’ʼ`´ʹ′＇";
const WORD_RE = new RegExp(`#?[\\p{L}\\p{N}]+(?:[${APOSTROPHES}][\\p{L}\\p{N}]+)*`, "gu");
const APOSTROPHE_SPLIT_RE = new RegExp(`[${APOSTROPHES}]`, "u");

/** Text as the check compares it. Lower case Latin wherever a look-alike stood in a word of Latin letters. */
export function normalizeForbiddenText(text: string): string {
  const flat = withoutInvisible(text.normalize("NFKC")).toLowerCase()
    .normalize("NFD").replace(COMBINING_RE, "").normalize("NFC");
  // Look-alikes only inside a word that also has a Latin letter: a Russian word stays Russian.
  return flat.replace(/[\p{L}\p{N}]+/gu, (word) => (/[a-z]/.test(word) ? word.replace(LOOKALIKE_RE, (letter) => LOOKALIKES[letter] ?? letter) : word));
}

interface Word {
  /** Apostrophes dropped: `daddy's` → `daddys`. */
  joined: string;
  /** A possessive `'s` dropped: `daddy's` → `daddy`; otherwise `joined`. */
  bare: string;
  hashtag: boolean;
  start: number;
  end: number;
}

function wordsOf(normalized: string): Word[] {
  const out: Word[] = [];
  for (const match of normalized.matchAll(WORD_RE)) {
    const raw = match[0];
    const hashtag = raw.startsWith("#");
    const parts = (hashtag ? raw.slice(1) : raw).split(APOSTROPHE_SPLIT_RE);
    const joined = parts.join("");
    const bare = parts.length > 1 && parts[parts.length - 1] === "s" ? parts.slice(0, -1).join("") : joined;
    const start = match.index ?? 0;
    out.push({ joined, bare, hashtag, start, end: start + raw.length });
  }
  return out;
}

/**
 * A term as the dictionary keeps it: normalised, without a leading `#`, single spaces. `#step*` (a trailing `*`)
 * asks for `hashtag_prefix`. Null: nothing of letters or digits in it, or longer than the table keeps.
 */
export function parseForbiddenTerm(input: string): { term: string; matchKind: ForbiddenWordMatchKind | null } | null {
  let text = normalizeForbiddenText(input).trim();
  let matchKind: ForbiddenWordMatchKind | null = null;
  if (text.endsWith("*")) {
    matchKind = "hashtag_prefix";
    text = text.slice(0, -1).trim();
  }
  text = text.replace(/^#+/, "").replace(/\s+/g, " ").trim();
  if (text.length === 0 || text.length > FORBIDDEN_WORD_TERM_MAX) return null;
  if (wordsOf(text).length === 0) return null;
  return { term: text, matchKind };
}

function termWords(term: string): string[] {
  return wordsOf(normalizeForbiddenText(term)).map((word) => word.joined);
}

const MAX_RUN = 4;

/**
 * Every rule `text` breaks, once per rule, with the first place it was found. Blocking rules come first. A rule whose
 * term has no word (a stored term should always have one) never matches.
 */
export function findForbiddenWords(text: string, rules: readonly ForbiddenWordRule[]): ForbiddenWordHit[] {
  if (rules.length === 0 || text.length === 0) return [];
  const normalized = normalizeForbiddenText(text);
  const words = wordsOf(normalized);
  const hits: ForbiddenWordHit[] = [];
  for (const rule of rules) {
    const parts = termWords(rule.term);
    if (parts.length === 0) continue;
    const letters = parts.join("");
    const single = parts.length === 1;
    const found = (() => {
      for (let i = 0; i < words.length; i += 1) {
        const first = words[i]!;
        if (rule.matchKind === "hashtag_prefix" && first.hashtag && first.joined.startsWith(letters)) {
          return normalized.slice(first.start, first.end);
        }
        let joined = "";
        let bare = "";
        for (let n = 1; n <= MAX_RUN && i + n <= words.length; n += 1) {
          const word = words[i + n - 1]!;
          joined += word.joined;
          bare += word.bare;
          const plural = single && n === 1 && (word.joined === `${letters}s` || word.joined === `${letters}es`);
          if (joined === letters || bare === letters || plural) {
            return normalized.slice(first.start, word.end);
          }
          if (joined.length >= letters.length + 2 && bare.length >= letters.length + 2) break;
        }
      }
      return null;
    })();
    if (found !== null) hits.push({ rule, found });
  }
  return hits.sort((a, b) => (a.rule.severity === b.rule.severity ? 0 : a.rule.severity === "blocking" ? -1 : 1));
}
