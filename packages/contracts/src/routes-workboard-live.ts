import { WB_TOPICS } from "@agency_hub_core/shared";
import { z } from "zod";

import { businessDate, errorResponseSchema } from "./primitives.ts";

/**
 * Workboard's live door and its menu read (the lean plan of 2026-12-23).
 *
 * **Live** (`workboardLive`, and `shiftReportLive` for the extension's «Отчёт»: one answer, two addresses). A tab asks
 * with the cursor it has and waits up to `wait` seconds; it is answered as soon as something the READER sees changed,
 * with the topics to read again. No event carries data: the tab reads the screens it has open as it always did. The
 * cursor says nothing about anyone else's activity, and one Hub does not know (of another process, of another way to look:
 * a print of the database, or Workboard's rows) simply reads as «everything changed».
 *
 * **Menu** (`workboardNav`): what Workboard's frame needs to draw the menu, in one small read.
 *
 * **Speed** (`workboardSpeed`): how long the screens take as the person waits for them, told by the site's tabs.
 */

/** What a screen is made of, as the live door names it (packages/shared, wb/topics.ts). */
export const WORKBOARD_LIVE_TOPICS = WB_TOPICS;

/** The longest wait, seconds. A hidden tab's; a visible one waits 10, the extension's frame does not wait (0). */
export const WORKBOARD_LIVE_MAX_WAIT_SECONDS = 25;

const liveQuery = z.object({
  /** The cursor of the last answer; absent — the first request: answered at once, nothing changed. */
  since: z.string().max(400).optional(),
  /** Seconds to wait for a change; 0 — answer now. */
  wait: z.coerce.number().int().min(0).max(WORKBOARD_LIVE_MAX_WAIT_SECONDS).default(0),
  /** The first request of a page: milliseconds from the navigation to the first numbers, for one line of the log. */
  open: z.coerce.number().int().min(0).max(600_000).optional(),
});

export const workboardLiveQuerySchema = liveQuery.extend({
  /** One visible page load, after the person's shift rows (or their empty state) were drawn. Never an address or an id. */
  journal: z.enum(["mine", "today"]).optional(),
  journalMs: z.coerce.number().int().min(0).max(600_000).optional(),
});

export const workboardLiveResponseSchema = z.object({
  /** For the next request's `since`. Opaque. */
  cursor: z.string(),
  /** The topics to read again; empty — nothing the reader sees changed. */
  changed: z.array(z.enum(WORKBOARD_LIVE_TOPICS)),
  /** The build of Workboard this Hub serves: another than the tab's own — load the page anew at the next move. */
  build: z.string(),
});

export const workboardNavResponseSchema = z.object({
  /** The person's name in the registry, else the login. */
  ownName: z.string(),
  /** A chatter's «Начало» with a step still open: it is in the menu and is the home. */
  newcomer: z.boolean(),
  /** «Обучение» has a page for the reader. */
  learn: z.boolean(),
  /** The reviewed traffic links the reader may open. */
  sources: z.number().int().nonnegative(),
  /** The pages of «Пульс» the reader may open. */
  pulsePages: z.number().int().nonnegative(),
  /** «Ждут вас», the number of the menu: the owner's is Workboard's part. `unknown` — a source could not be checked. */
  waitingCount: z.object({ value: z.number().int().nonnegative(), unknown: z.boolean() }),
  /** The first Moscow day the one rule of whose a sale is counts on the screens; null — off. */
  ruleFrom: businessDate.nullable(),
  /** Whether OnlyFans API is connected: the owner's full session alone; null for anyone else. */
  ofapiEnabled: z.boolean().nullable(),
  /** Whether the person (any login of theirs) has ever had a shift. */
  hasOwnShifts: z.boolean(),
});

const speedMs = z.number().int().min(0).max(60_000);

/** Told at most once a minute and when the page is left. */
export const workboardSpeedBodySchema = z.object({
  /** The tab's own; null — the page came without its rows. */
  build: z.string().min(1).max(40).nullable(),
  times: z.array(z.object({
    /** The route's pattern, `/shifts/:userId/:shiftStart`: no digit passes, so no address with an id in it does. */
    screen: z.string().max(80).regex(/^\/[a-z:?*/_-]*$/i),
    /**
     * What of the screen its address named, in words: the period (`week`, `past week`, `30 d`, `range`) and whose «Сегодня»
     * (`mine`, `team`). Never a date, a page or a person; empty — nothing.
     */
    view: z.string().max(30).regex(/^[a-z0-9 ]*$/),
    /** `open` — from the beginning of the page's navigation; `move` — from the press that led here. */
    kind: z.enum(["open", "move"]),
    /**
     * `drawn` — the window had no placeholder left; `left` — the person went to another screen, tab or page before that;
     * `timeout` — it still had one after a minute. The tab of an older build tells of the drawn ones alone, and does not say so.
     */
    ended: z.enum(["drawn", "left", "timeout"]).default("drawn"),
    /** Until it ended. */
    ms: speedMs,
    /** Of them, on the screen already drawn: what was still asked of Hub. */
    waitMs: speedMs,
  })).min(1).max(100),
});

export type WorkboardSpeedBody = z.infer<typeof workboardSpeedBodySchema>;
export type WorkboardLiveTopic = (typeof WORKBOARD_LIVE_TOPICS)[number];
export type WorkboardLiveQuery = z.infer<typeof workboardLiveQuerySchema>;
export type WorkboardLiveResponse = z.infer<typeof workboardLiveResponseSchema>;
export type WorkboardNavResponse = z.infer<typeof workboardNavResponseSchema>;

const liveErrors = {
  400: errorResponseSchema, 401: errorResponseSchema, 403: errorResponseSchema, 404: errorResponseSchema, 503: errorResponseSchema,
} as const;

const LIVE = "Answered as soon as something the reader sees changed after `since`, or when `wait` seconds have passed. More than "
  + "four waits of one session (or 200 in all) are answered at once. 503 while the database does not say what changed: the caller "
  + "goes back to asking on a timer. Read-only, database only.";

export const workboardLiveRouteSchemas = {
  workboardLive: {
    auth: { kind: "any-session" }, tags: ["client"],
    summary: "Which of the reader's Workboard topics changed: a long poll",
    description: LIVE,
    querystring: workboardLiveQuerySchema,
    response: { 200: workboardLiveResponseSchema, ...liveErrors },
  },
  shiftReportLive: {
    auth: { kind: "any" }, tags: ["client"],
    summary: "Which of the reader's Workboard topics changed: the extension's «Отчёт» and «Кастомы»",
    description: "`workboardLive` under the address the released extension may call; any session or the chat extension's device token. "
      + `The extension asks with \`wait=0\`. ${LIVE}`,
    querystring: liveQuery,
    response: { 200: workboardLiveResponseSchema, ...liveErrors },
  },
  workboardNav: {
    auth: { kind: "any-session" }, tags: ["client"],
    summary: "What Workboard's menu shows for the reader: their name, «Начало», «Обучение», «Ждут вас» and the rest, in one read",
    description: "Any session; read-only, database only. No money, no names but the reader's own.",
    response: { 200: workboardNavResponseSchema, 401: errorResponseSchema, 403: errorResponseSchema },
  },
  workboardSpeed: {
    auth: { kind: "any-session" }, tags: ["client"],
    summary: "How long Workboard's screens took in the caller's tab",
    description: "Told by the site's visible tabs, in batches. Route patterns and milliseconds only; whose they are is the session's. "
      + "Kept 30 days, read by `cli workboard:speed`.",
    body: workboardSpeedBodySchema,
    response: { 200: z.object({ ok: z.literal(true) }), 400: errorResponseSchema, 401: errorResponseSchema, 403: errorResponseSchema },
  },
} as const;
