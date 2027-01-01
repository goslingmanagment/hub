import { pulseOlderIncoming, pulseOlderOutgoing, PULSE_TALK_DAYS, pulseTalks, type ContactFragment, type Database, type PulseBurst, type PulseChat, type PulseRead } from "@agency_hub_core/db";

import { DAY, HOUR, midnightOf } from "./fan-pulse-metrics.ts";
import { contactHistoryStart } from "./fan-pulse-report.ts";

/** The chats' personal tails and the last words before them for a missing side or a continuing silence. */
export async function readTalks(db: Pick<Database, "execute">, page: number, conversations: readonly string[], bursts: readonly PulseBurst[],
  read: PulseRead, complete: ReadonlySet<string>, depth: "report" | "dialogues" = "report"): Promise<{
  talks: PulseChat[]; older: { conversation: string; at: Date; fragment: ContactFragment | null }[];
  extended: Map<string, PulseChat>;
  olderOut: { conversation: string; at: Date; author: string | null; fragments: ContactFragment[] }[];
}> {
  const cutoff = read.asOf.getTime() - PULSE_TALK_DAYS * DAY;
  // A clock hour straddling the cut belongs to both reads.
  const recent = bursts.filter((b) => b.hour * 1000 + HOUR > cutoff);
  let talks = await pulseTalks(db, page, conversations, recent, read);
  // In busy chats the usual row limit can cut through both the cadence and the report windows.
  // Read just those complete archives once more, with the same snapshot, socket and mailing classification.
  const since = contactHistoryStart(midnightOf(read.asOf.getTime()));
  const dense = talks.filter((t) => t.partial && complete.has(t.conversation)
    && (depth === "dialogues" || (t.events[0]?.[0] ?? Infinity) > since));
  const extended = new Map<string, PulseChat>();
  if (dense.length) {
    const longer = await pulseTalks(db, page, dense.map((t) => t.conversation), recent, read, "extended");
    for (const chat of longer) extended.set(chat.conversation, chat);
    // The full thread belongs to Dialogues. For the existing list keep its original report horizon.
    talks = talks.map((t) => (t.events[0]?.[0] ?? Infinity) > since ? extended.get(t.conversation) ?? t : t);
  }
  const missing = (kind: "in" | "out") => {
    const found = new Set(talks.filter((talk) => talk.partial || talk.events.some((e) => e[1] === kind)).map((talk) => talk.conversation));
    return conversations.filter((one) => !found.has(one));
  };
  // With no fan reply in the tail, a previous attempt just outside it can still
  // distinguish a second retry from a first. The list reads the last time and sender, the reader a bounded series.
  const quiet = missing("in");
  const prior = [...new Set([...quiet, ...missing("out")])];
  return { talks, extended, older: await pulseOlderIncoming(db, page, quiet, read), olderOut: await pulseOlderOutgoing(db, page, prior, bursts.filter((b) => b.hour * 1000 < cutoff), read) };
}
