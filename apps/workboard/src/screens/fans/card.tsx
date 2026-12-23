import { FanAnyPageScreen } from "./FanAnyPage.js";
import { FanCardPage } from "./FanCardPage.js";
import { FansFrame, PageHeader } from "./frame.js";

export function FanScreen() {
  return <FansFrame><FanCardPage /></FansFrame>;
}
export function FanAnyPage() {
  return <FansFrame><PageHeader /><FanAnyPageScreen /></FansFrame>;
}
