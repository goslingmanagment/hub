import { MASS_SEND_MIN_CHATS } from "@agency_hub_core/contracts";
import { listDirectSends, listInputMinutes, type Database } from "@agency_hub_core/db";
import { readAutomatedSentTexts } from "./automated-texts.ts";
import type { RuleSale } from "./sale-rule.ts";

type Minute = Awaited<ReturnType<typeof listInputMinutes>>[number];
type Send = Awaited<ReturnType<typeof listDirectSends>>[number];
const people = (activity: Minute[]) => [...new Map(activity.map((m) => [m.personId ?? -m.userId, m])).values()];
const MINUTE = 60_000;
const LOOKBACK = 120 * MINUTE;

async function facts(db: Database, input: { pages: number[]; from: Date; to: Date }) {
  const automatedTexts = await readAutomatedSentTexts(db, input);
  const messages = await listDirectSends(db, { ...input, automatedTexts, burstMinFans: MASS_SEND_MIN_CHATS });
  const activity = await listInputMinutes(db, input);
  return { messages, activity };
}

export async function sendCoverage(db: Database, pages: readonly { id: number; pageLabel: string }[], minutes: number, to = new Date()) {
  const from = new Date(to.getTime() - minutes * MINUTE);
  const { messages, activity } = await facts(db, { pages: pages.map((p) => p.id), from, to });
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

// A gap is page-wide: more than half of the page's direct sends in the two hours before the sale have no author.
// Neither a minute nor a suggested person is evidence of a message's author.
export async function saleGaps(db: Database, sales: readonly Pick<RuleSale, "ref" | "occurredAt" | "pageId">[], testIds: Set<number>) {
  const gaps = new Map<number, { missing: Send[]; active: Minute[]; suggestion: Minute | null }>();
  for (const test of [false, true]) {
    const scoped = sales.filter((s) => s.pageId !== null && testIds.has(s.pageId) === test);
    if (!scoped.length) continue;
    const pages = [...new Set(scoped.map((s) => s.pageId!))];
    const times = scoped.map((s) => s.occurredAt);
    const { messages, activity } = await facts(db, { pages, from: new Date(Math.min(...times) - LOOKBACK), to: new Date(Math.max(...times) + 1) });
    for (const { pageId, occurredAt, ref } of scoped) {
      const start = occurredAt - LOOKBACK;
      const sent = messages.filter((m) => m.pageId === pageId && m.at >= start && m.at <= occurredAt);
      const missing = sent.filter((m) => !m.authored);
      if (missing.length * 2 <= sent.length) continue;
      const active = activity.filter((m) => m.pageId === pageId && m.at >= Math.floor(start / MINUTE) * MINUTE && m.at <= occurredAt);
      const candidates = people(active);
      gaps.set(Number(ref), { missing, active, suggestion: candidates.length === 1 ? candidates[0]! : null });
    }
  }
  return gaps;
}
