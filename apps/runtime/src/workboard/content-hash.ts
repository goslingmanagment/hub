import { createHash } from "node:crypto";

import type { WbRowWrite } from "@agency_hub_core/db";
import { sortedAudience, wbCanonicalJson } from "@agency_hub_core/shared";

/**
 * What tells one content of a row from another (`wb_rows.content_hash`): its place, both documents and the audience, the
 * first 16 bytes of the sha256 of their canonical JSON. The moment it is due and the formula it was computed by are not
 * content: a tab would see nothing new.
 */
export function wbContentHash(row: Pick<WbRowWrite, "pageId" | "userId" | "day" | "doc" | "ownerDoc" | "audience">): Buffer {
  const text = wbCanonicalJson({
    page: row.pageId, user: row.userId, day: row.day, doc: row.doc, owner: row.ownerDoc, audience: sortedAudience(row.audience),
  });
  return createHash("sha256").update(text).digest().subarray(0, 16);
}
