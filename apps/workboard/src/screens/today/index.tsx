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
 * it. A chatter: their own day (Own.tsx). Whoever leads a team: the teams first (Team.tsx, behind the lead boundary: a
 * narrow session leads nothing), then their own shifts if they work any.
 */
const TeamToday = leadOnly(() => import("./Team.js").then((module) => module.teamReady()));

const TeamSales = leadOnly(() => import("../shifts/index.js").then((module) => module.shiftsReady()));
const HomeHeader = part(() => import("./HomeHeader.js"));
const Personal = part(() => import("./Personal.js"));

/** What this viewer's «Сегодня» is made of. */
export const todayParts = ({ role, leadsTeam }: Viewer) =>
  [HomeHeader, ...(leadsTeam ? [TeamSales, TeamToday] : []), ...(role === "chatter" ? [Personal] : [])];

export function TodayScreen() {
  const { leadsTeam, role } = useMe();
  const [params] = useSearchParams();
  const both = leadsTeam && role !== "owner";
  const personal = both && (params.get("home") === "mine" || (role === "chatter" && !params.has("home")));
  const team = leadsTeam && !personal;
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
