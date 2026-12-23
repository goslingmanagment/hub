import { FAN_PULSE_PREVIEW_BATCH, type FanPulsePreview } from "@agency_hub_core/contracts";
import { fanPulsePreviewsBuilder } from "@agency_hub_core/shared";

import { pulseList, pulsePageFor, pulsePreviews } from "../../fan-pulse.ts";
import { rowsCheck } from "./check.ts";
import { pulseAskedPage, pulseLabelsOf } from "./pulse-ground.ts";

export const fanPulsePreviewsCheck = rowsCheck<{ pageLabel: string; members: readonly number[] }, { messages: FanPulsePreview[] } | null>({
  builder: fanPulsePreviewsBuilder,
  questions: async (ask) => {
    const questions = [];
    for (const pageLabel of await pulseLabelsOf(ask)) {
      const { page, user, related } = await pulsePageFor(ask.app, ask.principal, pageLabel);
      const { rows } = await pulseList(ask.app, page, user, related);
      questions.push({ pageLabel, members: rows.slice(0, FAN_PULSE_PREVIEW_BATCH).map((row) => row.member).sort((a, b) => a - b) });
    }
    return questions.filter(({ members }) => members.length > 0);
  },
  old: async (app, principal, { pageLabel, members }, now) => {
    const { page, ground } = await pulseAskedPage(app, principal, pageLabel, now);
    const { messages } = await pulsePreviews(app, page, members, { ground });
    // Chats that spoke in one second stand in the order of the fans; nobody reads the order of the previews.
    return { messages: messages.sort((left, right) => (left.at < right.at ? 1 : left.at > right.at ? -1 : left.member - right.member)) };
  },
});
