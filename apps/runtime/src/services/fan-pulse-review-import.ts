import { savePulseReviews, type Database } from "@agency_hub_core/db";
import { z } from "zod";
import { pulseAssessment } from "./fan-pulse-review.ts";

const id = z.number().int().positive();
const batch = z.array(z.object({
  page: id, label: z.string().min(1).max(128), platform: z.enum(["fansly", "onlyfans"]),
  member: id, conversation: z.string().regex(/^\d{1,40}$/u), assessment: pulseAssessment,
}).strict()).min(1).max(5000);

export function importPulseReviews(db: Database, input: unknown, apply: boolean) {
  const values = batch.parse(input);
  const keys = new Set(values.map((x) => `${x.page}/${x.member}`));
  if (keys.size !== values.length || values.some((v) => (v.assessment.checkpoint?.at ?? 0) > Date.now() / 1000)) {
    throw new Error("Duplicate member or future checkpoint");
  }
  return savePulseReviews(db, values, apply);
}

