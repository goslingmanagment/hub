import { createContext, useCallback, useContext, useEffect, useMemo } from "react";
import { useLocation, useSearchParams } from "react-router";
import { studio, tabKey } from "@/app/edition";
import { useScreenRow } from "@agency_hub_core/ui/console/useScreenRow";
import { addDays, moscowToday } from "@agency_hub_core/ui/moscow";
import { hasPeriodParams, parsePeriod, periodParams, pickPeriodParams, resolvePeriod, withPeriod, type PeriodSpec, type ResolvedPeriod } from "@agency_hub_core/ui/period";

/** Effective search while the router writes the remembered period into a bare address. */
export const RestoredPeriod = createContext<URLSearchParams | null>(null);

export interface UsePeriod {
  /** What the address asks for (the current week when it asks nothing). */
  spec: PeriodSpec;
  /** Its dates: `from`/`to` (Moscow days, both included), `previous`, `startsAt`/`endsAt` instants, labels. */
  period: ResolvedPeriod;
  /** Today in Moscow. */
  today: string;
  /** Changes the period in the address (a new history entry: Back returns to the old one; a quick series of changes is one entry). */
  setPeriod: (spec: PeriodSpec) => void;
}

/** A change this soon after another: the period between them was only passed over. */
const PASSED_OVER_MS = 1000;
let changedAt = Number.NEGATIVE_INFINITY;

/**
 * The one period of the whole app, in the address (spec §3):
 * `?week=YYYY-MM-DD` · `?days=14|30` · `?from=&to=`. Every screen reads it here;
 * every drill-down carries it (PersonLink, `carryParams`). An address without
 * one opens the period last used in this tab (`useRestoredPeriod` in the shell).
 */
export function usePeriod(trailingWeek = false): UsePeriod {
  const [params, setSearch] = useSearchParams();
  const search = useContext(RestoredPeriod) ?? params;
  const today = moscowToday();
  // Searching, opening a drawer or choosing a shift changes the address, but keeps the period and its models. So does the
  // first such click on a bare address, which writes there the dates already shown.
  const dates = useMemo(() => new URLSearchParams(periodParams(trailingWeek && !hasPeriodParams(search)
    ? { kind: "range", from: addDays(today, -6), to: today }
    : parsePeriod(search, today))).toString(), [search, today, trailingWeek]);
  const spec = useMemo(() => parsePeriod(new URLSearchParams(dates), today), [dates, today]);
  const period = useMemo(() => resolvePeriod(spec, today), [spec, today]);
  const setPeriod = useCallback((next: PeriodSpec) => {
    const now = performance.now();
    setSearch((current) => withPeriod(current, next), { replace: now - changedAt < PASSED_OVER_MS });
    changedAt = now;
  }, [setSearch]);
  return { spec, period, today, setPeriod };
}

/** The tab's last period, as address parameters (`week=2026-10-26`). Per tab: sessionStorage. */
const MEMORY_KEY = tabKey(studio ? "workboard-beta:period" : "workboard:period");

function readRemembered(): string | null {
  try {
    return window.sessionStorage.getItem(MEMORY_KEY);
  } catch {
    return null;
  }
}

/**
 * The period a screen opens with at an address: the one it names, else the tab's remembered one, else this week — what
 * `useRestoredPeriod` and `usePeriod` come to, for a read made before the screen is there.
 */
export function periodOfAddress(search: URLSearchParams, today: string): PeriodSpec {
  return parsePeriod(hasPeriodParams(search) ? search : new URLSearchParams(readRemembered() ?? ""), today);
}

function remember(params: string): void {
  try {
    window.sessionStorage.setItem(MEMORY_KEY, params);
  } catch {
    // No storage (a private window, blocked site data): a bare address opens the current week.
  }
}

/**
 * The shell's half of the period memory (spec §3 r2, D3): every period an
 * address names is remembered for this tab; an address that names none gets the
 * remembered one. The shell supplies the merged search on the first render
 * so a screen neither disappears nor fetches the current week before replace.
 */
export function useRestoredPeriod(): URLSearchParams | null {
  const location = useLocation();
  // Fan screens resolve their own ?period= and legacy ?days= links. Restoring the shifts
  // calendar there would override their defaults or add a second, conflicting period.
  const separatePeriod = useScreenRow()?.period !== undefined;
  const search = useMemo(() => new URLSearchParams(location.search), [location.search]);
  const named = hasPeriodParams(search);
  useEffect(() => {
    if (named && !separatePeriod) remember(pickPeriodParams(search).toString());
  }, [named, search, separatePeriod]);
  if (named || separatePeriod) return null;
  const stored = readRemembered();
  if (!stored) return null;
  const restored = new URLSearchParams(stored);
  if (!hasPeriodParams(restored)) return null;
  const merged = new URLSearchParams(search);
  for (const [key, value] of pickPeriodParams(restored)) merged.set(key, value);
  return merged;
}
