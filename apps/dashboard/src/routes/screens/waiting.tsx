/** The owner inbox combines decisions and checks across all three products. */
import { Route } from "react-router";
import { named, Owner } from "./shared.js";

const WaitingPage = named(() => import("@/pages/waiting/WaitingPage"), "WaitingPage");

export function waitingRoutes() {
  return (
    <Route element={<Owner />}>
      <Route path="waiting" element={<WaitingPage />} />
    </Route>
  );
}
