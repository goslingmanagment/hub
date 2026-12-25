import { useMemo } from "react";
import { useSearchParams } from "react-router";
import { addDays } from "@agency_hub_core/look/moscow";
import { liveLogins, personOfLogin } from "@agency_hub_core/ui/people/registry";
import { useSectionPath } from "@/shared/links";
import { useWorkboardNav } from "@/shared/nav";
import { usePeopleIndex, useTeamPeople } from "@/shared/people";
import { placeNotes } from "@/shared/reportNotes";
import { buildModel, useShiftNotes, useShiftsPeriod } from "@/shared/shifts/teamShifts";
import { shiftsWindow } from "@/shared/shiftsWindow";
import { useMe } from "@/shared/useMe";
import { usePageFilter } from "@/shared/usePageFilter";
import { usePeriod } from "@/shared/usePeriod";

/**
 * The viewer's own logins, for `?mine=1` («Мои смены» of the owner or a team
 * lead: Смены of one person, not a second screen): every live login of the
 * person holding theirs, or their own login alone. Null while not asked.
 */
function useOwnLogins(mine: boolean): ReadonlySet<number> | null {
  const { user } = useMe();
  const people = useTeamPeople({ enabled: mine });
  return useMemo(() => {
    if (!mine || !user) return null;
    const person = personOfLogin(people.data?.people ?? [], user.id);
    return new Set(person ? liveLogins(person).map((login) => login.userId) : [user.id]);
  }, [mine, people.data, user]);
}

/**
 * The sales of the address's period by chatter × day and the journal of its shifts: «Смены», and «Сегодня» of whoever
 * leads a team (`home`: without a period in the address the last seven days, always the whole team's).
 */
export function usePeriodSales({ home = false } = {}) {
  const calendar = usePeriod(home);
  const { period } = calendar;
  const { page, setPage } = usePageFilter();
  const { isOwner } = useMe();
  const shifts = useSectionPath("shifts");
  const [search] = useSearchParams();
  const window = useMemo(() => shiftsWindow(period), [period]);
  const { sales, numbers } = useShiftsPeriod({ window, period, page, current: period.current });
  const mine = !home && search.get("mine") === "1";
  const everyone = new URLSearchParams(search);
  everyone.delete("mine");
  const own = useOwnLogins(mine);
  const people = usePeopleIndex();
  const full = useMemo(
    () => (sales.data ? buildModel(sales.data, numbers.data, window, people, page === null) : undefined),
    [sales.data, numbers.data, window, people, page],
  );
  const model = useMemo(() => (full && own ? {
    ...full,
    chatters: full.chatters.filter((row) => row.userId !== null && own.has(row.userId)),
    journal: full.journal.filter((shift) => own.has(shift.userId)),
  } : full), [full, own]);
  // What stands between a day's shifts and the report it is paid by, under the day's last shift (shared/reportNotes.ts):
  // Hub answers the owner of everyone's days and anyone else of their own, so a team lead asks only on their own shifts.
  // Whether the rule is on the menu's read says too, and first: the notes are asked for beside the shifts, not after them.
  const nav = useWorkboardNav();
  const ruleFrom = nav.data?.ruleFrom ?? sales.data?.ruleFrom ?? null;
  const dayNotes = useShiftNotes(window, page, ruleFrom !== null && (isOwner || mine));
  const notes = useMemo(() => placeNotes(model?.journal ?? [], dayNotes), [model, dayNotes]);
  const knownSince = model?.knownSince ?? null;
  return {
    home, calendar, page, setPage, window, sales, numbers, mine, own, model, ruleFrom, notes,
    /** From `?mine=1` back to everybody's shifts. */
    everyone: { pathname: shifts, search: everyone.toString() },
    // The whole period lies before Hub began counting shifts: nothing to show, nothing to compare.
    beforeCounting: knownSince !== null && window.to < knownSince,
    // A period longer than Hub reads, whose days cut off all lie before Hub counted.
    cutBeforeCounting: window.clipped && knownSince !== null && addDays(window.from, -1) < knownSince,
  };
}
