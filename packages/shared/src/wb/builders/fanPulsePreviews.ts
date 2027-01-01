import type { WbBuilder } from "../builder.ts";
import type { WbPulseLine } from "../kinds/pulse.ts";
import { pulseBoardOf } from "./fanPulse.ts";

export interface WbPulsePreviewsAnswer { messages: (WbPulseLine & { member: number; conversation: string })[] }

/** The last lines of these fans' chats, the newest first; null — no such page for this reader. */
export const fanPulsePreviewsBuilder: WbBuilder<{ pageLabel: string; members: readonly number[] }, WbPulsePreviewsAnswer | null> = {
  operation: "fanPulsePreviews",
  build(rows, { pageLabel, members }) {
    const found = pulseBoardOf(rows, pageLabel);
    if (found === null) return null;
    return {
      messages: rows.of("pulse", { roster: true, keys: members.map((member) => `${found.page.i}:${member}`) })
        .flatMap(({ x: { member, conversation, last } }) => (last === null || conversation === null ? [] : [{ member, conversation, ...last }]))
        .sort((left, right) => (left.at < right.at ? 1 : left.at > right.at ? -1 : left.member - right.member)),
    };
  },
};
