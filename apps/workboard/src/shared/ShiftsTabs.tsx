import { useLocation } from "react-router";
import { Tabs } from "@agency_hub_core/ui";
import { carryParams } from "./links";
import { useMe } from "./useMe";

/**
 * The tabs of «Смены» (products plan §2.3, package W): a chatter's «Мои» (their own shifts with their reports) and
 * «Команда» (the shifts of their teams; Hub cuts them to the teams, services/teams.ts); the owner and a team lead read
 * the journal of their teams. Everyone has «Отчёты» (every report of the teams' shifts, owner 2026-11-19) and
 * «График»: the standing schedule of the teams. A tab keeps the period and the page, as the menu's items do.
 */
export function ShiftsTabs() {
  const { role } = useMe();
  const search = carryParams(useLocation().search).toString();
  const items = role === "chatter"
    ? [
      { pathname: "/shifts/mine", label: "Мои" },
      { pathname: "/shifts/team", label: "Команда" },
      { pathname: "/shifts/reports", label: "Отчёты" },
      { pathname: "/shifts/schedule", label: "График" },
    ]
    : [{ pathname: "/shifts", label: "Журнал" }, { pathname: "/shifts/reports", label: "Отчёты" }, { pathname: "/shifts/schedule", label: "График" }];
  return <Tabs label="Смены" items={items.map(({ pathname, label }) => ({ to: { pathname, search }, label, end: true }))} />;
}
