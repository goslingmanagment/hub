import { isHubBeta } from "@/lib/hubEdition";
/**
 * Group stats: Статистика Fansly (design/screens/stats.md). Three tabs, every one
 * the owner's, every one only reads: Главное, Аудитория, Доход Fansly. «Контент» is ContentOps' «Статистика» since
 * package C2 (its old address: services/content-screens-moved.ts).
 * The old addresses (`?tab=`, `?days=`, `/analytics`) are led here by the legacy rules.
 */
import { Route } from "react-router";
import { named, Owner } from "./shared.js";

const StatsMainPage = named(() => isHubBeta ? import("@/pages/stats/StatsMainPage.beta") : import("@/pages/stats/StatsMainPage"), "StatsMainPage");
const StatsAudiencePage = named(() => import("@/pages/stats/StatsAudiencePage"), "StatsAudiencePage");
const StatsIncomePage = named(() => import("@/pages/stats/StatsIncomePage"), "StatsIncomePage");

export function statsRoutes() {
  return (
    <Route element={<Owner />}>
      <Route path="stats" element={<StatsMainPage />} />
      <Route path="stats/audience" element={<StatsAudiencePage />} />
      <Route path="stats/income" element={<StatsIncomePage />} />
    </Route>
  );
}
