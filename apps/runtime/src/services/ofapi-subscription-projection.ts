// Live subscription projection (Phase 3 of docs/ofapi-parity-plan.md, D8):
// post-settle projection of subscriptions.new / subscriptions.renewed journal
// rows into page_subscriptions / page_fans for OFAPI-mapped OnlyFans pages,
// keeping the subscriber set fresh between audience sweeps. Same invariants as
// the DM projection: never blocks or fails the settle/fanout
// path, idempotent, bookkeeping on the journal row, sweep retries failures.
// The webhook payload carries no renew/expiry dates — those stay whatever the
// sweep last wrote and only ever advance forward. `subscriptions.expired`
// carries the subscriber's `joinDate` (OnlyFans' registration day): written
// onto the fan when Hub holds none, bound to `payload.user` alone and never to
// the page's own account (services/onlyfans-registration.ts). A notification
// whose subType is not a subscription (CLIENT_AUDIENCE_NEW_IGNORED_SUB_TYPES:
// the top-fan award) is skipped. An unknown price is written as null, which
// keeps the stored price (fans.ts upsertPageSubscription).

import {
  CLIENT_AUDIENCE_NEW_IGNORED_SUB_TYPES,
  findActiveOfapiPageForLiveConsumer,
  findPageSubscription,
  readOnlyfansJoinDays,
  refreshPageSubscriberCount,
  upsertFanPageExternalPresences,
  upsertFanPages,
  upsertFans,
  upsertPageSubscription,
} from "@agency_hub_core/db";
import {
  dollarsToMills,
  OFAPI_EXTERNAL_PRESENCE_SOURCE_LAST_SEEN,
} from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { parseOfapiPpvAmountUsd } from "./canonicalize/ofapi-webhook.ts";
import {
  settleOfapiJournalProjection,
  sweepOfapiJournalProjection,
} from "./ofapi-journal-projection.ts";
import {
  asRecord,
  idToString,
  ofapiWebhookEnvelopeSchema,
  parseOfapiTimestamp,
} from "./ofapi-payloads.ts";
import { joinDateOfOfapiUser, noteOnlyfansJoinDates } from "./onlyfans-registration.ts";

export const OFAPI_SUBSCRIPTION_PROJECTION_EVENT_TYPES = [
  "subscriptions.new",
  "subscriptions.renewed",
  "subscriptions.expired",
] as const;

export function isOfapiSubscriptionProjectionEventType(eventType: string) {
  return (OFAPI_SUBSCRIPTION_PROJECTION_EVENT_TYPES as readonly string[]).includes(eventType);
}

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

// replacePairs["{PRICE}"] is the price of THIS subscription to our page: a
// formatted string like "$4.99" (read by the same strict dollar parser as a PPV
// amount), or "free" for a free page and a free trial. Anything else (absent,
// unreadable, out of range) is unknown: null, and the projection keeps the
// price it already has.
function parseSubscriptionPrice(value: unknown): number | null {
  if (typeof value !== "string") {
    return null;
  }
  const text = value.trim();
  return text.toLowerCase() === "free" ? 0 : parseOfapiPpvAmountUsd(text);
}

export interface OfapiSubscriptionEventData {
  fanId: string;
  username: string | null;
  displayName: string | null;
  occurredAt: Date | null;
  priceDollars: number | null;
  lastSeenAt: Date | null;
  expiredAt: Date | null;
  /** The subscriber's OnlyFans registration day, from `payload.user` itself; null without one. */
  joinDate: Date | null;
  /** OnlyFans' notification subType (`new_subscriber`, `customer_award_for_model_top`, …); null without one. */
  subType: string | null;
}

/**
 * Maps a subscriptions.* payload; returns null when the subscriber identity is
 * missing. The subscriber is payload.user (full OF user object) — payload's
 * top-level user_id is NOT trusted (in other notification payloads it carries
 * the creator's id). The price comes only from replacePairs["{PRICE}"]:
 * payload.user.subscribePrice is the price of the FAN's own creator page, not
 * what he paid for ours.
 */
export function parseOfapiSubscriptionPayload(
  payload: Record<string, unknown>,
): OfapiSubscriptionEventData | null {
  const user = asRecord(payload.user);
  const fanId = idToString(user?.id);
  if (!user || !fanId) {
    return null;
  }

  const replacePairs = asRecord(payload.replacePairs);
  const joined = joinDateOfOfapiUser(user);

  return {
    fanId,
    username: nonEmpty(user.username),
    displayName: nonEmpty(user.name) ?? nonEmpty(user.displayName),
    occurredAt: parseOfapiTimestamp(payload.createdAt),
    expiredAt: parseOfapiTimestamp(payload.expiredAt),
    priceDollars: parseSubscriptionPrice(replacePairs?.["{PRICE}"]),
    lastSeenAt: parseOfapiTimestamp(user.lastSeen),
    joinDate: joined !== null && joined.platformUserId === fanId ? joined.day : null,
    subType: nonEmpty(payload.subType),
  };
}

/** Notifications OnlyFans files under `subscribed` that are not a subscription (an award to a top fan). */
function isIgnoredSubscriptionSubType(subType: string | null): boolean {
  return subType !== null && (CLIENT_AUDIENCE_NEW_IGNORED_SUB_TYPES as readonly string[]).includes(subType);
}

type OfapiSubscriptionProjectionOutcome =
  | { status: "projected" }
  | { status: "skipped"; reason: string };

interface OfapiSubscriptionProjectableRow {
  id: number;
  eventType: string;
  ofapiAccountId: string | null;
  payload: Record<string, unknown>;
  projectionStatus: string;
  receivedAt: Date;
}

async function projectOfapiSubscriptionEvent(
  app: AppContext,
  row: OfapiSubscriptionProjectableRow,
): Promise<OfapiSubscriptionProjectionOutcome> {
  if (!isOfapiSubscriptionProjectionEventType(row.eventType)) {
    return { status: "skipped", reason: `Event type "${row.eventType}" is not projected` };
  }

  const envelope = ofapiWebhookEnvelopeSchema.safeParse(row.payload);
  if (!envelope.success) {
    return { status: "skipped", reason: "Journaled payload is not a valid OFAPI envelope" };
  }

  const page = row.ofapiAccountId
    ? await findActiveOfapiPageForLiveConsumer(app.db, row.ofapiAccountId)
    : null;
  if (!page) {
    return {
      status: "skipped",
      reason: row.ofapiAccountId
        ? `No page mapped to OFAPI account "${row.ofapiAccountId}"`
        : "Envelope has no account_id",
    };
  }
  if (page.platform !== "onlyfans") {
    return { status: "skipped", reason: "Mapped page is not an OnlyFans page" };
  }

  const payload = asRecord(envelope.data.payload) ?? {};
  const parsed = parseOfapiSubscriptionPayload(payload);
  if (!parsed) {
    return { status: "skipped", reason: "Subscription payload is missing the subscriber identity" };
  }
  // An award is not a subscription: it touches no fan, subscription or subscriber count.
  if (isIgnoredSubscriptionSubType(parsed.subType)) {
    return { status: "skipped", reason: `Ignored subscription subType "${parsed.subType}"` };
  }

  const expired = row.eventType === "subscriptions.expired";
  if (expired && !parsed.expiredAt) {
    return { status: "skipped", reason: "Expiry requires the provider expiredAt period boundary" };
  }
  const occurredAt = (expired ? parsed.expiredAt : parsed.occurredAt) ?? row.receivedAt;
  // The subscriber's day, never the page's own account's (its id is the page's platform account id).
  const joinDate = expired && parsed.joinDate !== null && parsed.fanId !== page.platformAccountId ? parsed.joinDate : null;
  const told = new Map(joinDate === null ? [] : [[parsed.fanId, joinDate] as const]);
  let stored = new Map<string, Date | null>();

  await app.db.transaction(async (tx) => {
    stored = await readOnlyfansJoinDays(tx, [...told.keys()]);
    const [fan] = await upsertFans(tx, [{
      platform: "onlyfans" as const,
      platformUserId: parsed.fanId,
      ...(parsed.username !== null ? { username: parsed.username } : {}),
      ...(parsed.displayName !== null ? { displayName: parsed.displayName } : {}),
      ...(joinDate !== null ? { createdAtExternal: joinDate } : {}),
    }]);
    if (!fan) {
      throw new Error("Fan upsert returned no row");
    }

    // P-26: lock the row for the whole read-carry-forward-upsert cycle. The
    // audience sweep owns renew/expiry dates and the generation stamp; without
    // the lock a sweep landing between this read and the full-row upsert below
    // would get its fresher dates clobbered back to this stale snapshot (the
    // same lost-update shape as B11). Lock order — fans before subscriptions —
    // matches the sweep's applyActiveFans.
    const existing = await findPageSubscription(tx, {
      platformAccountId: page.id,
      platformSubscriptionId: parsed.fanId,
      forUpdate: true,
    });

    // Guard ALL material, not just its timestamp. A completed audience sweep
    // can also retire a subscription newer than the arriving notification.
    if (existing && ((existing.sourceUpdatedAt && existing.sourceUpdatedAt > occurredAt) ||
        (!existing.isCurrent && existing.lastSeenAt > occurredAt && existing.canonicalStatus !== "expired") ||
        (expired && existing.sourceUpdatedAt?.getTime() === occurredAt.getTime() && existing.isCurrent))) return;

    const sourceCreatedAt = existing?.sourceCreatedAt ?? occurredAt;
    // Forward-only: an out-of-order older event never regresses the timestamp.
    const sourceUpdatedAt = existing?.sourceUpdatedAt && existing.sourceUpdatedAt > occurredAt
      ? existing.sourceUpdatedAt
      : occurredAt;

    const subscription = await upsertPageSubscription(tx, {
      platformSubscriptionId: parsed.fanId,
      platformAccountId: page.id,
      fanId: fan.id,
      rawStatus: existing?.rawStatus ?? 0,
      canonicalStatus: expired ? "expired" : "active",
      isCurrent: !expired,
      lifecycleEvidenceAt: occurredAt,
      // The price of THIS subscription when the notification names it; null keeps
      // the stored one (an expiry names none). The renew price is the sweep's
      // (regularPrice): never this event's trial or promo price.
      priceMills: !expired && parsed.priceDollars !== null ? dollarsToMills(parsed.priceDollars) : null,
      renewPriceMills: null,
      autoRenew: existing?.autoRenew ?? null,
      billingCycleDays: existing?.billingCycleDays ?? null,
      durationDays: existing?.durationDays ?? null,
      // The webhook has no dates; the audience sweep owns renew/expiry.
      renewDate: existing?.renewDate ?? null,
      sourceCreatedAt,
      sourceUpdatedAt,
      endsAt: expired ? occurredAt : existing?.endsAt ?? null,
      lastSeenGeneration: existing?.lastSeenGeneration ?? null,
    });

    if (!subscription) return;
    await upsertFanPages(tx, [{
      fanId: fan.id,
      platformAccountId: page.id,
      isSubscriber: !expired,
      subscriberSince: sourceCreatedAt,
      subscriptionExpiresAt: expired ? occurredAt : existing?.endsAt ?? null,
      autoRenew: existing?.autoRenew ?? null,
    }]);
    await refreshPageSubscriberCount(tx, page.id);

    if (parsed.lastSeenAt) {
      await upsertFanPageExternalPresences(tx, [{
        fanId: fan.id,
        platformAccountId: page.id,
        externalPresenceAt: parsed.lastSeenAt,
        externalPresenceObservedAt: row.receivedAt,
        externalPresenceSource: OFAPI_EXTERNAL_PRESENCE_SOURCE_LAST_SEEN,
      }]);
    }
  });
  await noteOnlyfansJoinDates(app, { source: "subscriptions_expired", told, stored });

  return { status: "projected" };
}

/**
 * Post-settle hook (same contract as the DM projection): flag-gated, never
 * throws into the event processor, outcomes recorded on the journal row.
 */
export async function runOfapiSubscriptionProjectionForSettledRow(
  app: AppContext,
  row: OfapiSubscriptionProjectableRow,
) {
  if (
    !isOfapiSubscriptionProjectionEventType(row.eventType)
  ) {
    return;
  }
  if (row.projectionStatus !== "pending" && row.projectionStatus !== "failed") {
    return;
  }

  await settleOfapiJournalProjection(app, row, {
    project: () => projectOfapiSubscriptionEvent(app, row),
    failureLog: "OFAPI subscription projection failed; the sweep will retry",
  });
}

/** Minutely sweep: re-projects pending/failed subscription rows (cap 5 attempts). */
export async function sweepOfapiSubscriptionProjections(app: AppContext) {
  return sweepOfapiJournalProjection(app, OFAPI_SUBSCRIPTION_PROJECTION_EVENT_TYPES, runOfapiSubscriptionProjectionForSettledRow);
}
