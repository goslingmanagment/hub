import { useLocation } from "react-router";
import { Tabs } from "@agency_hub_core/ui";
import { carryParams } from "@/shared/links";

/** «Команда»'s tabs (products plan §2.3): the people at work, and the newcomers' first week. The period and the page stay. */
export function TeamTabs() {
  const search = carryParams(useLocation().search).toString();
  return (
    <Tabs
      label="Команда"
      items={[
        { to: { pathname: "/team", search }, label: "Люди", end: true },
        { to: { pathname: "/team/newcomers", search }, label: "Новички", end: true },
      ]}
    />
  );
}
