import { useHref, useLocation } from "react-router";
import { addressApp, matchScreen, WORKBOARD_PATH } from "../screens.js";

/** React Router strips the edition and preview base. The screen table always uses the canonical product path. */
export function useScreenRow() {
  const { pathname } = useLocation();
  const base = addressApp(useHref("/")) === "workboard" ? WORKBOARD_PATH.slice(0, -1) : "";
  return matchScreen(base + pathname)?.screen ?? null;
}
