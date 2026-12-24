import { isHubBeta } from "@/lib/hubEdition";
/** The owner inbox combines decisions and checks across all three products. */
import { Route } from "react-router";
import { named, Owner } from "./shared.js";

const WaitingPage = named(() => isHubBeta ? import("@/pages/waiting/WaitingPage.beta") : import("@/pages/waiting/WaitingPage"), "WaitingPage");

export function waitingRoutes() {
  return (
    <Route element={<Owner />}>
      <Route path="waiting" element={<WaitingPage />} />
    </Route>
  );
}
