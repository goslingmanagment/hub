import { z } from "zod";

import {
  fanPulsePagesSchema, fanPulseListQuerySchema, fanPulseListSchema, fanPulseHistorySchema, fanPulsePreviewsQuerySchema, fanPulsePreviewsSchema,
  contactBodySchema, fanPulseDateBodySchema, fanPulseDateResultSchema,
} from "./fan-pulse.ts";
import { fanSourceBoardSchema, fanSourceHoldBodySchema, fanSourceHoldResultSchema, fanSourceHistorySchema, fanSourceSchema, fanSourceViewSchema } from "./fan-sources.ts";
import { errorResponseSchema, intId, isoTimestamp, pageParamsSchema } from "./primitives.ts";

/**
 * «Кто с ним работал» on a fan's card (products package M): who wrote to this fan on this page and when — the
 * authorship Hub keeps for every outgoing message a team browser sent (`client_send_attributions`), by login, and the
 * shifts those messages fell in (`shifts`). Counts only: no text, no money, nothing about whose a sale is (a sale's
 * chain says that). The client names a login by its person (packages/ui people.ts).
 */
const workedWithAuthorSchema = z.object({
  userId: intId,
  username: z.string(),
  messages: z.number().int().nonnegative(),
  /** Of them, with a price (a paid message offered). */
  priced: z.number().int().nonnegative(),
  firstAt: isoTimestamp,
  lastAt: isoTimestamp,
  /** Shifts with at least one of those messages. */
  shifts: z.number().int().nonnegative(),
});

const workedWithShiftSchema = z.object({
  /** null — the messages fell outside any shift of that login. */
  shiftId: intId.nullable(),
  userId: intId,
  username: z.string(),
  /** The shift's bounds; for messages outside a shift, the first and the last of them. */
  startedAt: isoTimestamp,
  endedAt: isoTimestamp,
  messages: z.number().int().nonnegative(),
  priced: z.number().int().nonnegative(),
});

export const pageFanWorkedWithResponseSchema = z.object({
  pageLabel: z.string(),
  /** Messages to the fan with an author, all time. */
  messages: z.number().int().nonnegative(),
  /** By login, the most messages first. */
  authors: z.array(workedWithAuthorSchema),
  /** The newest shifts first, at most `SHIFTS_SHOWN`. */
  shifts: z.array(workedWithShiftSchema),
  /** Shifts with messages to the fan, all of them (the list above may be cut). */
  shiftsTotal: z.number().int().nonnegative(),
});
export type PageFanWorkedWithResponse = z.infer<typeof pageFanWorkedWithResponseSchema>;

/** How many shifts the card lists. */
export const FAN_WORKED_WITH_SHIFTS_SHOWN = 20;

const pageFanParamsSchema = pageParamsSchema.extend({ platformUserId: z.string().min(1) });

const binding = z.object({ binding: z.string().regex(/^[1-9]\d{0,14}$/) });
const readErrors = { 400: errorResponseSchema, 401: errorResponseSchema, 403: errorResponseSchema, 404: errorResponseSchema } as const;

export const fanRouteSchemas = {
  fanPulsePages: {
    auth: { kind: "any-session" }, tags: ["fans"], summary: "Active pages the reader can review directly",
    // `0` — the pages alone, nothing counted for them; `1` or absent — with the figures Hub has ready (the rest are being counted).
    querystring: z.object({ counts: z.enum(["0", "1"]).optional() }),
    response: { 200: fanPulsePagesSchema, ...readErrors },
  },
  fanPulseList: {
    auth: { kind: "any-session", scope: "page" }, tags: ["fans"], summary: "One page’s lifetime spenders and conversation signals, without message text",
    params: pageParamsSchema, querystring: fanPulseListQuerySchema, response: { 200: fanPulseListSchema, ...readErrors, 503: errorResponseSchema },
  },
  fanPulsePreviews: {
    auth: { kind: "any-session", scope: "page" }, tags: ["fans"], summary: "Latest archived message excerpts for selected spenders on one working page",
    params: pageParamsSchema, querystring: fanPulsePreviewsQuerySchema, response: { 200: fanPulsePreviewsSchema, ...readErrors, 503: errorResponseSchema },
  },
  fanPulseHistory: {
    auth: { kind: "any-session", scope: "page" }, tags: ["fans"], summary: "One authorized spender’s archived conversation, newest slice first",
    params: pageParamsSchema.extend({ member: z.string().regex(/^[1-9]\d{0,14}$/) }),
    querystring: z.object({
      before: z.string().regex(/^[1-9]\d{0,17}$/).optional(),
      contact: z.literal("1").optional(), focus: z.string().min(1).max(128).optional(),
    }),
    response: { 200: fanPulseHistorySchema, ...readErrors, 503: errorResponseSchema },
  },
  fanPulseDate: {
    auth: { kind: "any-session", scope: "page" }, tags: ["fans"], summary: "Schedule or close a shared review of a spender chat. Never sends a message.",
    params: pageParamsSchema.extend({ member: z.string().regex(/^[1-9]\d{0,14}$/) }),
    body: fanPulseDateBodySchema, response: { 200: fanPulseDateResultSchema, ...readErrors, 409: errorResponseSchema },
  },
  fanContact: {
    auth: { kind: "any-session", scope: "page" }, tags: ["fans"], summary: "Record one versioned contact decision for this reader or the team. No send.",
    params: pageParamsSchema.extend({ member: z.string().regex(/^[1-9]\d{0,14}$/) }),
    body: contactBodySchema, response: { 200: fanPulseDateResultSchema, ...readErrors, 409: errorResponseSchema },
  },
  fanContactHands: {
    auth: { kind: "any-session", scope: "page" }, tags: ["fans"], summary: "Team members currently able to take a conversation on this page",
    params: pageParamsSchema, response: { 200: z.object({ hands: z.array(z.object({ id: intId, name: z.string() })) }), ...readErrors },
  },
  fanSources: {
    auth: { kind: "any-session" }, tags: ["fans"], summary: "Reviewed traffic links on pages the reader leads or works with an explicit grant",
    response: { 200: z.object({ sources: z.array(fanSourceSchema) }), ...readErrors },
  },
  fanSourceList: {
    auth: { kind: "any-session" }, tags: ["fans"], summary: "Current membership and activity on one reviewed link, without message bodies",
    params: binding, response: { 200: fanSourceBoardSchema, ...readErrors },
  },
  fanSourceHistory: {
    auth: { kind: "any-session" }, tags: ["fans"], summary: "The archived conversation of one member of a reviewed link",
    params: binding.extend({ member: z.string().regex(/^[1-9]\d{0,14}$/) }),
    response: { 200: fanSourceHistorySchema, ...readErrors },
  },
  fanSourceHold: {
    auth: { kind: "any-session" }, tags: ["fans"], summary: "Take a short turn on a source chat, set it aside or return it. No platform action.",
    params: binding.extend({ member: z.string().regex(/^[1-9]\d{0,14}$/) }),
    body: fanSourceHoldBodySchema, response: { 200: fanSourceHoldResultSchema, ...readErrors, 409: errorResponseSchema },
  },
  fanSourceSaveView: {
    auth: { kind: "any-session" }, tags: ["fans"], summary: "Save the reader’s own lists, notes and checked versions for one traffic link",
    params: binding, body: fanSourceViewSchema,
    response: { 200: fanSourceViewSchema, ...readErrors, 409: errorResponseSchema },
  },
  pageFanWorkedWith: {
    auth: { kind: "any-session", scope: "page" },
    tags: ["fans"],
    summary: "Кто с ним работал: who wrote to a fan on a page and in which shifts",
    description: "Any session, on a page of the viewer's teams (services/fan-reads.ts). Database only and read-only: "
      + "counts of the authored outgoing messages to the fan by login and by shift. No text, no money.",
    params: pageFanParamsSchema,
    response: {
      200: pageFanWorkedWithResponseSchema,
      401: errorResponseSchema,
      403: errorResponseSchema,
      404: errorResponseSchema,
    },
  },
} as const;
