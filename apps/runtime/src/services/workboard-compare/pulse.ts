import { sql } from "drizzle-orm";

import type { Database, PulsePage } from "@agency_hub_core/db";
import { PULSE_QUEUES, pulseQueueCounts } from "@agency_hub_core/shared";

import type { AppContext } from "../../bootstrap.ts";
import { pulseList, readFanPulseCounts, readFanPulsePaged, type PulseKeep } from "../fan-pulse.ts";
import { exceptAll, type CompareResult } from "./index.ts";

/**
 * `workboard:compare`'s `pulse`: a page of «Пульс» as its whole list has it (`pulseList`, no memory) against its counters
 * (`readFanPulseCounts`) and its queue in parts (`readFanPulsePaged`), for two viewers — one of every page, one of this
 * page alone. Both viewers' parts and counters go through ONE memory of the page (`PulseKeep`), as on the api: a row or
 * a count of one viewer's other pages reaching the other's answer is a difference here.
 *
 * Every reading is of one snapshot (`db` is its transaction) and of one moment (`atOneMoment`): a row counts its times
 * from now, and two readings a second apart would differ by themselves.
 */

export interface PulseViewer { user: number; related: number[] }

const PART = 200;

/** Two viewers of the page: one of `every` page, one of this page alone; the logins that sent on it the most lately. */
export async function pulseViewersOf(db: Database, page: number, every: readonly number[]): Promise<PulseViewer[]> {
  const senders = (await db.execute<{ user_id: string }>(sql`
    select user_id from client_send_attributions
    where page_id = ${page} and user_id is not null and observed_at >= now() - interval '3 days'
    group by user_id order by count(*) desc, user_id limit 2`)).rows.map((row) => Number(row.user_id));
  // Nobody sent lately: a login of nobody, whose own messages are none.
  return [{ user: senders[0] ?? 0, related: [...every] }, { user: senders[1] ?? senders[0] ?? 0, related: [page] }];
}

/** `read` with the process's clock standing at `now`: this command does nothing else beside it. */
export async function atOneMoment<T>(now: number, read: () => Promise<T>): Promise<T> {
  const clock = Date.now;
  Date.now = () => now;
  try {
    return await read();
  } finally {
    Date.now = clock;
  }
}

export async function comparePulseViewers(
  db: Database,
  input: { page: PulsePage; viewers: readonly PulseViewer[]; config: AppContext["config"]; now: number },
): Promise<CompareResult> {
  const { page } = input;
  // The three reads take the database and the key of the cursors, nothing else of the app.
  const app = { db, config: input.config } as AppContext;
  const kept = new Map<string, Promise<unknown>>();
  const one = <T>(key: string, load: () => Promise<T>): Promise<T> => {
    if (!kept.has(key)) kept.set(key, load());
    return kept.get(key) as Promise<T>;
  };
  const keep: PulseKeep = { core: one, recurring: one };
  const result: CompareResult = { rows: 0, onlyOld: 0, onlyNew: 0, oldMs: 0, newMs: 0 };
  return atOneMoment(input.now, async () => {
    for (const viewer of input.viewers) {
      const started = performance.now();
      const { rows, calibration, ...standings } = await pulseList(app, page, viewer.user, viewer.related);
      const whole = performance.now();
      const { pages: [counted] } = await readFanPulseCounts(app, { ...viewer, pages: [page] }, { keep });
      const parts: Array<Awaited<ReturnType<typeof readFanPulsePaged>>> = [];
      for (let cursor: string | null | undefined; cursor !== null; cursor = parts.at(-1)!.next) {
        parts.push(await readFanPulsePaged(app, page, viewer, { queue: "all", limit: PART, cursor }, { keep }));
      }
      const read = performance.now();
      const counts = {
        ...standings, fans: rows.length, chats: rows.filter((row) => row.hasChat).length,
        visibleChats: rows.filter((row) => PULSE_QUEUES.all(row) && row.hasChat).length, counts: pulseQueueCounts(rows, input.now),
      };
      const shown = rows.filter((row) => PULSE_QUEUES.all(row));
      const sorted = (value: object) => Object.entries(value).sort(([a], [b]) => a.localeCompare(b));
      const difference = exceptAll(
        [...shown, calibration, sorted(counts), ...parts.map(() => shown.length)],
        [...parts.flatMap((part) => part.rows), parts[0]!.calibration, sorted(counted!), ...parts.map((part) => part.matched)],
      );
      result.rows += shown.length;
      result.onlyOld += difference.onlyOld;
      result.onlyNew += difference.onlyNew;
      result.oldMs += whole - started;
      result.newMs += read - whole;
    }
    return result;
  });
}
