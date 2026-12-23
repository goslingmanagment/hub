import { useWorkboardNav } from "./nav";
import { useMe } from "./useMe";

/**
 * The signed-in person's name, as every screen names people: the registry's display name of the person holding the
 * login, the login itself only when no person holds it (`workboardNav`, the menu's read). The login stays the subject of
 * the account screen.
 */
export function useOwnName(): string | null {
  const { user } = useMe();
  const nav = useWorkboardNav();
  return user ? nav.data?.ownName ?? user.username : null;
}
