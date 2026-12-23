import { sourceLinks, sourceTemplateFingerprints } from "@agency_hub_core/db";

import type { WbComputed, WbKind } from "../kind.ts";

const HOUR_MS = 3_600_000;

/**
 * The page's mass texts sent without an author, as digests: for the rows of its sources' members, and for the hold and the
 * history that have to know the same messages by the same version. No reader sees it. The page's whole archive is read, so
 * once an hour: a text becomes a template over weeks.
 */
export const sourceTextsKind: WbKind<{ digests: string[] }, null> = {
  kind: "sourceTexts",
  lane: "chat",
  stage: 2,
  schema: 1,
  inputs: [
    { rows: "source", keysOf: async (changes) => changes.flatMap(({ before, after }) => [before, after]).flatMap((place) => place?.pageId ?? []).map(String) },
    { view: "wb_v_source_texts" },
  ],
  async compute(db, keys, now) {
    const pages = new Set((await sourceLinks(db)).map((link) => String(link.page)));
    const rows: WbComputed<{ digests: string[] }, null>[] = [];
    for (const key of keys.filter((one) => pages.has(one))) {
      rows.push({
        key, pageId: Number(key), userId: null, day: null, doc: { digests: (await sourceTemplateFingerprints(db, Number(key))).sort() },
        ownerDoc: null, audience: {}, dueAt: new Date(now.getTime() + HOUR_MS),
      });
    }
    return rows;
  },
  allKeys: async (db) => [...new Set((await sourceLinks(db)).map((link) => String(link.page)))],
  forViewer: (row) => row.doc,
};
