import { IN_CONVERSATION_MINUTES, type ClientInConversationResponse } from "@agency_hub_core/contracts";
import type { RecentPageAuthorRow } from "@agency_hub_core/db";

/** Whether this author still holds the mark: not gone since their message. Pure. */
export function stillInConversation(row: Pick<RecentPageAuthorRow, "heardSince" | "openNow">): boolean {
  return !row.heardSince || row.openNow;
}

/** The fans with their chatters, newest message first, from the page's recent authors. Pure. */
export function inConversationOf(
  rows: readonly RecentPageAuthorRow[],
  me: number,
): ClientInConversationResponse["fans"] {
  const fans = new Map<string, ClientInConversationResponse["fans"][number]>();
  const kept = rows.filter(stillInConversation).sort((a, b) => b.lastSentAt.getTime() - a.lastSentAt.getTime());
  for (const row of kept) {
    const fan = fans.get(row.fanRef) ?? { fanRef: row.fanRef, conversationRef: row.conversationRef, chatters: [] };
    fan.conversationRef ??= row.conversationRef;
    fan.chatters.push({
      userId: row.userId,
      name: row.username,
      isMe: row.userId === me,
      lastSentAt: row.lastSentAt.toISOString(),
      until: new Date(row.lastSentAt.getTime() + IN_CONVERSATION_MINUTES * 60_000).toISOString(),
    });
    fans.set(row.fanRef, fan);
  }
  return [...fans.values()];
}
