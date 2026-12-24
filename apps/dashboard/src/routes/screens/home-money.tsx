import { isHubBeta } from "@/lib/hubEdition";
/**
 * Group home-money: Главная and Деньги (design/screens/home-money.md). The routes
 * and what they render.
 */
import { Navigate, Route, useLocation } from "react-router";
import { useAuthMe } from "@/api/queries";
import type { LegacyRule } from "@/lib/redirects";
import { Legacy } from "../legacy.js";
import { named, Owner } from "./shared.js";

const OverviewPage = named(() => isHubBeta ? import("@/pages/OverviewPage.beta") : import("@/pages/OverviewPage.classic"), "OverviewPage");
const MonthPage = named(() => isHubBeta ? import("@/pages/money/month/MonthPage.beta") : import("@/pages/money/month/MonthPage"), "MonthPage");
const TransactionsPage = named(() => isHubBeta ? import("@/pages/money/TransactionsPage.beta") : import("@/pages/money/TransactionsPage"), "TransactionsPage");
const AiCostsPage = named(() => import("@/pages/money/costs/ai/AiCostsPage"), "AiCostsPage");
const ReconciliationPage = named(() => import("@/pages/money/costs/anthropic/ReconciliationPage"), "ReconciliationPage");
const OfapiCostsPage = named(() => import("@/pages/money/costs/onlyfans-api/OfapiCostsPage"), "OfapiCostsPage");

/**
 * `/money`, the section's address, by role (design/build-rules.md, R0б). The
 * owner goes where the redirect table says («Месяц»); a team lead, who has no
 * «Месяц» and no «Расходы», lands on his section's home, «Операции», not on a refusal.
 * The screens themselves keep their checks: a team lead who types
 * `/money/costs/…` is told «Нет доступа», and nothing of the costs is asked for.
 * ProtectedLayout renders this only once the role is known.
 */
export function MoneyIndex({ rule }: { rule: LegacyRule }) {
  const { data } = useAuthMe();
  const location = useLocation();
  if (data && data.user.role !== "owner") {
    return <Navigate to={{ pathname: "/money/transactions", search: location.search, hash: location.hash }} state={location.state} replace />;
  }
  return <Legacy rule={rule} />;
}

export function homeMoneyRoutes() {
  return (
    <>
      <Route index element={<OverviewPage />} />
      <Route path="money/transactions" element={<TransactionsPage />} />
      <Route element={<Owner />}>
        <Route path="money/month" element={<MonthPage />} />
        <Route path="money/costs/ai" element={<AiCostsPage />} />
        <Route path="money/costs/anthropic" element={<ReconciliationPage />} />
        <Route path="money/costs/onlyfans-api" element={<OfapiCostsPage />} />
      </Route>
    </>
  );
}
