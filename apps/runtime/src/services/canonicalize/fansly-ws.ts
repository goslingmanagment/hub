import { FANSLY_WS_CAPTURE_KIND } from "@agency_hub_core/shared";
import { isRecord, type CanonicalizableObservation } from "./types.ts";

export function canParseFanslyWsObservation(observation: CanonicalizableObservation) {
  return observation.source === "fansly_ws" && observation.platform === "fansly"
    && observation.accountId !== null && observation.kind === FANSLY_WS_CAPTURE_KIND
    && isRecord(observation.payload) && observation.payload.codec === FANSLY_WS_CAPTURE_KIND
    && typeof observation.payload.frame === "string";
}
