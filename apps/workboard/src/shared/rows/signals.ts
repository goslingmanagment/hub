import type { QueryClient, QueryKey } from "@tanstack/react-query";
import type { RowStore } from "./store.js";
import type { WorkboardLiveTopic } from "@agency_hub_core/contracts";
import { topicsOfKinds, WB_TOPICS, type WbKindName, type WireChange } from "@agency_hub_core/shared";

/**
 * What is still asked of Hub on the spot (a review, a conversation, the ledger's live word, a period before the rows begin)
 * hears of a change from the rows' own stream, and is asked for again.
 */

type Changes = readonly WireChange[] | "all";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;

interface Signal {
  /** The beginning of the query key; the longest one that fits a key is its rule. */
  read: QueryKey;
  /** The changes it is about: of a topic (every kind it stands for), or of one kind of rows. */
  of: readonly (WorkboardLiveTopic | WbKindName)[];
  /** The read of one object listens to that object's row alone: `row` — its key, `key` — of the read, past its beginning. */
  same?: (row: string, key: QueryKey) => boolean;
  /** A dear read is asked for again no more often than this. The change is not lost, it waits. */
  every?: number;
}

/** «Разбор»: the address names the shift's start to the minute. */
const ofShift: Signal["same"] = (row, [user, at]) => {
  const [of, started] = row.split(":");
  return of === String(user) && Math.abs(Date.parse(String(at)) - Number(started)) < MINUTE;
};

/**
 * A read that is not here is of what no row knows (notes, settings, «Обучение», the ledger's calculation of a payout: its
 * answer must not change under the person who copies it) and is asked for when it is opened.
 */
export const SIGNALS: readonly Signal[] = [
  // The frame
  { read: ["me"], of: ["people"] },
  { read: ["account", "start"], of: ["people", "shifts"] },
  // «Смены», «Мои смены», «Отчёты», «Сегодня»: a period before the rows begin, and what the ledger says on the spot
  { read: ["today", "shifts"], of: ["sales", "shifts", "report", "people"] },
  { read: ["team", "shift-sales"], of: ["sales", "shifts", "report", "people"] },
  { read: ["shifts", "report-notes"], of: ["sales", "report"], every: MINUTE },
  { read: ["shifts", "authorship"], of: ["shifts"], every: 5 * MINUTE },
  { read: ["my-shifts"], of: ["sales", "shifts", "report"] },
  { read: ["my-shifts", "report-notes"], of: ["sales", "report"], every: MINUTE },
  { read: ["my-shifts", "money"], of: ["report", "ledgerPay"], every: MINUTE },
  { read: ["shift-reports"], of: ["sales", "shifts", "report"], every: 30 * SECOND },
  { read: ["report"], of: ["sales", "shifts", "report", "sourceHealth", "ledgerPay", "ledgerReport"] },
  // «Разбор»
  { read: ["review", "shift"], of: ["shift"], every: MINUTE, same: ofShift },
  { read: ["review", "summary"], of: ["shift"], every: MINUTE, same: ofShift },
  { read: ["review", "report"], of: ["sales", "report"] },
  { read: ["review", "own-report"], of: ["sales", "report"] },
  // «Команда»
  { read: ["people"], of: ["people"] },
  { read: ["people", "summary"], of: ["sales", "shifts", "report", "people"], every: MINUTE },
  { read: ["people", "person-shifts"], of: ["sales", "shifts", "report", "people"], every: MINUTE },
  { read: ["people", "stats"], of: ["sales"], every: 2 * MINUTE },
  { read: ["people", "terms-hub-from"], of: ["ledgerPay"], every: MINUTE },
  // «Деньги»
  { read: ["payouts", "ledger"], of: ["ledgerPay"], every: MINUTE },
  { read: ["payouts", "reports"], of: ["ledgerReport"], every: MINUTE },
  // «Продажи», «Общаки», «Ждут вас», «Кастомы»
  { read: ["sales"], of: ["sales"], every: 3 * MINUTE },
  { read: ["sales", "list"], of: ["sales"] },
  { read: ["pot"], of: ["pot"] },
  { read: ["sale-claims"], of: ["sales", "matters"] },
  { read: ["reversal-deductions"], of: ["sales", "matters", "ledgerPay"], every: MINUTE },
  { read: ["customOrders"], of: ["customs"] },
  { read: ["customOrder"], of: ["customs"] },
  { read: ["pageFanChatPreview"], of: ["finding"] },
  // «Реактивация»
  { read: ["fanSourceHistory"], of: ["sourceFan"], same: (row, [, binding, fan]) => row === `${binding}:${fan}` },
];

function signalOf(key: QueryKey): Signal | null {
  let found: Signal | null = null;
  for (const signal of SIGNALS) {
    if (signal.read.every((part, index) => key[index] === part) && (found === null || signal.read.length > found.read.length)) found = signal;
  }
  return found;
}

export function topicsOf(changes: Changes): readonly WorkboardLiveTopic[] {
  return changes === "all" ? WB_TOPICS : topicsOfKinds(changes.map((change) => change.k));
}

/** A revocation is immediate. Shift reviews, conversations and other HTTP results
 * do not include the reader's grants in their keys. Ordinary paced invalidation
 * would keep the previous data visible, even through a failed refetch. */
export function watchReader(store: RowStore, screens: () => readonly { client: QueryClient; folded?: boolean }[]): () => void {
  let rights = store.base?.rights;
  let taken = store.taken;
  return store.watch({
    kinds: () => new Set(),
    wake() {
      const was = rights;
      rights = store.base?.rights;
      if (taken !== store.taken) {
        taken = store.taken;
        for (const { client, folded } of screens()) {
          // AuthGate keeps the current editor mounted while "me" refreshes in the background.
          for (const query of client.getQueryCache().getAll()) {
            if (query.queryKey[0] === "me") continue;
            // A report may have a seed and an observer may still be showing
            // a previous filter's result. A plain reset would keep both.
            for (const observer of [...query.observers]) {
              const { placeholderData, initialData, ...options } = observer.options;
              if (placeholderData !== undefined || initialData !== undefined) observer.setOptions(options);
            }
            query.reset();
            if (query.state.data !== undefined) query.setState({ data: undefined, dataUpdatedAt: 0, status: "pending" });
          }
          if (!folded) void client.refetchQueries({ type: "active", predicate: ({ queryKey }) => queryKey[0] !== "me" });
        }
      } else if (was !== undefined && was !== rights) {
        // A wider grant may change which pages a finding links to.
        for (const { client } of screens()) for (const key of ["pageFanChatPreview", "pageConversationPreview", "pageFanDetail", "pageFollowers"]) {
          void client.resetQueries({ queryKey: [key] });
        }
      }
    },
  });
}

export interface Rereader {
  /** A word of Hub, also one with nothing changed: what waited its turn is looked at again. */
  hear: (changes: Changes) => void;
}

/**
 * Asks again for what changed: the reads on the screen at once, the rest when they are next opened. A read on its way began
 * before the change and is not cut short, and a dear one has its pace (`every`): both are owed, and paid at a later word. A
 * hidden tab asks for nothing until it is seen.
 */
export function createRereader(client: QueryClient, options: { hidden: () => boolean; now?: () => number }): Rereader {
  const now = options.now ?? Date.now;
  /** The reads (`queryHash`) that changed and were not asked for again yet, each with its pace. */
  const owed = new Map<string, number>();
  const cache = client.getQueryCache();
  return {
    hear(changes) {
      if (changes.length > 0) {
        const told = changes === "all" ? null : new Set<string>([...topicsOf(changes), ...changes.map((change) => change.k)]);
        for (const { queryKey, queryHash } of cache.getAll()) {
          const signal = signalOf(queryKey);
          if (signal === null) continue;
          const { read, of, same, every = 0 } = signal;
          const moved = changes === "all" || told === null
            || (same === undefined ? of.some((one) => told.has(one)) : changes.some(({ k, i }) => of.includes(k) && same(i, queryKey.slice(read.length))));
          if (moved) owed.set(queryHash, every);
        }
      }
      if (owed.size === 0 || options.hidden()) return;
      const due = new Set<string>();
      for (const [hash, every] of owed) {
        const query = cache.get(hash);
        if (query) {
          const { fetchStatus, dataUpdatedAt, errorUpdatedAt } = query.state;
          const ripe = fetchStatus !== "fetching" && now() - Math.max(dataUpdatedAt, errorUpdatedAt) >= every;
          if (query.isActive() && !ripe) continue;
          due.add(hash);
        }
        owed.delete(hash);
      }
      if (due.size > 0) void client.invalidateQueries({ refetchType: "active", predicate: (query) => due.has(query.queryHash) });
    },
  };
}

// ─────────────────────────────────────────────────────────── The frame of several screens

const listeners = new Set<(changes: Changes) => void>();

/** A screen of the extension's frame has a cache of its own: it hears what changed. */
export function onChanges(listener: (changes: Changes) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function tellChanges(changes: Changes): void {
  for (const listener of [...listeners]) listener(changes);
}
