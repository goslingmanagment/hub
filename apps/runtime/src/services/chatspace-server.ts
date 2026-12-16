import { findUserByUsername, isTestUser, type Database } from "@agency_hub_core/db";

import type { AppContext } from "../bootstrap.ts";
import type { HumanAuthPrincipal } from "./auth.ts";
import { realmOf } from "./sandbox/realm.ts";

export const CHATSPACE_SERVER_USERNAME = "chatspace-server";

type ServerConfig = { config?: Pick<AppContext["config"], "chatspaceServerUsername"> };

export function chatspaceServerUsernameOf(app: ServerConfig): string {
  return app.config?.chatspaceServerUsername ?? CHATSPACE_SERVER_USERNAME;
}

/** Authentication has already ruled out disabled and deleted logins. */
export function isChatspaceServer(app: ServerConfig, principal: HumanAuthPrincipal): boolean {
  return realmOf(principal) !== "test"
    && typeof principal.user.username === "string"
    && principal.user.username.toLowerCase() === chatspaceServerUsernameOf(app).toLowerCase();
}

/** Replay has no authenticated principal. Resolve the current active live login each time. */
export async function resolveChatspaceServerUserId(db: Database, username: string): Promise<number | null> {
  const user = await findUserByUsername(db, username);
  if (!user || user.disabledAt !== null || await isTestUser(db, user.id)) return null;
  return user.id;
}
