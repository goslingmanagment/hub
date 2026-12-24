import type { WbBuilder } from "../builder.ts";
import { ownPerson } from "./accountStart.ts";
import { fanPulsePagesBuilder } from "./fanPulsePages.ts";
import { fanSourcesBuilder } from "./fanSources.ts";
import { mattersWaitingBuilder } from "./mattersWaiting.ts";

/** What the menu shows and no row has: whether «Обучение» has pages for the reader, since when sales are by the rule, whether OnlyFans' own reads are on (the owner's). */
export interface WbNavAside {
  learn: boolean;
  ruleFrom: string | null;
  ofapiEnabled: boolean | null;
}

export interface WbWorkboardNav extends WbNavAside {
  ownName: string;
  newcomer: boolean;
  sources: number;
  pulsePages: number;
  waitingCount: { value: number; unknown: boolean };
  hasOwnShifts: boolean;
}

/** Workboard's menu, each part by the builder of its own screen. Null — the login is nobody's: it is in no row. */
export const workboardNavBuilder: WbBuilder<WbNavAside, WbWorkboardNav | null> = {
  operation: "workboardNav",
  build(rows, aside, viewer, now) {
    const person = ownPerson(rows, viewer);
    if (person?.own === undefined) return null;
    const { start, hasShifts } = person.own;
    const leads = viewer.owner || viewer.role === "team_lead" || viewer.ledPages.size > 0;
    const waiting = mattersWaitingBuilder.build(rows, leads ? {} : { view: "inbox" }, viewer, now);
    const part = waiting.products.find((product) => product.id === "workboard");
    return {
      ...aside,
      ownName: person.displayName,
      newcomer: viewer.role === "chatter" && start?.newcomer === true && start.done < start.total,
      sources: fanSourcesBuilder.build(rows, {}, viewer, now).sources.length,
      pulsePages: fanPulsePagesBuilder.build(rows, { counts: "0" }, viewer, now).pages.length,
      // The owner's is Workboard's part alone, anyone else's — all of theirs.
      waitingCount: viewer.owner ? { value: part?.count ?? 0, unknown: part !== undefined && !part.checked } : { value: waiting.total, unknown: waiting.failed.length > 0 },
      hasOwnShifts: hasShifts,
    };
  },
};
