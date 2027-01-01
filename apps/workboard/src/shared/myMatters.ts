import { mattersListBuilder, WB_MATTERS_LIMIT, type WbMatterLine } from "@agency_hub_core/shared";
import { useAnswer } from "./rows/useBuilt.js";

/**
 * The person's open matters, the longest waiting first (the owner's every one): the strip «Ждут вас» above «Мои
 * смены» and the team's list read it. Apart from the count by groups (screens/waiting/data.ts),
 * the team's read: the chatter's screens import only this.
 */

export type OpenMatter = WbMatterLine;

/** Every one the viewer reads, or their own list: without the possible customs nobody confirmed. */
const ASKED = { all: { limit: WB_MATTERS_LIMIT }, inbox: { view: "inbox", limit: WB_MATTERS_LIMIT } } as const;

export const useMatters = (view: keyof typeof ASKED) => useAnswer(mattersListBuilder, ASKED[view]);
