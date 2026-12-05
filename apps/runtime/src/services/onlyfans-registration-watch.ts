import { ONLYFANS_REGISTRATION_MATTER_KINDS } from "@agency_hub_core/contracts";
import { listOnlyfansRegistrationAnchors, type MatterOpenInput } from "@agency_hub_core/db";

import type { AppContext } from "../bootstrap.ts";
import { reconcileKindMatters } from "./matters.ts";
import {
  buildOnlyfansCalibration,
  ONLYFANS_REGISTRATION_STALE_DAYS,
  utcDayString,
  type OnlyfansCalibration,
} from "./onlyfans-registration.ts";
import { ensureQueueCreated, type QueueCreationClient } from "./sync-queue.ts";

/**
 * «Регистрация» on OnlyFans, its watch (services/onlyfans-registration.ts): every half hour the known days are read
 * afresh and the owner's two matters made what they say, the pass their one writer —
 * - `registration.of_order`: known days out of order with the account numbers (the estimate is off beyond a day or a
 *   few of them; exact days are told all the same);
 * - `registration.of_stale`: no known day newer than three weeks (above the newest known number the estimate only
 *   says «not later than»). Not while Hub knows no day at all: there is nothing to go stale.
 * Each closes itself once its cause is gone. Nothing is sent. A matter of no fan holds counts only: never a fan's
 * number or day (an erasure would not reach it).
 */

export const ONLYFANS_REGISTRATION_WATCH_QUEUE = "onlyfans.registration-watch";

const DAY_MS = 86_400_000;

/** The matters the calibration calls for now. Pure. */
export function onlyfansRegistrationFindings(calibration: OnlyfansCalibration, now: Date): MatterOpenInput[] {
  const findings: MatterOpenInput[] = [];
  const base = { source: "server" as const, object: null, pageIds: [], owner: { role: "owner" as const }, money: false, link: null };
  if (calibration.inversions > 0) {
    findings.push({
      ...base,
      key: "registration.of_order:onlyfans",
      kind: "registration.of_order",
      title: calibration.quarantined
        ? `Оценка даты регистрации OnlyFans выключена: известные даты идут не по порядку номеров (${calibration.inversions})`
        : `Известные даты регистрации OnlyFans идут не по порядку номеров (${calibration.inversions}), оценка пока работает`,
      evidence: {
        anchors: calibration.anchorUids.length,
        inversions: calibration.inversions,
        severeInversions: calibration.severeInversions,
        estimateOff: calibration.quarantined,
      },
    });
  }
  if (calibration.newestDay !== null) {
    const staleDays = Math.floor(now.getTime() / DAY_MS) - calibration.newestDay;
    if (staleDays > ONLYFANS_REGISTRATION_STALE_DAYS) {
      findings.push({
        ...base,
        key: "registration.of_stale:onlyfans",
        kind: "registration.of_stale",
        title: `Новых дат регистрации OnlyFans нет ${staleDays} дн.: для самых новых аккаунтов оценка только «не позже»`,
        evidence: { anchors: calibration.anchorUids.length, newestOn: utcDayString(calibration.newestDay), staleDays },
      });
    }
  }
  return findings;
}

export async function runOnlyfansRegistrationWatch(
  app: Pick<AppContext, "db" | "logger">,
  now: Date = new Date(),
): Promise<{ opened: number; closed: number; anchors: number; inversions: number; quarantined: boolean }> {
  // The known days alone: the order and the newest day need no envelope.
  const calibration = buildOnlyfansCalibration({ anchors: await listOnlyfansRegistrationAnchors(app.db), activity: [], now });
  const tally = await reconcileKindMatters(app, {
    kinds: ONLYFANS_REGISTRATION_MATTER_KINDS,
    inputs: onlyfansRegistrationFindings(calibration, now),
    onOpenError: (error, key) => app.logger.error({ err: error, key }, "OnlyFans registration watch: a matter could not be opened"),
    onCloseError: (error, key) => app.logger.error({ err: error, key }, "OnlyFans registration watch: a matter could not be closed"),
  }, now);
  return {
    ...tally,
    anchors: calibration.anchorUids.length,
    inversions: calibration.inversions,
    quarantined: calibration.quarantined,
  };
}

export async function ensureOnlyfansRegistrationWatchQueue(boss: QueueCreationClient, createdQueues?: Set<string>) {
  await ensureQueueCreated(boss, ONLYFANS_REGISTRATION_WATCH_QUEUE, { policy: "exclusive" }, createdQueues);
}

export async function ensureOnlyfansRegistrationWatchSchedule(boss: QueueCreationClient) {
  if (!boss.schedule) return;
  await boss.schedule(ONLYFANS_REGISTRATION_WATCH_QUEUE, "*/30 * * * *", null, { tz: "UTC" });
}
