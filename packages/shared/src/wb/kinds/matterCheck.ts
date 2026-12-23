import type { MatterKindState } from "../rules/waiting.ts";

/** Whether Hub knows a kind of matters now, for a kind its own server keeps. The key is the kind; no row — whoever writes it says all there is. */
export interface WbMatterCheckDoc extends MatterKindState {
  /** Whose the kind's matters are, so «не проверено» shows to them with nothing open in it; null — nobody's by role. */
  role: "owner" | "team_lead" | null;
}
