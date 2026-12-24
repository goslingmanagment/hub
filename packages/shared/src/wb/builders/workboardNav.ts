import type { WbBuilder } from "../builder.ts";
import { ownPerson } from "./accountStart.ts";
import { fanPulsePagesBuilder } from "./fanPulsePages.ts";
import { fanSourcesBuilder } from "./fanSources.ts";
import { mattersWaitingBuilder } from "./mattersWaiting.ts";

/** What the menu shows and no row has: the login's own name, whether «Обучение» has pages for the reader, since when sales are by the rule, whether OnlyFans' own reads are on (the owner's). */
export interface WbNavAside {
  username: string;
  learn: boolean;
  ruleFrom: string | null;
  ofapiEnabled: boolean | null;
}

export interface WbWorkboardNav extends Omit<WbNavAside, "username"> {
  ownName: string;
  newcomer: boolean;
  sources: number;
  pulsePages: number;
  waitingCount: { value: number; unknown: boolean };
  hasOwnShifts: boolean;
}

/** Workboard's menu, each part by the builder of its own screen. A login of nobody goes by its own name. */
export const workboardNavBuilder: WbBuilder<WbNavAside, WbWorkboardNav> = {
  operation: "workboardNav",
  build(rows, { username, ...aside }, viewer, now) {
    const person = ownPerson(rows, viewer);
    const start = person?.own?.start;
    const leads = viewer.owner || viewer.role === "team_lead" || viewer.ledPages.size > 0;
    const waiting = mattersWaitingBuilder.build(rows, leads ? {} : { view: "inbox" }, viewer, now);
    const part = waiting.products.find((product) => product.id === "workboard");
    return {
      ...aside,
      ownName: person?.displayName ?? username,
      newcomer: viewer.role === "chatter" && start?.newcomer === true && start.done < start.total,
      sources: fanSourcesBuilder.build(rows, {}, viewer, now).sources.length,
      pulsePages: fanPulsePagesBuilder.build(rows, { counts: "0" }, viewer, now).pages.length,
      // The owner's is Workboard's part alone, anyone else's — all of theirs.
      waitingCount: viewer.owner ? { value: part?.count ?? 0, unknown: part !== undefined && !part.checked } : { value: waiting.total, unknown: waiting.failed.length > 0 },
      hasOwnShifts: person?.own?.hasShifts ?? false,
    };
  },
};
