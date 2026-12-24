import type { FanPulseHistory } from "@agency_hub_core/contracts";

/**
 * The end of a conversation, down to the line it began at when it was read last (`opened`): Hub counts a page from the end, and
 * a message that comes in would push the oldest line out of it, from under the eyes of whoever reads there. So the line is
 * found in the page before. Not there — more has come than a page holds, and the end is as Hub gives it.
 */
export async function conversationEnd(ask: (before: string | null) => Promise<FanPulseHistory>, opened: FanPulseHistory | undefined): Promise<FanPulseHistory> {
  const end = await ask(null);
  if (opened === undefined || end.before === null || end.before === opened.before) return end;
  const earlier = await ask(end.before);
  if (opened.before === null) return { ...end, before: earlier.before, messages: [...earlier.messages, ...end.messages] };
  const first = earlier.messages.findIndex(({ id }) => id === opened.before);
  return first < 0 ? end : { ...end, before: opened.before, messages: [...earlier.messages.slice(first), ...end.messages] };
}
