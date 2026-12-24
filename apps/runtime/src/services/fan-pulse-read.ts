import { pulseOlderIncoming, pulseOlderOutgoing, pulseTalks, type Database, type PulseBurst, type PulseChat, type PulseRead } from "@agency_hub_core/db";

import { midnightOf } from "./fan-pulse-metrics.ts";
import { contactHistoryStart } from "./fan-pulse-report.ts";

/** The chats' personal tails and, for those with no word of the fan or of the team in it, the last one before. */
export async function readTalks(db: Pick<Database, "execute">, page: number, conversations: readonly string[], bursts: readonly PulseBurst[],
  read: PulseRead, complete: ReadonlySet<string>): Promise<{
  talks: PulseChat[]; older: { conversation: string; at: Date }[]; olderOut: { conversation: string; at: Date; author: string | null }[];
}> {
  let talks = await pulseTalks(db, page, conversations, bursts, read);
  // In busy chats the usual row limit can cut through both the cadence and the report windows.
  // Read just those complete archives once more, with the same snapshot, socket and mailing classification.
  const since = contactHistoryStart(midnightOf(read.asOf.getTime()));
  const dense = talks.filter((t) => t.partial && complete.has(t.conversation) && (t.events[0]?.[0] ?? Infinity) > since);
  if (dense.length) {
    const longer = await pulseTalks(db, page, dense.map((t) => t.conversation), bursts, read, "extended");
    const byChat = new Map(longer.map((t) => [t.conversation, t]));
    talks = talks.map((t) => byChat.get(t.conversation) ?? t);
  }
  const missing = (kind: "in" | "out") => {
    const found = new Set(talks.filter((talk) => talk.partial || talk.events.some((e) => e[1] === kind)).map((talk) => talk.conversation));
    return conversations.filter((one) => !found.has(one));
  };
  return { talks, older: await pulseOlderIncoming(db, page, missing("in"), read), olderOut: await pulseOlderOutgoing(db, page, missing("out"), read) };
}
