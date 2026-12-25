import { Navigate, useLocation } from "react-router";
import { opensOwnShifts } from "@agency_hub_core/shared";
import { Skeleton } from "@agency_hub_core/ui";
import { useSectionPath } from "@/shared/links";
import { part, PartPlace } from "@/shared/part";
import { useMe, type Viewer } from "@/shared/useMe";

/**
 * One «Смены» (products plan §2.3, package W). A chatter's «Смены» opens «Мои» (their shifts with their reports) and has
 * «Команда» (the team's journal, `/shifts/team`); the owner and a team lead read the journal of their teams, and their
 * own shifts are that journal with `?mine=1`. Hub cuts every read to the viewer's teams.
 */
const Journal = part(() => import("./index.js").then((module) => ({ default: module.ShiftsScreen })));
const Mine = part(() => import("./mine/index.js").then((module) => ({ default: module.MyShiftsScreen })));

export const shiftsParts = (viewer: Viewer) => (opensOwnShifts(viewer) ? [Mine] : [Journal]);

function Loading() {
  return <div className="wb-content"><Skeleton height={320} radius={12} /></div>;
}

/** `/shifts`: a chatter's «Мои», anyone else's journal. */
export function ShiftsEntry() {
  const pathname = useSectionPath("shifts");
  const location = useLocation();
  if (pathname !== "/shifts") return <Navigate to={{ pathname, search: location.search, hash: location.hash }} replace />;
  return <PartPlace fallback={<Loading />}><Journal /></PartPlace>;
}

/** `/shifts/mine` (and every old «Мои смены»): a chatter's own; the owner's and a team lead's is the journal of theirs. */
export function MineEntry() {
  const me = useMe();
  const location = useLocation();
  if (!opensOwnShifts(me)) {
    const search = new URLSearchParams(location.search);
    search.set("mine", "1");
    return <Navigate to={{ pathname: "/shifts", search: `?${search.toString()}`, hash: location.hash }} replace />;
  }
  return <PartPlace fallback={<Loading />}><Mine /></PartPlace>;
}
