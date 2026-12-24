import { sql } from "drizzle-orm";

import type { WbShiftReport } from "@agency_hub_core/shared";

import type { AppContext } from "../../../bootstrap.ts";
import type { HumanAuthPrincipal } from "../../auth.ts";
import { ForbiddenError, NotFoundError } from "../../errors.ts";
import { readReportAt } from "../../shift-handins.ts";
import { handinActorOf, subjectOf } from "../../shift-report-draft.ts";
import { pressHashesOf, reportFor } from "../../shift-report-read.ts";
import type { RowsAsk } from "./check.ts";

/** Every shift of these days, the gone ones and those of pages the reader has not: what they may not open is an answer too. */
export async function shiftsAsked({ app, days }: RowsAsk): Promise<{ shiftId: number; userId: number; listed: boolean; pageIds: number[] }[]> {
  const shifts = await app.db.execute<{ id: string; user_id: string; listed: boolean; page_ids: string[] }>(sql`
    select s.id::text as id, s.user_id::text as user_id, s.state in ('going', 'closed') as listed,
           array(select p.id::text from jsonb_array_elements(s.pages) as page join pages p on p.label = page ->> 'pageLabel') as page_ids
      from shifts s where s.report_date = any(${sql.param([...days])}::date[]) order by s.started_at desc, s.id desc`);
  return shifts.rows.map((row) => ({ shiftId: Number(row.id), userId: Number(row.user_id), listed: row.listed, pageIds: row.page_ids.map(Number) }));
}

/**
 * The report without the ledger's word and the browsers' (`withLiveParts` puts them into either answer), and with the
 * hashes its person's presses are checked by, of the rows alone in an answer: null — there is none, or this reader may
 * not open it.
 */
export async function reportOfTables(app: AppContext, principal: HumanAuthPrincipal, shiftId: number, now: Date): Promise<WbShiftReport | null> {
  try {
    const subject = await subjectOf(app.db, shiftId, { allowGoneWithReport: true });
    const { report, reader, facts } = await readReportAt(app, handinActorOf(principal), subject, now);
    return reader.access === "own" ? { ...report, ...pressHashesOf(facts, reportFor(facts, reader).lines) } : report;
  } catch (error) {
    if (error instanceof NotFoundError || error instanceof ForbiddenError) return null;
    throw error;
  }
}
