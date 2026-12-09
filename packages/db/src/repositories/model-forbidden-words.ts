// A model's forbidden words (0461): the dictionary the publication checks and page changes read
// (apps/runtime/src/services/forbidden-words.ts). The owner edits it; a removed word keeps its row (`removed_at`).

import { sql } from "drizzle-orm";

import type { ForbiddenWordMatchKind, ForbiddenWordRule, ForbiddenWordSeverity } from "@agency_hub_core/shared";

import type { Database } from "../client.ts";

export interface ModelForbiddenWordRow extends ForbiddenWordRule {
  modelId: number;
  note: string | null;
  createdByUserId: number | null;
  createdAt: Date;
}

type Row = Record<string, unknown>;

function rowOf(row: Row): ModelForbiddenWordRow {
  return {
    id: Number(row.id),
    modelId: Number(row.model_id),
    term: String(row.term),
    matchKind: String(row.match_kind) as ForbiddenWordMatchKind,
    severity: String(row.severity) as ForbiddenWordSeverity,
    note: row.note === null || row.note === undefined ? null : String(row.note),
    createdByUserId: row.created_by_user_id === null || row.created_by_user_id === undefined ? null : Number(row.created_by_user_id),
    createdAt: row.created_at instanceof Date ? row.created_at : new Date(String(row.created_at)),
  };
}

const COLUMNS = sql.raw("id, model_id, term, match_kind, severity, note, created_by_user_id, created_at");

/** The model's live words, blocking first, then by term. */
export async function listModelForbiddenWords(db: Database, modelId: number): Promise<ModelForbiddenWordRow[]> {
  const result = await db.execute<Row>(sql`
    select ${COLUMNS} from model_forbidden_words
     where model_id = ${modelId} and removed_at is null
     order by severity = 'warning', term, match_kind
  `);
  return result.rows.map(rowOf);
}

/** Every model's live words (the owner's settings screen). */
export async function listAllModelForbiddenWords(db: Database): Promise<ModelForbiddenWordRow[]> {
  const result = await db.execute<Row>(sql`
    select ${COLUMNS} from model_forbidden_words
     where removed_at is null
     order by model_id, severity = 'warning', term, match_kind
  `);
  return result.rows.map(rowOf);
}

export class DuplicateForbiddenWordError extends Error {
  constructor() {
    super("The model already has this word");
    this.name = "DuplicateForbiddenWordError";
  }
}

/** Adds a live word; the same term and kind already live: `DuplicateForbiddenWordError`. `term` is normalised by the caller. */
export async function insertModelForbiddenWord(db: Database, input: {
  modelId: number;
  term: string;
  matchKind: ForbiddenWordMatchKind;
  severity: ForbiddenWordSeverity;
  note: string | null;
  userId: number | null;
}): Promise<ModelForbiddenWordRow> {
  const result = await db.execute<Row>(sql`
    insert into model_forbidden_words (model_id, term, match_kind, severity, note, created_by_user_id)
    values (${input.modelId}, ${input.term}, ${input.matchKind}, ${input.severity}, ${input.note}, ${input.userId})
    on conflict (model_id, term, match_kind) where removed_at is null do nothing
    returning ${COLUMNS}
  `);
  const row = result.rows[0];
  if (row === undefined) throw new DuplicateForbiddenWordError();
  return rowOf(row);
}

/** Takes a live word of the model out of the dictionary (its row stays, with who and when). False: none such live. */
export async function removeModelForbiddenWord(db: Database, input: { modelId: number; id: number; userId: number | null }): Promise<ModelForbiddenWordRow | null> {
  const result = await db.execute<Row>(sql`
    update model_forbidden_words
       set removed_at = now(), removed_by_user_id = ${input.userId}
     where id = ${input.id} and model_id = ${input.modelId} and removed_at is null
    returning ${COLUMNS}
  `);
  const row = result.rows[0];
  return row === undefined ? null : rowOf(row);
}
