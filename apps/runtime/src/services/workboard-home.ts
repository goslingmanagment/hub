import { DEFAULT_HOME_PREFERENCES, workboardHomePreferencesSchema, type WorkboardHomeView } from "@agency_hub_core/contracts";
import { readWorkboardHome, writeWorkboardHome } from "@agency_hub_core/db";

import type { AppContext } from "../bootstrap.ts";
import { requireSessionUser, type AuthPrincipal } from "./auth.ts";
import { ConflictError, ForbiddenError } from "./errors.ts";

/** Reading a new home is side-effect free, including when its first visitor is the owner in preview. */
export async function homeView(app: Pick<AppContext, "db">, reader: AuthPrincipal): Promise<WorkboardHomeView> {
  requireSessionUser(reader);
  const userId = reader.user.id;
  const stored = await readWorkboardHome(app.db, userId);
  return stored
    ? { userId, revision: stored.revision, preferences: workboardHomePreferencesSchema.parse(stored.preferences) }
    : { userId, revision: 0, preferences: DEFAULT_HOME_PREFERENCES };
}

export async function saveHomeView(
  app: Pick<AppContext, "db">, reader: AuthPrincipal, input: WorkboardHomeView,
): Promise<WorkboardHomeView> {
  requireSessionUser(reader);
  const userId = reader.user.id;
  // The cookie can change while another tab has an editor open or an old local preference ready to import.
  if (reader.previewOwnerId !== undefined || input.userId !== userId) throw new ForbiddenError("Only your own home can be changed");
  const revision = await writeWorkboardHome(app.db, userId, input.revision, input.preferences);
  if (revision === undefined) throw new ConflictError("Home preferences changed. Reload the latest version.");
  return { userId, revision, preferences: input.preferences };
}
