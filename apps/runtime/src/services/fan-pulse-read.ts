import { pulseOlderIncoming, pulseOlderOutgoing, pulseTalks, type Database, type PulseBurst, type PulseChat, type PulseRead } from "@agency_hub_core/db";

/** The chats' personal tails and, for those with no word of the fan or of the team in it, the last one before. */
export async function readTalks(db: Pick<Database, "execute">, page: number, conversations: readonly string[], bursts: readonly PulseBurst[], read: PulseRead): Promise<{
  talks: PulseChat[]; older: { conversation: string; at: Date }[]; olderOut: { conversation: string; at: Date; author: string | null }[];
}> {
  const talks = await pulseTalks(db, page, conversations, bursts, read);
  const missing = (kind: "in" | "out") => {
    const found = new Set(talks.filter((talk) => talk.partial || talk.events.some((e) => e[1] === kind)).map((talk) => talk.conversation));
    return conversations.filter((one) => !found.has(one));
  };
  return { talks, older: await pulseOlderIncoming(db, page, missing("in"), read), olderOut: await pulseOlderOutgoing(db, page, missing("out"), read) };
}
