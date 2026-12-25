import { moscowDayOfMs, normalizeDmMessageText } from "@agency_hub_core/shared";
import { SHIFT_REVIEW_AI_LOOKBACK_MINUTES, SHIFT_REVIEW_AI_SHARE } from "@agency_hub_core/contracts";
import { formatDateTime, formatTimeOfDay } from "@agency_hub_core/look/format";
import type { ReviewMessage } from "./data.js";
import { aiButton, aiUnedited, isHi } from "@agency_hub_core/ui/shiftReview";

/**
 * The evidence's words for a message: where its text came from, and the
 * word-by-word difference between what was sent and the AI's text. Plain
 * Russian.
 */

type Mine = NonNullable<ReviewMessage["mine"]>;

/**
 * The origin of the chatter's text: the evidence's title (`ORIGIN_TITLES`).
 *
 * `own` is what Hub could NOT tie to an AI text of the chat — not proof that the
 * chatter wrote it (the AI may have been outside Hub): its word is the neutral
 * «ИИ не найден» (spec r3, E2), and the evidence says on what basis.
 */
type OriginKey = "ai-raw" | "ai-edited" | "ai-hi" | "ai-command" | "fix" | "own" | "none";

/** Texts of this many words or fewer are not the AI's unless an AI button put them there (the server's rule). */
const SHORT_WORDS = 3;

export function originOf(mine: Mine): OriginKey {
  if (mine.origin === null) return "none";
  if (mine.origin === "own") return "own";
  if (mine.origin === "fix") return "fix";
  if (isHi(mine)) return "ai-hi";
  if (mine.aiFeature === "improve-draft") return "ai-command";
  // The same rule as the shift's «ИИ без правки» share (D1).
  return aiUnedited(mine) ? "ai-raw" : "ai-edited";
}

/** The evidence's title: the kind of origin, short. */
export const ORIGIN_TITLES: Record<OriginKey, string> = {
  "ai-raw": "ИИ без правки",
  "ai-edited": "ИИ с правкой",
  "ai-hi": "Приветствие ИИ",
  "ai-command": "ИИ по команде",
  fix: "ИИ поправил черновик",
  own: "ИИ не найден",
  none: "Сообщение без слов",
};

const BUTTON_WORDS: Record<string, string> = {
  reply: "Reply",
  fix: "Fix",
  hi: "Hi",
  ping: "Ping",
  coach: "Coach",
  hand: "без кнопки",
  unknown: "кнопка неизвестна",
};

/** The button in a word, for the evidence's one line of facts: «Reply», «без кнопки». */
export function buttonWord(mine: Mine): string {
  return BUTTON_WORDS[mine.composedWith ?? ""] ?? mine.composedWith ?? "кнопка неизвестна";
}

const FEATURE_WORDS: Record<string, string> = {
  "fast-reply": "Reply",
  "improve-draft": "Fix",
  "coach-chat": "Coach",
  ping: "Ping",
  "hi-greeting": "Hi",
};

export function featureWord(feature: string | null): string {
  return FEATURE_WORDS[feature ?? ""] ?? feature ?? "ИИ";
}

const LOOKBACK = `${SHIFT_REVIEW_AI_LOOKBACK_MINUTES} мин`;
const THRESHOLD = `${Math.round(SHIFT_REVIEW_AI_SHARE * 100)} %`;

/**
 * The verdict in one sentence, for the evidence panel: what Hub compared and
 * what came out. For a text without an AI match it says the basis and never
 * «своё»: Hub did not see where the words came from (`OWN_CAVEAT` says so).
 */
export function originSentence(message: ReviewMessage): string {
  const mine = message.mine!;
  const share = mine.aiShare;
  const percent = `${Math.round((share ?? 0) * 100)} %`;
  switch (mine.origin) {
    case null:
      return "В сообщении нет слов (файл, смайл): сравнивать с ИИ не с чем.";
    case "own": {
      if (share === null || mine.aiText === null) return `В Hub нет текстов ИИ этого чата за ${LOOKBACK} до сообщения — сравнивать не с чем.`;
      if (aiButton(mine.composedWith) && share === 0) {
        return mine.aiText !== null
          ? "Нажата кнопка ИИ, но чаттер заменил его текст целиком: ни одно слово не совпало."
          : `Нажата кнопка ИИ, но ни один текст ИИ этого чата за ${LOOKBACK} с отправленным не совпал.`;
      }
      const short = message.text.trim().split(/\s+/).length <= SHORT_WORDS;
      return short
        ? `Совпало ${percent} слов, но текст короткий (до ${SHORT_WORDS} слов): такие Hub относит к ИИ, только если их вставила кнопка ИИ.`
        : `С ближайшим текстом ИИ совпало ${percent} слов — меньше порога ${THRESHOLD}.`;
    }
    case "fix":
      return mine.fixExpanded
        ? "Черновик набрал чаттер, кнопка Fix сделала из него текст в разы длиннее: большая часть слов — ИИ. Черновик ниже."
        : "Черновик набрал чаттер (обычно по-русски), кнопка Fix перевела и поправила его — черновик ниже.";
    case "ai":
      if (isHi(mine)) return "Приветствие новому подписчику, написанное ИИ по кнопке Hi.";
      if (mine.aiFeature === "improve-draft") return "Черновик был командой («скажи…», «спроси…»), текст написал ИИ.";
      if (mine.part !== undefined) {
        return `Часть ${mine.part} текста ИИ (${featureWord(mine.aiFeature)}), отправленного по кускам: расширение допечатало её само.`;
      }
      return aiUnedited(mine)
        ? `Текст ИИ (${featureWord(mine.aiFeature)}) ушёл фану как есть, слово в слово.`
        : `Текст ИИ (${featureWord(mine.aiFeature)}), чаттер его поправил: совпало ${percent} слов.`;
  }
}

/** Under the verdict of «ИИ не найден»: what it does not prove (E2). */
export const OWN_CAVEAT = "Это не доказывает, что текст свой: его могли взять у ИИ вне Hub.";

export function plainText(text: string): string {
  return normalizeDmMessageText(text);
}

/** A moment near the shift: the time alone on the shift's first day, the date too on another. */
export function momentText(at: number, shiftStart: number): string {
  return moscowDayOfMs(at) === moscowDayOfMs(shiftStart) ? formatTimeOfDay(at) : formatDateTime(new Date(at).toISOString());
}

export const MARK_WORDS = { dash: "длинное тире", cyrillic: "кириллица", leak: "служебный текст ИИ" } as const;

// ------------------------------------------------------------- Word difference

export interface DiffPart {
  text: string;
  /** In this text only: the chatter added it (in the sent text) or dropped it (in the AI's). */
  changed: boolean;
}

function tokens(text: string): string[] {
  return text.split(/(\s+)/).filter((part) => part !== "");
}

function key(token: string): string {
  return token.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

/**
 * The sent text and the AI's text side by side, word by word (the longest
 * common run of words): what the chatter added, what they dropped. Spaces stay
 * as they were; punctuation alone does not count as a change.
 */
export function wordDiff(sent: string, ai: string): { sent: DiffPart[]; ai: DiffPart[] } {
  const a = tokens(sent);
  const b = tokens(ai);
  const words = (list: string[]) => list.map((token, index) => ({ token, index, key: key(token) })).filter((one) => one.key !== "");
  const x = words(a);
  const y = words(b);
  // Too long to compare word by word: show both plain.
  if (x.length * y.length > 250_000) {
    return { sent: [{ text: sent, changed: false }], ai: [{ text: ai, changed: false }] };
  }
  const table: Uint16Array[] = Array.from({ length: x.length + 1 }, () => new Uint16Array(y.length + 1));
  for (let i = x.length - 1; i >= 0; i -= 1) {
    for (let j = y.length - 1; j >= 0; j -= 1) {
      table[i]![j] = x[i]!.key === y[j]!.key ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
    }
  }
  const keptA = new Set<number>();
  const keptB = new Set<number>();
  let i = 0;
  let j = 0;
  while (i < x.length && j < y.length) {
    if (x[i]!.key === y[j]!.key) {
      keptA.add(x[i]!.index);
      keptB.add(y[j]!.index);
      i += 1;
      j += 1;
    } else if (table[i + 1]![j]! >= table[i]![j + 1]!) i += 1;
    else j += 1;
  }
  const parts = (list: string[], kept: Set<number>): DiffPart[] => {
    const isWord = list.map((token) => key(token) !== "");
    const wordChanged = list.map((_, index) => isWord[index]! && !kept.has(index));
    const neighbour = (index: number, step: 1 | -1): boolean => {
      for (let at = index + step; at >= 0 && at < list.length; at += step) if (isWord[at]) return wordChanged[at]!;
      return false;
    };
    const out: DiffPart[] = [];
    list.forEach((token, index) => {
      // A space or a comma between two changed words belongs to the same mark.
      const changed = isWord[index] ? wordChanged[index]! : neighbour(index, -1) && neighbour(index, 1);
      const last = out.at(-1);
      if (last && last.changed === changed) last.text += token;
      else out.push({ text: token, changed });
    });
    return out;
  };
  return { sent: parts(a, keptA), ai: parts(b, keptB) };
}
