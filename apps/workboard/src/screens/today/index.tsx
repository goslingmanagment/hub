import { useSearchParams } from "react-router";
import { opensOwnDay, ownDayPeriod } from "@agency_hub_core/shared";
import { Skeleton } from "@agency_hub_core/ui";
import { part, PartPlace } from "@/shared/part";
import { useMe, type Viewer } from "@/shared/useMe";
import { OwnToday, PersonalWork } from "./Own";
import "./today.css";
import "./home.css";

/**
 * «Сегодня» — Workboard's home for every role (products plan §2.3, package W): one screen, the role changes what is in
 * it. A chatter: their own day (Own.tsx). Whoever leads a team: the teams first (Team.tsx), then their own shifts if
 * they work any. The team's parts are drawn only under `leadsTeam`: their code never comes to a session that leads nothing.
 */
const TeamToday = part(() => import("./Team.js").then((module) => module.teamReady()));

const TeamSales = part(() => import("../shifts/index.js").then((module) => module.shiftsReady()));
const HomeHeader = part(() => import("./HomeHeader.js"));
const Personal = part(() => import("./Personal.js"));

/** Whoever leads a team and is not the owner switches between the team and their own work. */
const ownOpen = ({ role, leadsTeam: leads }: Viewer, params: URLSearchParams) => opensOwnDay({ role, leads }, params);

/** What this viewer's «Сегодня» is made of; with the address of a page being opened — of that half alone. */
export function todayParts(viewer: Viewer, opened?: URLSearchParams) {
  const own = opened === undefined ? viewer.role === "chatter" : ownOpen(viewer, opened);
  const team = opened === undefined ? viewer.leadsTeam : !own;
  return [HomeHeader, ...(team ? [TeamSales, TeamToday] : []), ...(own ? [Personal] : [])];
}

export function TodayScreen() {
  const me = useMe();
  const [params] = useSearchParams();
  const both = me.leadsTeam && me.role !== "owner";
  const team = !ownOpen(me, params);
  const days = ownDayPeriod(params);
  return (
    <>
      <div className="today-head">
        <PartPlace fallback={<div className="wb-today-intro"><Skeleton height={team ? 63 : 38} radius={8} /></div>}>
          <HomeHeader team={team} both={both} />
        </PartPlace>
      </div>
      <div className="wb-content today">
        {!team && <PersonalWork days={days} />}
        <div className="wb-block">
          {/* A first visit knows no height: the board under the sales waits below the window, where they will put it. */}
          <PartPlace fallback={<Skeleton height={team ? "100vh" : 560} radius={16} />}>
            {team ? <TeamSales home /> : <Personal days={days} />}
          </PartPlace>
        </div>
        {team && (
          <div className="wb-block">
            <PartPlace fallback={<Skeleton height={560} radius={12} />}>
              <TeamToday />
            </PartPlace>
          </div>
        )}
        {team && <div className="wb-block"><OwnToday /></div>}
      </div>
    </>
  );
}
