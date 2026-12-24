import { pagesBuilder } from "@agency_hub_core/shared";
import { useAnswer } from "./rows/useBuilt.js";

const ALL = {};

/** The pages the viewer reaches (`pages`), in the catalog's order: for the page filter and page chips. */
export function usePages(options: { enabled?: boolean } = {}) {
  // The extension's frame names the page itself and reads no page list (packages R5).
  return useAnswer(pagesBuilder, options.enabled === false ? null : ALL);
}

export type HubPage = NonNullable<ReturnType<typeof usePages>["data"]>[number];

/** Pages under their models, in the catalog's order. */
export function groupPagesByModel(pages: readonly HubPage[]): { modelName: string; pages: HubPage[] }[] {
  const groups = new Map<string, { modelName: string; pages: HubPage[] }>();
  for (const page of pages) {
    const group = groups.get(page.modelSlug);
    if (group) group.pages.push(page);
    else groups.set(page.modelSlug, { modelName: page.modelName, pages: [page] });
  }
  return [...groups.values()];
}
