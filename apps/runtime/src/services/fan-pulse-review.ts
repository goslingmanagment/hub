import type { FanPulseReview } from "@agency_hub_core/contracts";
import { savePulseReviews, type Database, type PulseEvent } from "@agency_hub_core/db";
import { z } from "zod";

const second = z.number().int().positive();
const assessment = z.object({
  at: second, incoming: second.or(z.literal(0)), outgoing: second.or(z.literal(0)),
  caution: z.enum(["budget", "space", "consent", "approval", "complaint", "promise", "attachment", "occasion", "thanks"]).nullable(),
  guarded: z.boolean(), scope: z.enum(["normal", "money", "occasion", "space"]),
  disposition: z.enum(["hold", "done", "check", "answer", "team", "live", "back"]),
  kind: z.enum(["pause", "return", "topic", "social", "agreement", "question", "boundary", "promise", "approval", "feedback"]).nullable(),
  intent: z.enum(["repeat", "reader", "closing", "thin", "thanks", "comeback", "omitted", "questions",
    "reply", "conversation", "fresh", "promise", "slow", "space"]).nullable(),
  ack: second.nullable(),
  checkpoint: z.object({
    at: second, prior: z.enum(["now", "team", "answer", "check", "skip"]),
    outcome: z.enum(["care", "answer", "check", "pause", "later", "reader"]).nullable(),
  }).strict().nullable(),
}).strict().refine((x) => Math.max(x.incoming, x.outgoing, x.ack ?? 0) <= x.at);
const batch = z.array(z.object({
  page: second, label: z.string().min(1).max(128), platform: z.enum(["fansly", "onlyfans"]),
  member: second, conversation: z.string().regex(/^\d{1,40}$/u), assessment,
}).strict()).min(1).max(5000);

export function importPulseReviews(db: Database, input: unknown, apply: boolean) {
  const values = batch.parse(input);
  const keys = new Set(values.map((x) => `${x.page}/${x.member}`));
  if (keys.size !== values.length || values.some((v) => (v.assessment.checkpoint?.at ?? 0) > Date.now() / 1000)) {
    throw new Error("Duplicate member or future checkpoint");
  }
  return savePulseReviews(db, values, apply);
}

const iso = (s: number) => new Date(s * 1000).toISOString();
const sec = (ms: number) => Math.floor(ms / 1000);
type Evidence = {
  incoming: number; outgoing: number; paid: number; task: number; tip: number; behind: boolean; blocked: boolean; partial: boolean; holes: (number | null)[];
};

/** The frozen set survives a change of risk group. Sequence is descriptive, not credit for a return. */
export function readPulseReview(data: unknown, events: PulseEvent[], now: number, w: Evidence) {
  if (!data) return null;
  const facts = assessment.parse(data);
  const { at, guarded, scope, disposition, checkpoint: cut } = facts;
  const changed = w.blocked || w.behind || sec(w.incoming) !== facts.incoming || sec(w.outgoing) !== facts.outgoing
    || sec(Math.max(w.paid, w.tip, w.task)) > at;
  const expired = now >= at * 1000 + 86_400_000;
  const review: FanPulseReview = { changed, expired, at: iso(at), scope, guarded, disposition, caution: facts.caution, checkpoint: null };
  if (cut && cut.at <= sec(now)) {
    const turns = events.filter(([at, kind]) => sec(at) > cut.at && (kind === "in" || kind === "out"));
    const fan = turns.find((e) => e[1] === "in")?.[0];
    const sent = turns.find((e) => e[1] === "out");
    const team = sent?.[0];
    const goal = events.find((e) => sec(e[0]) > cut.at && e[1] === "fundraiser" && e[0] <= (turns[0]?.[0] ?? now));
    const gap = w.blocked || w.behind || sec(now) - cut.at >= 175 * 86400
      || w.holes.some((at) => at === null || sec(at) >= cut.at && at <= (fan && team ? Math.max(fan, team) : now))
      || (w.partial && sec(events[0]?.[0] ?? now) > cut.at)
      || turns.some((e) => e[5] && e[0] <= Math.max(fan ?? 0, team ?? 0));
    review.checkpoint = {
      at: iso(cut.at), prior: cut.prior, outcome: cut.outcome,
      fundraiser: goal ? new Date(goal[0]).toISOString() : null,
      first: gap || (fan && fan === team) ? "ambiguous" : !fan && !team ? "quiet" : fan && (!team || fan < team) ? "fan" : "team",
      fan: fan ? new Date(fan).toISOString() : null, team: team ? new Date(team).toISOString() : null, author: sent?.[2] ?? null,
    };
  }
  return { review, facts };
}
export type PulseAssessment = ReturnType<typeof readPulseReview>;
