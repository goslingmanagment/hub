import { z } from "zod";

import { intId, isoTimestamp, mills } from "./primitives.ts";

const counter = z.number().int().nonnegative();
export const fanSourceSchema = z.object({
  binding: intId, title: z.string(), pageLabel: z.string(), account: z.string(),
});
export const fanSourceAnalysisSchema = z.object({
  group: z.enum(["reply", "check", "lead", "tech", "first", "quiet", "end", "rest", "unknown"]),
  rank: counter, title: z.string().min(1).max(180), reason: z.string().max(1200), action: z.string().max(800),
  evidence: z.array(z.object({ ref: z.string().max(120), label: z.string().max(160) })).max(40),
}).strict();
const version = z.string().regex(/^[a-f0-9]{32}$/);
export const fanSourcePreferencesSchema = z.object({
  stars: z.array(intId).max(5000),
  seen: z.record(z.string().regex(/^\d+$/), version).refine((seen) => Object.keys(seen).length <= 5000),
  notes: z.record(z.string().regex(/^\d+$/), z.string().max(1500)).refine((notes) => Object.keys(notes).length <= 500),
  lists: z.array(z.object({ name: z.string().trim().min(1).max(48), members: z.array(intId).max(5000) }).strict()).max(50),
}).strict().refine((p) => JSON.stringify(p).length <= 200_000);
export const fanSourceViewSchema = z.object({ revision: counter, preferences: fanSourcePreferencesSchema }).strict();
export const fanSourceHoldSchema = z.object({
  action: z.enum(["open", "later"]), mine: z.boolean(), by: z.string(), until: isoTimestamp,
});
export const fanSourceHoldBodySchema = z.strictObject({
  version, revision: counter, action: z.enum(["open", "later", "release"]),
});
export const fanSourceHoldResultSchema = z.object({
  revision: counter, hold: fanSourceHoldSchema.nullable(),
  chat: z.object({ account: z.string().regex(/^[1-9]\d{0,29}$/), fan: z.string().regex(/^[1-9]\d{0,29}$/) }).nullable(),
});
const sourceWorkSchema = z.object({
  kind: z.enum(["reply", "first", "follow", "check", "wait", "stop", "closed"]),
  reason: z.enum(["incoming", "no_contact", "after_hi", "quiet", "review", "ended", "restricted",
    "opt_out", "dismissed", "unknown", "catching_up", "busy", "recent", "attempt", "handoff", "no_request"]),
  until: isoTimestamp.nullable(), colleague: z.string().nullable(),
  revision: counter, hold: fanSourceHoldSchema.nullable(),
});
export type FanSourceWork = z.infer<typeof sourceWorkSchema>;
export type FanSourceHoldBody = z.infer<typeof fanSourceHoldBodySchema>;
export type FanSourceHoldResult = z.infer<typeof fanSourceHoldResultSchema>;
export const fanSourceRowSchema = z.object({
  id: intId, number: intId, ref: z.string(), name: z.string(), handle: z.string(),
  started: isoTimestamp.nullable(), linked: isoTimestamp, closed: isoTimestamp.nullable(),
  basis: z.enum(["single", "multi", "prior", "unknown"]), online: isoTimestamp.nullable(),
  status: z.string().nullable(), incoming: counter, outgoing: counter, messages: counter, before: counter,
  last: isoTimestamp.nullable(), side: z.enum(["fan", "us", "hi"]).nullable(), sender: z.string().nullable(),
  lastIn: isoTimestamp.nullable(), firstOut: isoTimestamp.nullable(), firstSender: z.string().nullable(),
  lastOut: isoTimestamp.nullable(), lastSender: z.string().nullable(), lastHi: z.boolean(),
  personal: counter, today: z.boolean(), mineToday: z.boolean(), work: sourceWorkSchema,
  firstHi: z.boolean(), payments: counter, netMills: mills, lastPaid: isoTimestamp.nullable(),
  arrival: z.array(z.string()), next: z.array(z.string()), version,
  reviewedAt: isoTimestamp.nullable(), analysis: fanSourceAnalysisSchema.nullable(),
  analysisOrigin: z.enum(["review", "automatic"]), waitingSince: isoTimestamp.nullable(), archiveBehind: z.boolean(),
});
export const fanSourceMessageSchema = z.object({
  ref: z.string(), at: isoTimestamp, kind: z.enum(["fan", "us", "hi", "bulk", "deleted", "service"]),
  sender: z.string().nullable(), text: z.string(), tipText: z.string(), reply: z.string().nullable(),
  tipMills: mills.nullable(), priceMills: mills.nullable(), media: z.array(z.string()),
});
const fanSourceSyncSchema = z.object({
  cadenceSeconds: z.number().int().positive(),
  state: z.enum(["ready", "waiting", "late", "unknown"]),
});
export const fanSourceBoardSchema = z.object({
  source: fanSourceSchema, chatReady: z.boolean(), asOf: isoTimestamp, walkedAt: isoTimestamp.nullable(),
  roster: fanSourceSyncSchema, dialogs: fanSourceSyncSchema.extend({ at: isoTimestamp.nullable() }),
  rows: z.array(fanSourceRowSchema), view: fanSourceViewSchema,
});
export const fanSourceHistorySchema = z.object({
  member: intId, version, messages: z.array(fanSourceMessageSchema),
  payments: z.array(z.object({ at: isoTimestamp, netMills: mills, tip: z.boolean() })),
  periods: z.array(z.object({ started: isoTimestamp.nullable(), closed: isoTimestamp.nullable() })),
});
export type FanSource = z.infer<typeof fanSourceSchema>;
export type FanSourceAnalysis = z.infer<typeof fanSourceAnalysisSchema>;
export type FanSourceBoard = z.infer<typeof fanSourceBoardSchema>;
export type FanSourceRow = z.infer<typeof fanSourceRowSchema>;
export type FanSourceView = z.infer<typeof fanSourceViewSchema>;
export type FanSourceHistory = z.infer<typeof fanSourceHistorySchema>;
export type FanSourceMessage = z.infer<typeof fanSourceMessageSchema>;
