import type { WbBuilder } from "../builder.ts";
import type { WbSourceDoc } from "../kinds/source.ts";

/** A source as the reader opens it. */
export type WbSourceChip = { binding: number } & WbSourceDoc;

/** The reviewed sources whose conversations the reader may read. */
export const fanSourcesBuilder: WbBuilder<Record<never, never>, { sources: WbSourceChip[] }> = {
  operation: "fanSources",
  build: (rows) => ({
    sources: rows.of("source").map(({ i, x }) => ({ binding: Number(i), ...x })).sort((left, right) => left.binding - right.binding),
  }),
};
