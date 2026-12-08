import { customOrderCode, REVERSAL_MATTER_KINDS, type PaymentReversalAckResponse } from "@agency_hub_core/contracts";
import {
  acknowledgePaymentReversal,
  closeMatter,
  getPaymentReversal,
  isTestPage,
  listChargebackReviewCandidates,
  type ChargebackReviewCandidateRow,
  type Database,
  type MatterActor,
  type MatterOpenInput,
} from "@agency_hub_core/db";
import { formatUsdFromMills } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { ConflictError, NotFoundError } from "./errors.ts";
import type { AuthPrincipal } from "./auth.ts";
import { reconcileKindMatters } from "./matters.ts";
import {
  evaluateReversalEvents,
  isReversalInScopeForDeduction,
  type EvaluatedReversalEvent,
} from "./reversal-deductions-read.ts";
import { realmOf, requireSameRealm } from "./sandbox/realm.ts";

/**
 * The owner's review of a chargeback or a refund (0454, `chargeback.review`), its one writer this pass: a live event
 * that took money back and needs the owner's look waits in «Ждут вас» (group «Проверки ledger», Hub) until the owner
 * says «Проверено» (`POST /api/v1/payment-reversals/:id/ack`, the owner's agent `chargeback.ack`), or its cause is gone.
 *
 * An event opens one when it is live (not history, not a test page's) and not acknowledged, and its custom order's own
 * matter does not stand for it (checks.ts `custom.paid_conflict`: an order not closed or cancelled whose payment was
 * taken back, no word of the owner's), and:
 *   - it took or may take money (`linked`, `unresolved`, `unlinked`) of at least $50.00 gross, or — the platform named
 *     no gross (a Fansly day's bucket) — $40.00 net; or its sale paid a custom order already closed;
 *   - or its sale never counted (`sale_not_counted`: bounced in the hold) and paid a custom order already closed. A hold
 *     bounce of a plain sale took no money that counted: the alert and the fan's badge say it, no matter.
 * Every pass is given the whole live set, so an event that is no longer one closes (cause gone): voided, merged, or
 * its sale now paying an open order (the order's matter takes it over). Acknowledged events are never read again.
 */

/** At least this much gross takes the owner's look ($50.00). */
export const CHARGEBACK_REVIEW_GROSS_MILLS = 50_000n;
/** With no gross from the platform, at least this much net ($40.00). */
export const CHARGEBACK_REVIEW_NET_MILLS = 40_000n;

const KIND_WORD: Readonly<Record<string, string>> = { chargeback: "чарджбэк", refund: "возврат" };

export const chargebackReviewKey = (eventId: number) => `chargeback.review:${eventId}`;

/** Whether an event waits for the owner's look, by the rule above (the candidates are live, unacknowledged already). Pure. */
export function chargebackReviewWanted(row: Pick<ChargebackReviewCandidateRow, "state" | "grossMills" | "netMills" | "customOrderState" | "customPaidConflict">): boolean {
  if (row.customPaidConflict) return false;
  const closedCustom = row.customOrderState === "closed";
  if (row.state === "sale_not_counted") return closedCustom;
  if (row.state !== "linked" && row.state !== "unresolved" && row.state !== "unlinked") return false;
  if (closedCustom) return true;
  if (row.grossMills !== null) return row.grossMills >= CHARGEBACK_REVIEW_GROSS_MILLS;
  return row.netMills !== null && row.netMills >= CHARGEBACK_REVIEW_NET_MILLS;
}

function amountWords(row: Pick<ChargebackReviewCandidateRow, "grossMills" | "netMills">): string {
  if (row.grossMills !== null) return formatUsdFromMills(row.grossMills);
  if (row.netMills !== null) return `${formatUsdFromMills(row.netMills)} на руки`;
  return "сумма не указана";
}

/** The matters of in-scope events waiting for an owner clawback decision (`needsDecision: true`). Pure. */
export function chargebackDecisionFindings(items: readonly EvaluatedReversalEvent[]): MatterOpenInput[] {
  return items.filter((item) => item.pending).map((item) => {
    const row = item.event;
    const what = KIND_WORD[row.kind] ?? row.kind;
    const custom = row.customOrderId === null ? null : customOrderCode(row.customOrderId);
    const gross = row.grossMills ?? BigInt(row.saleGrossMills);
    const net = row.netMills ?? BigInt(row.saleNetMills);
    const amount = formatUsdFromMills(gross > 0n ? gross : net);
    const title = custom !== null && row.customOrderState === "closed"
      ? `Решите вычет по ${what === "чарджбэк" ? "чарджбэку" : "возврату"} (закрытый кастом ${custom}, ${amount}): ${row.pageLabel}`
      : `Решите вычет по ${what === "чарджбэк" ? "чарджбэку" : "возврату"} ${amount}: ${row.pageLabel}`;
    return {
      key: chargebackReviewKey(row.id),
      kind: "chargeback.review",
      source: "server",
      title: title.slice(0, 300),
      object: { type: "payment_reversal", id: String(row.id) },
      pageIds: [row.pageId],
      owner: { role: "owner" },
      money: true,
      evidence: {
        eventId: row.id,
        transactionId: row.transactionId,
        kind: row.kind,
        platform: row.platform,
        state: row.state,
        needsDecision: true,
        targetsCount: item.pendingTargets.length,
        grossMills: Number(gross),
        netMills: Number(net),
        saleAt: row.saleOccurredAt.toISOString(),
        reversedAt: (row.reversedAt ?? row.firstSeenAt).toISOString(),
        reversedAtBasis: row.reversedAtBasis,
        since: row.firstSeenAt.toISOString(),
        ...(custom === null ? {} : { customCode: custom, customState: row.customOrderState }),
      },
      // Never embed fanRef in matter link (fan erasure invariant); open the Workboard Chargebacks group.
      link: "/workboard/waiting#chargebacks",
    };
  });
}

/** The matters of out-of-scope events that wait for the owner's look (`needsDecision: false`). Pure. */
export function chargebackReviewFindings(rows: readonly ChargebackReviewCandidateRow[]): MatterOpenInput[] {
  return rows.filter(chargebackReviewWanted).map((row) => {
    const what = KIND_WORD[row.kind] ?? row.kind;
    const custom = row.customOrderId === null ? null : customOrderCode(row.customOrderId);
    const title = custom !== null && row.customOrderState === "closed"
      ? `Проверьте ${what} по закрытому кастому ${custom} (${amountWords(row)}): ${row.pageLabel}`
      : `Проверьте ${what} ${amountWords(row)}: ${row.pageLabel}`;
    return {
      key: chargebackReviewKey(row.id),
      kind: "chargeback.review",
      source: "server",
      title: title.slice(0, 300),
      object: { type: "payment_reversal", id: String(row.id) },
      pageIds: [row.pageId],
      owner: { role: "owner" },
      money: true,
      evidence: {
        eventId: row.id,
        kind: row.kind,
        platform: row.platform,
        state: row.state,
        needsDecision: false,
        resolveReason: row.resolveReason,
        grossMills: row.grossMills === null ? null : Number(row.grossMills),
        netMills: row.netMills === null ? null : Number(row.netMills),
        saleAt: row.saleAt?.toISOString() ?? null,
        reversedAt: (row.reversedAt ?? row.firstSeenAt).toISOString(),
        reversedAtBasis: row.reversedAtBasis,
        // Since the hub learned of it (waiting-groups.ts `waitingSinceOf`).
        since: row.firstSeenAt.toISOString(),
        ...(custom === null ? {} : { customCode: custom, customState: row.customOrderState }),
      },
      // Never embed fanRef in matter link (fan erasure invariant); open the Workboard Chargebacks group.
      link: "/workboard/waiting#chargebacks",
    };
  });
}

/** One pass: the open `chargeback.review` matters become what in-scope decisions + out-of-scope review events say. */
export async function reconcilePaymentReversalMatters(
  app: Pick<AppContext, "db" | "logger">,
  now: Date = new Date(),
): Promise<{ opened: number; closed: number }> {
  const [evaluated, reviewCandidates] = await Promise.all([
    evaluateReversalEvents(app.db, { realm: "live", includeComments: false }),
    listChargebackReviewCandidates(app.db),
  ]);
  const inScopeIds = new Set(evaluated.filter((item) => item.inScope).map((item) => item.event.id));
  const decisionInputs = chargebackDecisionFindings(evaluated);
  const reviewInputs = chargebackReviewFindings(reviewCandidates.filter((row) => !inScopeIds.has(row.id)));
  return reconcileKindMatters(app, {
    kinds: REVERSAL_MATTER_KINDS,
    inputs: [...decisionInputs, ...reviewInputs],
    closeAs: "server",
    onOpenError: (error, key) => app.logger.error({ err: error, key }, "payment reversals: a review matter could not be opened"),
    onCloseError: (error, key) => app.logger.error({ err: error, key }, "payment reversals: a review matter could not be closed"),
  }, now);
}

/**
 * The owner's «Проверено» on an out-of-scope event: who and when on the event, and its matter resolved, in one transaction.
 * Refuses in-scope events with `409 needs_decision` (those must be decided via «Вычесть» / «На агентство»).
 * An event of the other realm answers as one that does not exist.
 */
export async function acknowledgePaymentReversalAs(
  app: { db: Database },
  principal: AuthPrincipal,
  input: { id: number; byUserId: number | null; actor: MatterActor; now?: Date },
): Promise<PaymentReversalAckResponse> {
  const notFound = () => new NotFoundError("No such chargeback or refund");
  const found = await getPaymentReversal(app.db, input.id);
  if (found === null) throw notFound();
  requireSameRealm(principal, await isTestPage(app.db, found.platformAccountId), notFound);
  const scope = await isReversalInScopeForDeduction(app.db, found.id, realmOf(principal));
  if (scope.inScope) {
    throw new ConflictError("Возврат относится к расчётам с 18.11: примите решение «Вычесть» или «На агентство»", {
      reason: "needs_decision",
    });
  }
  const now = input.now ?? new Date();
  const key = chargebackReviewKey(found.id);
  return app.db.transaction(async (tx) => {
    const db = tx as unknown as Database;
    const event = await acknowledgePaymentReversal(db, { id: found.id, userId: input.byUserId, at: now });
    if (event === null || event.acknowledgedAt === null) throw notFound();
    const closed = await closeMatter(db, { key, how: "resolved", note: "Проверено владельцем", writer: "server" }, input.actor, now);
    return {
      event: { id: event.id, state: event.state, acknowledgedAt: event.acknowledgedAt.toISOString() },
      matter: { key, transition: closed.transition },
    };
  });
}
