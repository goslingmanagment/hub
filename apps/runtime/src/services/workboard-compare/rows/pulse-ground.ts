import type { Database, PulsePage, PulsePageBurst } from "@agency_hub_core/db";
import { sql } from "drizzle-orm";

import type { AppContext } from "../../../bootstrap.ts";
import type { HumanAuthPrincipal } from "../../auth.ts";
import { midnightOf } from "../../fan-pulse-metrics.ts";
import { pulseBurstsWithLive, pulsePageFor, pulsePages, type PulseGround } from "../../fan-pulse.ts";
import type { RowsAsk } from "./check.ts";

/** The mailings of a page, counted once a snapshot: every question about any of the model's pages takes them. */
const counted = new WeakMap<Database, Map<string, Promise<PulsePageBurst[]>>>();

/** What the rows of a page rest on and the old reads do not (`PulseGround`). */
export async function pulseGround(db: Database, page: number, related: readonly number[], now: Date): Promise<PulseGround> {
  const known = counted.get(db) ?? new Map<string, Promise<PulsePageBurst[]>>();
  counted.set(db, known);
  const bursts: PulsePageBurst[] = [];
  for (const id of new Set([page, ...related])) {
    const key = `${id}:${now.getTime()}`;
    if (!known.has(key)) known.set(key, pulseBurstsWithLive(db, id, now.getTime()));
    bursts.push(...await known.get(key)!);
  }
  const presence = await db.execute<{ doc: Record<string, string> }>(sql`select doc from wb_rows where kind = 'presence' and key = ${String(page)} and not deleted`);
  return { calibrateAt: midnightOf(now.getTime()), seen: presence.rows[0]?.doc ?? {}, bursts };
}

/** A page of the question for this reader, with what its rows rest on. */
export async function pulseAskedPage(app: AppContext, principal: HumanAuthPrincipal, pageLabel: string, now: Date): Promise<{
  page: PulsePage; user: number; related: number[]; ground: PulseGround;
}> {
  const asked = await pulsePageFor(app, principal, pageLabel);
  return { ...asked, ground: await pulseGround(app.db, asked.page.id, asked.related, now) };
}

/** The pages of «Пульс» this reader has. */
export const pulseLabelsOf = async ({ app, principal }: Pick<RowsAsk, "app" | "principal">): Promise<string[]> =>
  (await pulsePages(app, principal)).pages.map((page) => page.pageLabel);
