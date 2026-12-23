import { FanAnyPageScreen } from "./FanAnyPage.js";
import { FanCardPage } from "./FanCardPage.js";
import { FansFrame } from "./frame.js";

export function FanScreen() {
  return <FansFrame><FanCardPage /></FansFrame>;
}
export function FanAnyPage() {
  return <FansFrame><FanAnyPageScreen /></FansFrame>;
}
