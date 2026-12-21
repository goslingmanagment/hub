import { lazy, Suspense } from "react";
import { useSearchParams } from "react-router";
import { Skeleton } from "@agency_hub_core/ui";
import { formatWeekdayDay } from "@agency_hub_core/ui/format";
import { beta } from "@/app/edition";
import { leadOnly } from "@/shared/leadOnly";
import { ScreenHeader } from "@/shared/ScreenHeader";
import { useMe } from "@/shared/useMe";
import { OwnToday, PersonalWork } from "./Own";
import "./today.css";

/**
 * «Сегодня» — Workboard's home for every role (products plan §2.3, package W): one screen, the role changes what is in
 * it. A chatter: their own day (Own.tsx). Whoever leads a team: the teams first (Team.tsx, behind the lead boundary: a
 * narrow session leads nothing), then their own shifts if they work any.
 */
const TeamToday = leadOnly(() => import("./Team.js").then((module) => ({ default: module.TeamToday })));

const TeamSales = leadOnly(() => import("../shifts/index.js").then(({ ShiftsScreen }) => ({ default: ShiftsScreen })));
const OwnerPace = leadOnly(() => import("./OwnerPace.js"));
const HomeHeader = lazy(() => import("./HomeHeader.js"));
const Personal = lazy(() => import("./Personal.js"));

export function TodayScreen() {
  const { leadsTeam, role, fullOwner } = useMe();
  const [params] = useSearchParams();
  const both = beta && leadsTeam && role !== "owner";
  const personal = both && (params.get("home") === "mine" || (role === "chatter" && !params.has("home")));
  const team = leadsTeam && !personal;
  return (
    <>
      {
        beta
          ? <Suspense fallback={<Skeleton height={68} />}><HomeHeader team={team} both={both} /></Suspense>
          : <ScreenHeader title="Сегодня" meta={<span>{formatWeekdayDay(new Date())}</span>} />
      }
      <div className="wb-content today">
        {beta && team && fullOwner && (
          <Suspense fallback={<Skeleton height={350} radius={16} />}><OwnerPace /></Suspense>
        )}
        {beta && !team && <PersonalWork />}
        {beta && (
          <Suspense fallback={<Skeleton height={350} radius={16} />}>
            {leadsTeam && team ? <TeamSales home /> : <Personal />}
          </Suspense>
        )}
        {leadsTeam && team && (
          <Suspense fallback={<Skeleton height={160} radius={12} />}>
            <TeamToday />
          </Suspense>
        )}
        <OwnToday leader={team} />
      </div>
    </>
  );
}
