import { demoError, iso, daysAgo, type DemoHandlers } from "../core.ts";
import { DEMO_MODELS } from "../world.ts";
import { ownerOnly } from "./settings-common.ts";

/**
 * «Стоп-слова» of a model (0461): one model with a dictionary, one with a warning only, one not set. The demo keeps
 * what the owner adds or takes out until the page reloads.
 */

interface Word { id: number; modelSlug: string; term: string; matchKind: "word" | "hashtag_prefix"; severity: "blocking" | "warning"; note: string | null; days: number }

const SEED: ReadonlyArray<Omit<Word, "id">> = [
  ...["teen", "young", "student", "stepsis", "babyface", "schoolgirl", "daddy"].map((term) => ({
    modelSlug: "mia-hart", term, matchKind: "word" as const, severity: "blocking" as const, note: "Fansly ToS", days: 12,
  })),
  { modelSlug: "mia-hart", term: "step", matchKind: "hashtag_prefix", severity: "blocking", note: "Fansly ToS", days: 12 },
  { modelSlug: "mia-hart", term: "no team", matchKind: "word", severity: "warning", note: "brand voice", days: 12 },
  { modelSlug: "nova-lane", term: "no bots", matchKind: "word", severity: "warning", note: null, days: 3 },
];

let words: Word[] = SEED.map((word, index) => ({ ...word, id: index + 1 }));
let nextId = words.length + 1;

/** How many words a model's dictionary holds now («Управление страницей» shows the count). */
export function forbiddenWordCount(modelSlug: string): number {
  return words.filter((word) => word.modelSlug === modelSlug).length;
}

export const forbiddenWordHandlers: DemoHandlers = {
  adminModelForbiddenWords: (request) => ownerOnly(request) ?? {
    models: DEMO_MODELS.map((model) => ({
      modelSlug: model.slug,
      modelName: model.name,
      words: words.filter((word) => word.modelSlug === model.slug).map((word) => ({
        id: word.id, term: word.term, matchKind: word.matchKind, severity: word.severity, note: word.note,
        createdAt: iso(daysAgo(request.now, word.days)),
      })),
    })),
  },

  adminModelForbiddenWordAdd: (request) => {
    const refused = ownerOnly(request);
    if (refused) return refused;
    const modelSlug = String(request.params.modelSlug ?? "");
    const body = request.body as { term?: string; matchKind?: Word["matchKind"]; severity?: Word["severity"]; note?: string | null };
    let term = String(body.term ?? "").trim().toLowerCase();
    const prefix = term.endsWith("*");
    term = term.replace(/\*$/, "").replace(/^#+/, "").trim();
    if (term === "") return demoError(400, "Bad Request", "Пустое слово");
    const matchKind = body.matchKind ?? (prefix ? "hashtag_prefix" : "word");
    if (words.some((word) => word.modelSlug === modelSlug && word.term === term && word.matchKind === matchKind)) {
      return demoError(409, "Conflict", "The model already has this word", { reason: "duplicate" });
    }
    const word: Word = { id: nextId++, modelSlug, term, matchKind, severity: body.severity ?? "blocking", note: body.note ?? null, days: 0 };
    words = [...words, word];
    return { word: { id: word.id, term, matchKind, severity: word.severity, note: word.note, createdAt: iso(request.now) } };
  },

  adminModelForbiddenWordRemove: (request) => {
    const refused = ownerOnly(request);
    if (refused) return refused;
    const id = Number(request.params.id);
    if (!words.some((word) => word.id === id)) return demoError(404, "Not Found", "The model has no such word");
    words = words.filter((word) => word.id !== id);
    return { removed: true as const };
  },
};
