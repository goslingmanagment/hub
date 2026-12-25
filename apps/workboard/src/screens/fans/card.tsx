import { FanAnyPageScreen } from "./FanAnyPage.js";
import { FanCardPage } from "./FanCardPage.js";
import { PageHeader } from "./frame.js";

export function FanScreen() {
  return <FanCardPage />;
}
export function FanAnyPage() {
  return <><PageHeader /><div className="wb-content"><FanAnyPageScreen /></div></>;
}
