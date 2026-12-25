import { queryOptions, useQuery } from "@tanstack/react-query";

import { kernel } from "./sdk.js";

/** `adminListUsers` (the owner's): every login, one cache entry for every screen that reads it (Люди too). */
export const usersQuery = queryOptions({
  queryKey: ["team", "users"] as const,
  queryFn: () => kernel.adminListUsers(),
});

/** A write that changes a login invalidates this key: every reader of the logins sees it. */
export const USERS_KEY = usersQuery.queryKey;

/** The people list; the owner's only. */
export function useAdminUsers() {
  return useQuery(usersQuery);
}
