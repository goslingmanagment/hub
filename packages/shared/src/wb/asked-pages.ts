import type { WbRowSource } from "./rows.ts";
import type { WbViewer } from "./types.ts";

/** The pages a question about the team is of: the reader's (null — every one), or the one asked. Undefined — no such page for this reader. */
export function askedPages(rows: WbRowSource, viewer: WbViewer, pageLabel: string | undefined): ReadonlySet<number> | null | undefined {
  if (pageLabel === undefined) return viewer.pages;
  const page = rows.of("page").find((row) => row.x.label === pageLabel);
  const id = Number(page?.i);
  return page === undefined || (viewer.pages !== null && !viewer.pages.has(id)) ? undefined : new Set([id]);
}
