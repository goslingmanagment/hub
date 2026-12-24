import { fanIsOnPages, findAvatarByKey } from "@agency_hub_core/db";

import type { AppContext } from "../../bootstrap.ts";
import type { HumanAuthPrincipal } from "../auth.ts";
import { asFanReader } from "../fan-reads.ts";
import { pageScopeFor } from "../page-scope.ts";

/**
 * The picture of this key for this reader, or null: there is none, or it is not theirs — the two are one answer. A page's
 * face is for whoever reads the page, a fan's for whoever reads a page the fan is on: the pages granted to the login
 * first, then their teams' (services/fan-reads.ts), as «Реактивация» shows them.
 */
export async function readAvatar(app: Pick<AppContext, "db">, principal: HumanAuthPrincipal, key: string): Promise<Buffer | null> {
  const avatar = await findAvatarByKey(app.db, key);
  if (avatar === null) return null;
  const { fanId, pageId, image } = avatar;
  const among = async (pages: readonly number[] | undefined) =>
    pages === undefined || (pageId === null ? await fanIsOnPages(app.db, fanId!, pages) : pages.includes(pageId));
  return await among(pageScopeFor(principal)) || await among(pageScopeFor(await asFanReader(app, principal))) ? image : null;
}
