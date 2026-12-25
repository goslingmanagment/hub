import { MASS_SEND_MIN_CHATS } from "@agency_hub_core/contracts";
import { listAllAutomatedTexts, listDirectSends, listInputMinutes, type Database, type PageStretch } from "@agency_hub_core/db";
import { autoOpenings } from "./automated-texts.ts";
import type { RuleSale } from "./sale-rule.ts";

type Minute = Awaited<ReturnType<typeof listInputMinutes>>[number];
type Send = Awaited<ReturnType<typeof listDirectSends>>[number];
const people = (activity: Minute[]) => [...new Map(activity.map((m) => [m.personId ?? -m.userId, m])).values()];
const MINUTE = 60_000;
const LOOKBACK = 120 * MINUTE;

/** The pages' direct sends of `stretches`; `automatedTexts` — `listAllAutomatedTexts`, read already. */
async function directSends(db: Database, stretches: readonly PageStretch[], automatedTexts?: readonly string[]) {
  return listDirectSends(db, { stretches, openings: autoOpenings(automatedTexts ?? await listAllAutomatedTexts(db)), burstMinFans: MASS_SEND_MIN_CHATS });
}

export async function sendCoverage(db: Database, pages: readonly { id: number; pageLabel: string }[], minutes: number, to = new Date()) {
  const from = new Date(to.getTime() - minutes * MINUTE);
  const window = { pages: pages.map((p) => p.id), from, to };
  const messages = await directSends(db, window.pages.map((pageId) => ({ pageId, from, to })));
  const activity = await listInputMinutes(db, window);
  return {
    from: from.toISOString(), to: to.toISOString(),
    pages: pages.map(({ id, pageLabel }) => {
      const sends = messages.filter((m) => m.pageId === id);
      const attributed = sends.filter((m) => m.authored).length;
      const active = people(activity.filter((m) => m.pageId === id)).map(({ code, name }) => ({ code, name }));
      return { pageLabel, direct: sends.length, attributed, missing: sends.length - attributed, active };
    }),
  };
}

/** The first index of the ascending `at` whose value is not below `value` (`lowerBound`), or is above it (`upperBound`). */
function boundOf(at: readonly number[], isBefore: (one: number) => boolean): number {
  let low = 0;
  let high = at.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (isBefore(at[middle]!)) low = middle + 1;
    else high = middle;
  }
  return low;
}
const lowerBound = (at: readonly number[], value: number) => boundOf(at, (one) => one < value);
const upperBound = (at: readonly number[], value: number) => boundOf(at, (one) => one <= value);

/** Rows by page, each page's in their order by time (as both reads answer). */
function byPage<T extends { pageId: number; at: number }>(rows: readonly T[]): Map<number, { at: number[]; rows: T[] }> {
  const pages = new Map<number, { at: number[]; rows: T[] }>();
  for (const row of rows) {
    let page = pages.get(row.pageId);
    if (page === undefined) pages.set(row.pageId, page = { at: [], rows: [] });
    page.at.push(row.at);
    page.rows.push(row);
  }
  return pages;
}

// A gap is page-wide: more than half of the page's direct sends in the two hours before the sale have no author.
// Neither a minute nor a suggested person is evidence of a message's author.
export async function saleGaps(db: Database, sales: readonly Pick<RuleSale, "ref" | "occurredAt" | "pageId">[], automatedTexts?: readonly string[]) {
  const gaps = new Map<number, { missing: Send[]; active: Minute[]; suggestion: Minute | null }>();
  const scoped = sales.filter((s) => s.pageId !== null);
  if (!scoped.length) return gaps;
  const windowOf = (of: readonly { occurredAt: number; pageId: number | null }[]) => {
    const times = of.map((s) => s.occurredAt);
    return {
      pages: [...new Set(of.map((s) => s.pageId!))],
      from: new Date(Math.min(...times) - LOOKBACK), to: new Date(Math.max(...times) + 1),
    };
  };
  const before = scoped.map(({ pageId, occurredAt }) => ({ pageId: pageId!, from: new Date(occurredAt - LOOKBACK), to: new Date(occurredAt + 1) }));
  const sends = new Map([...byPage(await directSends(db, before, automatedTexts))].map(([pageId, page]) => {
    // missed[i]: how many of the page's first i sends have no author.
    const missed = [0];
    for (const send of page.rows) missed.push(missed.at(-1)! + (send.authored ? 0 : 1));
    return [pageId, { ...page, missed }] as const;
  }));
  const found = scoped.flatMap((sale) => {
    const page = sends.get(sale.pageId!);
    if (page === undefined) return [];
    const low = lowerBound(page.at, sale.occurredAt - LOOKBACK);
    const high = upperBound(page.at, sale.occurredAt);
    if ((page.missed[high]! - page.missed[low]!) * 2 <= high - low) return [];
    return [{ ...sale, missing: page.rows.slice(low, high).filter((m) => !m.authored) }];
  });
  // Who was at the page is asked for the gaps alone, and most reads find none.
  if (!found.length) return gaps;
  const activity = byPage(await listInputMinutes(db, windowOf(found)));
  for (const { pageId, occurredAt, ref, missing } of found) {
    const page = activity.get(pageId!);
    const active = page === undefined ? [] : page.rows.slice(
      lowerBound(page.at, Math.floor((occurredAt - LOOKBACK) / MINUTE) * MINUTE), upperBound(page.at, occurredAt),
    );
    const candidates = people(active);
    gaps.set(Number(ref), { missing, active, suggestion: candidates.length === 1 ? candidates[0]! : null });
  }
  return gaps;
}
