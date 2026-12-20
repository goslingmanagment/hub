import { z } from "zod";

import { intId, isoTimestamp, mills } from "./primitives.ts";

const count = z.number().int().nonnegative();
const instant = isoTimestamp.nullable();
const page = z.object({
  pageLabel: z.string(), model: z.string(), account: z.string(), platform: z.enum(["fansly", "onlyfans"]),
});

/** A signal invites inspection. It never gives permission to contact someone or acquire a turn. */
export const fanPulsePagesSchema = z.object({ pages: z.array(page) });
const row = z.object({
  member: intId, ref: z.string(), name: z.string(), handle: z.string().nullable(), rank: intId.nullable(),
  grossMills: mills, version: z.string(), subscribed: z.boolean(), seenAt: instant, hasChat: z.boolean(), partial: z.boolean(),
  account: z.enum(["seen", "blocked", "deleted", "unchecked", "unknown", "legacy"]), checkedAt: instant,
  queue: z.object({ name: z.string(), mine: z.boolean(), by: z.string().nullable(), leased: z.boolean() }).nullable(),
  lastIn: instant, lastOut: instant, author: z.string().nullable(), lastPaid: instant,
  lastTip: instant, lastTaskAt: instant, lastQuestion: instant, recentReturn: z.boolean(),
  daily: z.array(count), // 14 MSK days, ending today, incoming conversation only.
  gaps: z.array(count), median: z.number().nullable(), payMedian: z.number().nullable(),
  restarts: count, answered: count, attempts: count,
  signal: z.enum(["fade", "lost", "soon", "pay", "quiet", "start", "stable", "few", "archive", "never", "missing"]),
  important: z.boolean(), reviewAt: instant,
  lane: z.enum(["answer", "personal", "return", "check", "wait", "hold", "archive"]),
  reason: z.enum(["access", "history", "boundary", "unknown", "queued", "dispatch", "hold", "order", "chargeback",
    "elsewhere", "repeat", "question", "paid", "tip", "waiting", "rhythm", "recent", "low", "inactive", "review", "early"]),
});
export const fanPulseListSchema = z.object({
  page, asOf: isoTimestamp, total: count, loaded: count, legacy: count, service: count, awards: count,
  zero: count, rows: z.array(row),
});
export const fanPulseHistorySchema = z.object({
  member: intId, before: z.string().nullable(), asOf: isoTimestamp,
  messages: z.array(z.object({
    id: z.string(), at: isoTimestamp, kind: z.enum(["fan", "us", "tip", "mass", "deleted", "pending"]),
    sender: z.string().nullable(), text: z.string(), media: count, priceMills: mills.nullable(),
  })),
});
export type FanPulsePage = z.infer<typeof page>;
export type FanPulseList = z.infer<typeof fanPulseListSchema>;
export type FanPulseRow = z.infer<typeof row>;
export type FanPulseHistory = z.infer<typeof fanPulseHistorySchema>;
