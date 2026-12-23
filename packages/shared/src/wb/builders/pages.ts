import type { WbBuilder } from "../builder.ts";
import type { WireRow } from "../types.ts";

/** A page as Workboard's screens name it: these fields of `pages`, whose other ones are the console's. */
export interface WbPageChip {
  id: number;
  label: string;
  platform: string;
  username: string | null;
  displayName: string | null;
  modelSlug: string;
  modelName: string;
}

/** The catalog's order: by model, then by label. */
export function byCatalog(left: WireRow<"page">, right: WireRow<"page">): number {
  const [a, b] = [left.x, right.x];
  return a.model.order - b.model.order || compare(a.model.slug, b.model.slug) || compare(a.label, b.label);
}

/** The pages the reader's login was given. */
export const pagesBuilder: WbBuilder<Record<never, never>, WbPageChip[]> = {
  operation: "pages",
  build: (rows, _query, viewer) => rows.of("page")
    .filter((row) => viewer.assignedPages === null || viewer.assignedPages.has(Number(row.i)))
    .sort(byCatalog)
    .map(({ i, x }) => ({
      id: Number(i), label: x.label, platform: x.platform, username: x.username, displayName: x.displayName,
      modelSlug: x.model.slug, modelName: x.model.name,
    })),
};

const compare = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);
