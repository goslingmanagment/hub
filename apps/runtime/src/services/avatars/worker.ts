import { createHash, randomBytes } from "node:crypto";

import { claimWaitingAvatar, completeAvatar, failAvatar, sweepRawAvatars, type WaitingAvatar } from "@agency_hub_core/db";

import type { AppContext } from "../../bootstrap.ts";
import { downloadOnlyFansAvatar } from "../egress/avatar-download.ts";
import { resolveEgress } from "../egress/resolver.ts";
import { ensureQueueCreated, type QueueCreationClient } from "../sync-queue.ts";
import { encodeAvatar } from "./image.ts";

// The worker's part of the avatars (0551): every minute it takes the pictures that wait, one at a time, outside any sync
// transaction. A Fansly one lies in the row as its page's sync fetched it; an OnlyFans one is downloaded here, through the
// exit of a page that has the fan. What would not come out is tried again a day later.

export const AVATARS_QUEUE = "avatars.process";
/** A pass ends with this many pictures or this long, whichever comes first: the next one is a minute away. */
const PASS_LIMIT = 60;
const PASS_MS = 40_000;

export interface AvatarPass {
  encoded: number;
  /** By why: `not_an_image`, `no_page`, `http_status`, … */
  failed: Partial<Record<string, number>>;
  swept: number;
}

export async function processWaitingAvatars(
  app: Pick<AppContext, "db" | "config">, options: { limit?: number; fetchImpl?: typeof fetch } = {},
): Promise<AvatarPass> {
  const pass: AvatarPass = { encoded: 0, failed: {}, swept: await sweepRawAvatars(app.db) };
  const until = Date.now() + PASS_MS;
  for (let taken = 0; taken < (options.limit ?? PASS_LIMIT) && Date.now() < until; taken += 1) {
    const waiting = await claimWaitingAvatar(app.db);
    if (waiting === null) break;
    const made = await pictureOf(app, waiting, options.fetchImpl);
    if (typeof made === "string") {
      await failAvatar(app.db, waiting);
      pass.failed[made] = (pass.failed[made] ?? 0) + 1;
      continue;
    }
    const kept = await completeAvatar(app.db, {
      id: waiting.id, sourceRef: waiting.sourceRef, image: made,
      sha256: createHash("sha256").update(made).digest("hex"), newKey: randomBytes(16).toString("hex"),
    });
    // Null: the platform named another picture meanwhile, and that one waits in its turn.
    if (kept !== null) pass.encoded += 1;
  }
  return pass;
}

/** The encoded picture, or why there is none. */
async function pictureOf(app: Pick<AppContext, "db" | "config">, waiting: WaitingAvatar, fetchImpl?: typeof fetch): Promise<Buffer | string> {
  let bytes = waiting.raw;
  if (bytes === null) {
    if (waiting.egressPageId === null) return "no_page";
    const egress = await resolveEgress(app, { kind: "page", pageId: waiting.egressPageId }).catch(() => null);
    if (egress?.dispatcher == null) return "no_egress";
    try {
      const answer = await downloadOnlyFansAvatar({ url: waiting.sourceRef, dispatcher: egress.dispatcher, ...(fetchImpl && { fetchImpl }) });
      if (!answer.ok) return answer.reason;
      bytes = answer.bytes;
    } finally {
      await egress.close();
    }
  }
  return await encodeAvatar(bytes) ?? "not_an_image";
}

/** One pass of the job. Its returned `detail` is its routine's line in «Система → Состояние». */
export async function runAvatarsTick(app: AppContext): Promise<{ detail: string }> {
  const pass = await processWaitingAvatars(app);
  const failed = Object.values(pass.failed).reduce<number>((sum, count) => sum + (count ?? 0), 0);
  if (pass.encoded + failed + pass.swept > 0) app.logger.info(pass, "avatars processed");
  return { detail: `Аватарок готово ${pass.encoded}, не вышло ${failed}` };
}

export async function ensureAvatarsQueue(boss: QueueCreationClient, createdQueues?: Set<string>) {
  await ensureQueueCreated(boss, AVATARS_QUEUE, { policy: "exclusive" }, createdQueues);
}

export async function ensureAvatarsSchedule(boss: QueueCreationClient) {
  await boss.schedule?.(AVATARS_QUEUE, "* * * * *", null, { tz: "UTC" });
}
