import type { WbBuilder } from "../builder.ts";
import type { WbSourceFanDoc } from "../kinds/sourceFan.ts";
import type { WbSourceSyncDoc } from "../kinds/sourceSync.ts";
import type { WbSourceViewDoc } from "../kinds/sourceView.ts";
import { byArrival, sourceNumbers } from "../rules/source-order.ts";
import type { WbSourceChip } from "./fanSources.ts";

export interface WbSourceBoard extends Omit<WbSourceSyncDoc, "online"> {
  source: WbSourceChip;
  asOf: string;
  rows: (WbSourceFanDoc & { number: number; online: string | null })[];
  view: WbSourceViewDoc;
}

/** One source's members; null — the reader has no such source. */
export const fanSourceListBuilder: WbBuilder<{ binding: number }, WbSourceBoard | null> = {
  operation: "fanSourceList",
  build(rows, { binding }, viewer, now) {
    const source = rows.one("source", String(binding));
    const sync = rows.one("sourceSync", String(binding));
    if (source?.p === undefined || sync === null) return null;
    const { online, ...freshness } = sync.x;
    const members = rows.of("sourceFan", { pages: [source.p] }).filter(({ i }) => i.startsWith(`${binding}:`)).map(({ x }) => x);
    const numbers = sourceNumbers(members);
    return {
      source: { binding, ...source.x }, asOf: now.toISOString(), ...freshness,
      rows: members.sort(byArrival).map((member) => ({ ...member, number: numbers.get(member.id)!, online: online[member.id] ?? null })),
      view: rows.one("sourceView", `${binding}:${viewer.userId}`)?.x ?? { revision: 0, preferences: { stars: [], seen: {}, notes: {}, lists: [] } },
    };
  },
};
