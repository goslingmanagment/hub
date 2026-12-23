import { queryOptions, useQuery } from "@tanstack/react-query";
import type { KernelOperationResponse } from "@agency_hub_core/contracts";
import { kernel, queryClient } from "./hub.js";

const meQuery = queryOptions({
  queryKey: ["me"],
  queryFn: ({ signal }) => kernel.me({ signal }),
  staleTime: 5 * 60_000,
});

export type Role = "owner" | "team_lead" | "chatter";

/**
 * Who a screen or a menu item is for (app/routes.tsx, app/Shell.tsx). The
 * team's part of Workboard is the owner's and the team leads'; a chatter has a
 * part of their own (owner, 2026-11-10): their own shifts and reports, sales only.
 * Hub refuses a chatter every team read anyway.
 */
export const TEAM: readonly Role[] = ["owner", "team_lead"];
export const CHATTER: readonly Role[] = ["chatter"];

/** Where Workboard opens: «Сегодня», every role's home (products plan §2.3); the role changes what is in it. */
export function homePath(_role?: Role | null): string {
  return "/today";
}

/** What a screen may know of the person: from the answer of `me`, or of nobody yet. */
export function viewerOf(me: KernelOperationResponse<"me"> | undefined) {
  const user = me?.user;
  // A narrow session (opened from the extension) opens the chatter's part alone, whatever the
  // person's role: Hub refuses it every team and owner read, so the screens and the menu follow.
  const narrow = me?.narrow === true;
  return {
    user,
    role: (narrow ? "chatter" : user?.role ?? null) as Role | null,
    /** The person's own role, for what the menu says about them. */
    accountRole: (user?.role ?? null) as Role | null,
    narrow,
    /** The owner: Доступ and the money are theirs only (Hub checks it too). */
    isOwner: !narrow && user?.role === "owner",
    /** The agency's owner, not the test team's: accounts, AI spend and agents' proposals are read by him alone (Hub
     *  refuses the test owner them, so the screens leave those blocks out, as for a team lead). */
    fullOwner: !narrow && user?.role === "owner" && me?.test !== true,
    // A chatter can have one source without access to its page. Only the server knows which links to show.
    canReactivate: !narrow && me?.test !== true && (user?.role === "owner"
      || user?.role === "chatter" || (me?.teams?.lead.length ?? 0) > 0),
    /** A person of the test team: the ledger is never asked about it, so its reports and money are none, not «away». */
    test: me?.test === true,
    /**
     * The person's right «видит свои деньги» (`sees_own_pay`), said by `me` itself: the menu lists «Деньги» for anyone
     * but the owner only while it is on (screens.ts `when: "money"`).
     */
    ownMoney: me?.ownMoney === true,
    /** The person's teams by model id (products package T): in, given «видит», leading; null — the owner, or not read. */
    teams: me?.teams ?? null,
    /**
     * Opens «Команда» (products plan §2.3): the owner, a team lead, or a chatter who leads a team by its records (package
     * T: authority comes from the records, so a chatter with one leads that team and stays a chatter). Never a narrow session.
     */
    leadsTeam: !narrow && (user?.role === "owner" || user?.role === "team_lead" || (me?.teams?.lead.length ?? 0) > 0),
  };
}

export type Viewer = ReturnType<typeof viewerOf>;

/** Who is signed in (`me`). A 401 sends to the console's sign-in by itself (hub.ts). */
export function useMe() {
  const query = useQuery(meQuery);
  // Only the gate follows fetch/error state on a background check. Keep TanStack's property tracking.
  return { query, data: query.data, ...viewerOf(query.data) };
}

/** The viewer as already known, outside a component; null before the first answer of `me`. */
export function knownViewer(): Viewer | null {
  // A fast prefetched answer can beat the first route. Only wait for parts when a signed-in screen is mounted.
  const me = queryClient.getQueryCache().find<KernelOperationResponse<"me">>({ queryKey: meQuery.queryKey });
  return me?.isActive() && me.state.data ? viewerOf(me.state.data) : null;
}

/** The viewer as soon as `me` has answered, outside a component; null when it did not. `useMe` takes the same answer. */
export function viewerComing(): Promise<Viewer | null> {
  return queryClient.ensureQueryData(meQuery).then(viewerOf, () => null);
}
