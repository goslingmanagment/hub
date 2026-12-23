import { FansFrame } from "./frame.js";
import { PayersPage } from "./PayersPage.js";

/** The first list opens without the other tabs, the fan's card or its editor. */
export function FansScreen() {
  return <FansFrame><PayersPage /></FansFrame>;
}
