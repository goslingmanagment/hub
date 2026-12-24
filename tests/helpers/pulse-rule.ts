import type { FanPulseCalibration, FanPulseRow } from "@agency_hub_core/contracts";
import type { PulseAccount, PulseTalk } from "@agency_hub_core/db";
import { pulseAccessAt, pulsePriority } from "@agency_hub_core/shared";
import { pulsePaymentTests, pulsePausesBeside, pulseShare, sumPulseShares } from "../../apps/runtime/src/services/fan-pulse-calibration.ts";
import { pulseReading } from "../../apps/runtime/src/services/fan-pulse-rules.ts";

// «Пульс»'s rule as its rows put it together, for one reader and one moment.

/** The reader's own login. */
export const ME = 1;

export function pulseRow(a: PulseAccount, talk: PulseTalk | undefined, now: number, own: ReadonlySet<number> = new Set([ME])): FanPulseRow {
  const { score, ...row } = pulseReading(a, talk, now)({ elsewhere: a.elsewhere, otherContact: a.otherContact, mine: !!a.queue?.mine, own });
  const access = pulseAccessAt(row.access, row.seenAt, now);
  return { ...row, access, priority: pulsePriority({ score, ...row, access }, row.seenAt, now) };
}

export function calibratePulse(accounts: readonly PulseAccount[], talks: ReadonlyMap<string, PulseTalk>, now: number): FanPulseCalibration {
  const shares = accounts.flatMap((a) => {
    const share = pulseShare(a, a.conversation ? talks.get(a.conversation) : undefined, now);
    return share === null ? [] : [{ share, peerMask: a.peerMask ?? 0 }];
  });
  return {
    ...sumPulseShares(shares.map((one) => one.share), now),
    paymentTests: pulsePaymentTests(shares.map(({ share, peerMask }) => pulsePausesBeside(share.pauses, peerMask))),
  };
}
