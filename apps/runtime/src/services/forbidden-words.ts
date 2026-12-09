// A model's forbidden words (0461 `model_forbidden_words`): the one dictionary every check of a model's text reads —
// a new post's draft checks and its send (services/publications.ts: `checkPublication`, `checkApprovedPublication`),
// and later a page change's texts. The matching itself is pure (`@agency_hub_core/shared` forbidden-words.ts).
// Only the owner edits it («Настройки → Модели и страницы»). A model with no words has its dictionary not set: the
// check finds nothing and the screen says so. A failed read of the dictionary throws: nothing is approved or sent
// past a dictionary Hub could not read.

import type { ModelForbiddenWord, ModelForbiddenWordAddBody, ModelForbiddenWordsResponse } from "@agency_hub_core/contracts";
import {
  DuplicateForbiddenWordError,
  findModelBySlug,
  insertModelForbiddenWord,
  listAdminModels,
  listAllModelForbiddenWords,
  listModelForbiddenWords,
  removeModelForbiddenWord,
  type Database,
  type ModelForbiddenWordRow,
} from "@agency_hub_core/db";
import { findForbiddenWords, parseForbiddenTerm, type ForbiddenWordHit, type ForbiddenWordRule } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { recordAudit, type AuditContext } from "./auth.ts";
import { BadRequestError, ConflictError, NotFoundError } from "./errors.ts";

/** The model's live words as the check reads them. */
export async function readModelForbiddenRules(db: Database, modelId: number): Promise<ForbiddenWordRule[]> {
  return (await listModelForbiddenWords(db, modelId)).map(({ id, term, matchKind, severity }) => ({ id, term, matchKind, severity }));
}

/** The words of the model's dictionary `text` carries, blocking first. */
export async function checkModelText(db: Database, modelId: number, text: string): Promise<ForbiddenWordHit[]> {
  if (text.trim() === "") return [];
  return findForbiddenWords(text, await readModelForbiddenRules(db, modelId));
}

function wordWire(row: ModelForbiddenWordRow): ModelForbiddenWord {
  return {
    id: row.id,
    term: row.term,
    matchKind: row.matchKind,
    severity: row.severity,
    note: row.note,
    createdAt: row.createdAt.toISOString(),
  };
}

/** The owner's screen: every live model with its words (none: not set). */
export async function listForbiddenWordsWire(app: Pick<AppContext, "db">): Promise<ModelForbiddenWordsResponse> {
  const [models, words] = await Promise.all([listAdminModels(app.db), listAllModelForbiddenWords(app.db)]);
  return {
    models: models.map((model) => ({
      modelSlug: model.slug,
      modelName: model.name,
      words: words.filter((word) => word.modelId === model.id).map(wordWire),
    })),
  };
}

async function liveModel(db: Database, modelSlug: string) {
  const model = await findModelBySlug(db, modelSlug);
  // The owner's dictionary is the live agency's: the test model keeps none (0414).
  if (!model || model.isTest) throw new NotFoundError("Model not found");
  return model;
}

export async function addForbiddenWord(
  app: Pick<AppContext, "db">,
  audit: AuditContext,
  modelSlug: string,
  body: ModelForbiddenWordAddBody,
): Promise<{ word: ModelForbiddenWord }> {
  const model = await liveModel(app.db, modelSlug);
  const parsed = parseForbiddenTerm(body.term);
  if (parsed === null) throw new BadRequestError("The word has no letters or digits, or is longer than 64 characters");
  try {
    const row = await insertModelForbiddenWord(app.db, {
      modelId: model.id,
      term: parsed.term,
      matchKind: body.matchKind ?? parsed.matchKind ?? "word",
      severity: body.severity,
      note: body.note?.trim() ? body.note.trim() : null,
      userId: audit.actorUserId ?? null,
    });
    await recordAudit(app, {
      ...audit,
      eventType: "admin.model_forbidden_word_add",
      metadata: { modelSlug: model.slug, wordId: row.id, term: row.term, matchKind: row.matchKind, severity: row.severity },
    });
    return { word: wordWire(row) };
  } catch (error) {
    if (error instanceof DuplicateForbiddenWordError) throw new ConflictError("The model already has this word", { reason: "duplicate" });
    throw error;
  }
}

export async function removeForbiddenWord(
  app: Pick<AppContext, "db">,
  audit: AuditContext,
  modelSlug: string,
  id: number,
): Promise<{ removed: true }> {
  const model = await liveModel(app.db, modelSlug);
  const row = await removeModelForbiddenWord(app.db, { modelId: model.id, id, userId: audit.actorUserId ?? null });
  if (row === null) throw new NotFoundError("The model has no such word");
  await recordAudit(app, {
    ...audit,
    eventType: "admin.model_forbidden_word_remove",
    metadata: { modelSlug: model.slug, wordId: row.id, term: row.term, matchKind: row.matchKind, severity: row.severity },
  });
  return { removed: true };
}
