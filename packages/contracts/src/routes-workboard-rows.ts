import { WB_SCOPES, type WbEvent, type WbRowsAnswer, type WbSnapshot } from "@agency_hub_core/shared";
import { z } from "zod";

import { errorResponseSchema } from "./primitives.ts";
import type { WorkboardNavResponse } from "./routes-workboard-live.ts";
import type { WorkboardHomeView } from "./routes-workboard-today.ts";
import type { authStateSchema } from "./routes.ts";

/**
 * Workboard's rows (packages/shared/src/wb) as a tab and ChatGoose get them.
 *
 * **Rows** (`workboardRows`): the parts asked for, of one moment of the database, cut to the reader. **Stream**
 * (`workboardStream`): what changed after a cursor, as it changes; one address, `text/event-stream` for whoever accepts it
 * (`streamWorkboard`, sdk-runtime.ts), otherwise one JSON answer of the same events. The page itself comes with the rows of
 * its first screen inside (`WorkboardSnapshot`).
 *
 * The order that loses nothing: rows (or the snapshot) give a cursor, the stream is asked for from that cursor. Rows kept from
 * a visit before are brought up to date by one answer (`since`) and join the page's as any part asked for beside it.
 */

/** The longest wait of the stream's JSON form, seconds. */
export const WORKBOARD_STREAM_MAX_WAIT_SECONDS = 25;

/** The script of the page that holds its `WorkboardSnapshot`, and the one after it with the rest (`WbSnapshotRest`). */
export const WORKBOARD_SNAPSHOT_ID = "wb-snapshot";
export const WORKBOARD_REST_ID = "wb-rest";
export type WorkboardSnapshot = WbSnapshot<z.infer<typeof authStateSchema>, WorkboardNavResponse, WorkboardHomeView>;

const cursorSchema = z.string().regex(/^c:\d{1,15}\.w:\d{1,15}$/);
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const partSchema = z.object({
  kind: z.string(),
  keys: z.array(z.string()).optional(),
  pages: z.array(z.number().int()).optional(),
  users: z.array(z.number().int()).optional(),
  days: z.object({ from: day, to: day }).optional(),
});
const rowSchema = z.object({
  k: z.string(), i: z.string(), p: z.number().int().optional(), u: z.number().int().optional(), d: day.optional(), r: z.number().int(),
  x: z.unknown(),
});
const goneSchema = z.object({ k: z.string(), i: z.string(), r: z.number().int(), del: z.literal(1) });
const healthSchema = z.object({
  unverified: z.array(z.object({ kind: z.string(), asOf: z.string(), inherited: z.literal(true).optional() })),
  rebuilding: z.array(z.string()),
  ledger: z.object({ ok: z.boolean(), asOf: z.string().nullable() }),
});

/** `narrow`: what ChatGoose's frame beside a chat is made of, the same whatever chat is open. */
const scopeQuery = {
  scope: z.enum(WB_SCOPES).default("all"),
  /** This tab can read journal summaries of peers' closed shifts. Retire the opt-in at the next WB_SCHEMA change. */
  journal: z.literal("1").optional(),
};

const needText = z.string().min(1).max(4_000);

export const workboardRowsQuerySchema = z.object({
  /** Everything the moves between the screens need at once. With `scope=narrow` neither this nor `need` is asked. */
  tier: z.literal("1").optional(),
  /** Parts by name (`wbNeedText`). */
  need: z.union([needText, z.array(needText).max(40)]).optional(),
  /** This reader accepts Pulse rows with the conversation analysis deferred. Applies to every Pulse part in this request. */
  pulseRoster: z.literal("1").optional(),
  /** One full Pulse page. For rows up to this revision the tab can join just the reading to its roster. */
  pulseThrough: z.coerce.number().int().nonnegative().optional(),
  /** If the server changed since this roster, send the complete rows in the same response. */
  pulseBuild: z.string().max(64).optional(),
  /** Complete date intervals the tab already holds. A hint only for tier and its continuations. */
  held: z.union([needText, z.array(needText).max(40)]).optional(),
  /** The rest of an answer, by its own word (`more`). */
  more: z.string().max(8_000).optional(),
  /**
   * What changed after this cursor, of the rows a tab holds from the start: for a previous visit or to join
   * a newer period read to a tab still waiting for its stream. `epoch` and `rights` are of those rows. Never with `scope=narrow`.
   */
  since: cursorSchema.optional(),
  /** With since, only catch up the work lane. This cannot advance the tab's stream or confirm chat rows. */
  workOnly: z.literal("1").optional(),
  epoch: z.string().max(100).optional(),
  rights: z.string().max(64).optional(),
  ...scopeQuery,
});

/** The kinds' own shapes are not here: `schema` in the answer says whether the reader's code knows them. */
export const workboardRowsResponseSchema = z.object({
  schema: z.number().int(),
  build: z.string(),
  cut: z.string(),
  epoch: z.string(),
  cursor: cursorSchema,
  now: z.string(),
  viewer: z.unknown(),
  rights: z.string(),
  rows: z.array(rowSchema),
  readings: z.array(z.object({ i: z.string(), r: z.number().int(), reading: z.unknown() })).optional(),
  sets: z.array(partSchema),
  absent: z.array(partSchema),
  health: healthSchema,
  more: z.string().nullable(),
  readAt: cursorSchema.optional(),
  changes: z.array(z.union([goneSchema, rowSchema])).nullable().optional(),
}) as unknown as z.ZodType<WbRowsAnswer>;

export const workboardStreamQuerySchema = z.object({
  /** Where to go on from, of the last answer or frame, with its `epoch`. None: from now. */
  cursor: cursorSchema.optional(),
  epoch: z.string().max(100).optional(),
  /** `rights`, `schema` and `build` of the rows the reader holds: another one now, and they are told so first. */
  rights: z.string().max(64).optional(),
  cut: z.string().max(96).optional(),
  schema: z.coerce.number().int().min(0).optional(),
  build: z.string().max(64).optional(),
  /** The JSON form alone: seconds to wait for something to say. */
  wait: z.coerce.number().int().min(0).max(WORKBOARD_STREAM_MAX_WAIT_SECONDS).default(0),
  ...scopeQuery,
});

/** One frame of the stream (`WbEvent`). */
export const workboardEventSchema = z.discriminatedUnion("t", [
  z.object({ t: z.literal("hello"), epoch: z.string(), cursor: cursorSchema, build: z.string(), schema: z.number().int(), now: z.string(), health: healthSchema }),
  z.object({ t: z.literal("rows"), prev: cursorSchema, cursor: cursorSchema, changes: z.array(z.union([goneSchema, rowSchema])), at: z.string() }),
  z.object({ t: z.literal("state"), health: healthSchema }),
  z.object({ t: z.literal("beat"), cursor: cursorSchema, now: z.string(), dirtyMs: z.object({ chat: z.number().int(), work: z.number().int() }) }),
  z.object({
    t: z.literal("revoke"),
    what: z.union([
      z.literal("all"), z.object({ pages: z.array(z.number().int()) }), z.object({ users: z.array(z.number().int()) }), z.object({ kinds: z.array(z.string()) }),
    ]),
  }),
  z.object({ t: z.literal("resync"), why: z.enum(["epoch", "floor", "too_many", "rights", "kinds", "lost"]) }),
  z.object({ t: z.literal("upgrade"), build: z.string(), compatible: z.boolean() }),
  z.object({ t: z.literal("bye"), retryMs: z.number().int() }),
]) as unknown as z.ZodType<WbEvent>;

export const workboardStreamResponseSchema = z.object({ events: z.array(workboardEventSchema) });

export type WorkboardRowsQuery = z.infer<typeof workboardRowsQuerySchema>;
export type WorkboardRowsResponse = z.infer<typeof workboardRowsResponseSchema>;
export type WorkboardStreamQuery = z.infer<typeof workboardStreamQuerySchema>;
export type WorkboardStreamResponse = z.infer<typeof workboardStreamResponseSchema>;

const errors = {
  400: errorResponseSchema, 401: errorResponseSchema, 403: errorResponseSchema, 404: errorResponseSchema, 503: errorResponseSchema,
} as const;

const WHO = "Any session; ChatGoose's device token with `scope=narrow` alone: what its frame over the site is made of, the "
  + "person's own reports of the last days and the customs of their pages. Read-only, database only.";

export const workboardRowRouteSchemas = {
  workboardRows: {
    auth: { kind: "any" }, tags: ["client"],
    summary: "Workboard's rows the reader has, by parts, with the cursor the stream goes on from",
    description: `Usually up to 2,000 rows or 1 MB. A full Pulse page can take 4 MB, the first answer for an analytics period 4,000 rows or 4 MB. A single larger row travels alone. \`more\` asks for the next one. With \`since\` — what changed after it (\`changes\`). ${WHO}`,
    querystring: workboardRowsQuerySchema,
    response: { 200: workboardRowsResponseSchema, ...errors },
  },
  workboardStream: {
    auth: { kind: "any" }, tags: ["client"],
    summary: "What changed in the reader's rows after a cursor: a stream, or one JSON answer",
    description: "`accept: text/event-stream` — frames of three lines (`id` the cursor, `event`, `data` one event) until either side "
      + "closes; four of one session, 200 in all, more get the JSON form at once. Otherwise `{ events }`: as soon as there is something to say, "
      + `or when \`wait\` seconds have passed. ${WHO}`,
    querystring: workboardStreamQuerySchema,
    response: { 200: workboardStreamResponseSchema, ...errors },
  },
} as const;
