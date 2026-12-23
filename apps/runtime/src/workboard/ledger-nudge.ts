import type { AppContext } from "../bootstrap.ts";
import { nudgeLedger, type LedgerFeed } from "../services/ledger-payouts.ts";

/**
 * The ledger hears of a change in Hub at once, and not at its next job. The change is known from the marks of the `work`
 * lane: they are committed with the data whoever wrote it, so no writer has to remember to call, and a nudge never comes
 * before the commit. The ledger answers with its own change, which the mirror (ledger-mirror.ts) brings back.
 */

/** What a write to a table changes in the feeds the ledger reads. Not here: drafts (`shift_handins`) and the schedule, which no feed carries; chargebacks, which have their own call (`pingLedgerClawbacksSync`). */
const FEED_OF: Readonly<Record<string, LedgerFeed>> = {
  sale_homes: "saleHomes",
  sale_owner_decisions: "decisions",
  shift_handin_versions: "reports",
  pot_distributions: "pots",
  pot_distribution_parts: "pots",
  people: "team",
  person_logins: "team",
  person_pay_terms: "team",
  person_rights: "team",
  person_working_pages: "team",
};

/** A decision moves several tables, a morning's report dozens of sales: one call for all of it. */
const GATHER_MS = 2_000;

export interface LedgerNudge {
  /** Marks of these tables were taken. */
  heard(tables: readonly string[]): void;
  stop(): Promise<void>;
}

/** One call at a time; what changes meanwhile goes with the next. */
export function startLedgerNudge(app: Pick<AppContext, "config" | "logger">, options: { fetchImpl?: typeof fetch } = {}): LedgerNudge {
  const asked = new Set<LedgerFeed>();
  const stopping = new AbortController();
  let gathering: NodeJS.Timeout | null = null;
  let flying: Promise<void> | null = null;
  let failing = false;

  const send = async () => {
    const feeds = [...asked];
    asked.clear();
    const answer = await nudgeLedger(app, feeds, { ...options, signal: stopping.signal });
    if (answer === "failed" && !failing && !stopping.signal.aborted) {
      app.logger.warn({ feeds }, "The ledger could not be asked to read Hub's feeds now; its own jobs will");
    }
    failing = answer === "failed";
  };
  const gather = () => {
    if (gathering !== null || flying !== null || asked.size === 0 || stopping.signal.aborted) return;
    gathering = setTimeout(() => {
      gathering = null;
      flying = send().finally(() => {
        flying = null;
        gather();
      });
    }, GATHER_MS);
  };
  return {
    heard(tables) {
      for (const table of tables) {
        const feed = FEED_OF[table];
        if (feed !== undefined) asked.add(feed);
      }
      gather();
    },
    async stop() {
      stopping.abort();
      if (gathering !== null) clearTimeout(gathering);
      await flying;
    },
  };
}
