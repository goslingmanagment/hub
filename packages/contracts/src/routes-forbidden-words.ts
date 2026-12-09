// A model's forbidden words (0461): the owner's dictionary in «Настройки → Модели и страницы». New posts of the
// model's pages are checked against it (finding `forbidden_word`), and so are page changes' texts.

import { z } from "zod";

import { FORBIDDEN_WORD_MATCH_KINDS, FORBIDDEN_WORD_SEVERITIES, FORBIDDEN_WORD_TERM_MAX } from "@agency_hub_core/shared";

import { errorResponseSchema, isoTimestamp } from "./primitives.ts";

export const modelForbiddenWordSchema = z.object({
  id: z.number().int(),
  /** Normalised: lower case, no leading `#`. */
  term: z.string(),
  /** `word`: the words as whole words (or run together as one hashtag); `hashtag_prefix`: also every hashtag starting with it. */
  matchKind: z.enum(FORBIDDEN_WORD_MATCH_KINDS),
  /** `blocking` stops approval and the send; `warning` is shown and lets the post through. */
  severity: z.enum(FORBIDDEN_WORD_SEVERITIES),
  note: z.string().nullable(),
  createdAt: isoTimestamp,
});
export type ModelForbiddenWord = z.infer<typeof modelForbiddenWordSchema>;

export const modelForbiddenWordsResponseSchema = z.object({
  /** Every model, also one with no words (its dictionary not set). */
  models: z.array(z.object({
    modelSlug: z.string(),
    modelName: z.string(),
    words: z.array(modelForbiddenWordSchema),
  })),
});
export type ModelForbiddenWordsResponse = z.infer<typeof modelForbiddenWordsResponseSchema>;

export const modelForbiddenWordParamsSchema = z.object({ modelSlug: z.string().min(1).max(200) });

export const modelForbiddenWordAddBodySchema = z.object({
  /** As typed: `#step*` (a trailing `*`) asks for `hashtag_prefix` when `matchKind` is not given. */
  term: z.string().trim().min(1).max(FORBIDDEN_WORD_TERM_MAX + 2),
  matchKind: z.enum(FORBIDDEN_WORD_MATCH_KINDS).optional(),
  severity: z.enum(FORBIDDEN_WORD_SEVERITIES),
  note: z.string().trim().max(500).nullable().optional(),
}).strict();
export type ModelForbiddenWordAddBody = z.infer<typeof modelForbiddenWordAddBodySchema>;

export const modelForbiddenWordRemoveParamsSchema = modelForbiddenWordParamsSchema.extend({
  id: z.coerce.number().int().positive(),
});

const errors = { 400: errorResponseSchema, 401: errorResponseSchema, 403: errorResponseSchema, 404: errorResponseSchema };

export const forbiddenWordRouteSchemas = {
  adminModelForbiddenWords: {
    auth: { kind: "owner-session" }, tags: ["admin"],
    summary: "Every model's forbidden words",
    response: { 200: modelForbiddenWordsResponseSchema, 401: errorResponseSchema, 403: errorResponseSchema },
  },
  adminModelForbiddenWordAdd: {
    auth: { kind: "owner-session" }, tags: ["admin"],
    summary: "Add a word to a model's forbidden words",
    params: modelForbiddenWordParamsSchema,
    body: modelForbiddenWordAddBodySchema,
    response: { 200: z.object({ word: modelForbiddenWordSchema }), ...errors, 409: errorResponseSchema },
  },
  adminModelForbiddenWordRemove: {
    auth: { kind: "owner-session" }, tags: ["admin"],
    summary: "Take a word out of a model's forbidden words (its row stays)",
    params: modelForbiddenWordRemoveParamsSchema,
    response: { 200: z.object({ removed: z.literal(true) }), ...errors },
  },
} as const;
