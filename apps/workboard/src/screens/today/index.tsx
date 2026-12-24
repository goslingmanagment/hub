import { useSearchParams } from "react-router";
import { Skeleton } from "@agency_hub_core/ui";
import { Keep } from "@/shared/Keep";
import { leadOnly } from "@/shared/leadOnly";
import { part, PartPlace } from "@/shared/part";
import { useMe, type Viewer } from "@/shared/useMe";
import { OwnToday, PersonalWork } from "./Own";
import "./today.css";
import "./home.css";

/**
 * «Сегодня» — Workboard's home for every role (products plan §2.3, package W): one screen, the role changes what is in
 * it. A chatter: their own day (Own.tsx). Whoever leads a team: the teams first (Team.tsx, behind the lead boundary),
 * then their own shifts if they work any.
 */
const TeamToday = leadOnly(() => import("./Team.js").then((module) => module.teamReady()));

const TeamSales = leadOnly(() => import("../shifts/index.js").then((module) => module.shiftsReady()));
const HomeHeader = part(() => import("./HomeHeader.js"));
const Personal = part(() => import("./Personal.js"));

/** Whoever leads a team and is not the owner switches between the team and their own work. */
const ownOpen = ({ role, leadsTeam }: Viewer, params: URLSearchParams) =>
  leadsTeam && role !== "owner" && (params.get("home") === "mine" || (role === "chatter" && !params.has("home")));

/** What this viewer's «Сегодня» is made of; with the address of a page being opened — of that half alone. */
export function todayParts(viewer: Viewer, opened?: URLSearchParams) {
  const own = opened === undefined ? viewer.role === "chatter" : !viewer.leadsTeam || ownOpen(viewer, opened);
  const team = opened === undefined ? viewer.leadsTeam : !own;
  return [HomeHeader, ...(team ? [TeamSales, TeamToday] : []), ...(own ? [Personal] : [])];
}

export function TodayScreen() {
  const me = useMe();
  const [params] = useSearchParams();
  const both = me.leadsTeam && me.role !== "owner";
  const team = me.leadsTeam && !ownOpen(me, params);
  const days = params.get("personal") === "30" ? 30 : 7;
  return (
    <>
      <Keep name={`today/head${team ? "" : "/mine"}`}>
        <PartPlace fallback={<div className="wb-today-intro"><Skeleton height={team ? 63 : 38} radius={8} /></div>}>
          <HomeHeader team={team} both={both} />
        </PartPlace>
      </Keep>
      <div className="wb-content today">
        {!team && <PersonalWork days={days} />}
        <Keep name={team ? "today/sales" : "today/numbers"}>
          {/* A first visit knows no height: the board under the sales waits below the window, where they will put it. */}
          <PartPlace fallback={<Skeleton height={team ? "100vh" : 560} radius={16} />}>
            {team ? <TeamSales home /> : <Personal days={days} />}
          </PartPlace>
        </Keep>
        {team && (
          <Keep name="today/team">
            <PartPlace fallback={<Skeleton height={560} radius={12} />}>
              <TeamToday />
            </PartPlace>
          </Keep>
        )}
        {team && <Keep name="today/own"><OwnToday /></Keep>}
      </div>
    </>
  );
}
