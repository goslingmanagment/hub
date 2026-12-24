import { CUSTOMS_ROUTINES, customOrderCode, customReviewVerdict, type CustomOrderFacts, type CustomOrderMessage } from "@agency_hub_core/contracts";
import {
  listCustomDeliverySuggestionsOf, listCustomModelPageIdsOf, listCustomOrderActorNames, listCustomOrderMessagesOf, listCustomOrderPaymentsOf,
  listCustomPaymentCandidatesOf, listObjectEventsOf, listPersonFanIdsOf, listRoutineSuccesses, listUsersWithPersonRight,
  type CustomDeliverySuggestion, type CustomFindingRow, type CustomOrderMessageRow, type CustomOrderRow, type CustomOrderSaleRow,
  type CustomOrderSelfChangeRow, type Database, type TeamFacts,
} from "@agency_hub_core/db";
import type { WbCustomBoardDoc, WbCustomDetailDoc, WbCustomDoc, WbCustomOrder, WbCustomPayment, WbFindingDoc } from "@agency_hub_core/shared";

import { personOfLogin } from "../team-rules.ts";
import { customMoveOf, customStepLeader, type CustomLeader } from "./leaders.ts";
import { cardOf, customOrderFactsOf, issueOf, paidWordOf, renderCardText, whatOf } from "./rules.ts";

/**
 * What an order and a custom with no order say of themselves, whoever asks and whenever: the documents of Workboard's rows
 * (workboard/kinds/custom.ts, customDetail.ts, finding.ts), and what the board's own reads are made of. Reads through the
 * database it is given and nothing else.
 */

// ── Who leads ───────────────────────────────────────────────────────────────

/** The one rule's inputs (leaders.ts): the team facts, and the person right's holder for an order of no known page. */
export interface CustomLeaderContext {
  facts: TeamFacts;
  fallback: CustomLeader | null;
}

export const customLeads = (db: Database): Promise<Array<{ userId: number; username: string; displayName: string }>> =>
  listUsersWithPersonRight(db, "customs_lead");

export async function leaderContextOf(db: Database, team: Promise<TeamFacts>): Promise<CustomLeaderContext> {
  const [facts, leads] = await Promise.all([team, customLeads(db)]);
  const first = leads[0];
  const personId = first === undefined ? null : personOfLogin(facts, first.userId);
  const name = personId === null ? first?.displayName ?? "" : facts.people.find((person) => person.personId === personId)?.name ?? first?.displayName ?? "";
  return { facts, fallback: first === undefined ? null : { kind: "person", personId, userId: first.userId, name } };
}

/** «У кого сейчас» of an order. */
export function leaderWire(context: CustomLeaderContext | null, row: CustomOrderRow): WbCustomOrder["leader"] {
  if (context === null) return null;
  const step = customStepLeader(context.facts, row, context.fallback);
  if (step === null) return null;
  return { name: step.leader.kind === "owner" ? null : step.leader.name || null, phase: step.phase, product: step.product };
}

/** Who is on shift now, by page label (`listOnShiftUsersByPage`, the newest shift first): who else may give a shot order. */
export type CustomOnShift = ReadonlyMap<string, readonly number[]>;

/** Whose move (`customMoveOf`, the one rule); null — nobody's, or the rule's inputs are not at hand. */
function moveWire(context: CustomLeaderContext | null, row: CustomOrderRow, facts: CustomOrderFacts, onShift: CustomOnShift): WbCustomOrder["move"] {
  if (context === null) return null;
  const onPage = row.pageLabel === null ? [] : onShift.get(row.pageLabel) ?? [];
  const move = customMoveOf(context.facts, row, { paid: facts.paid.value, given: facts.given.value }, onPage, context.fallback);
  if (move === null) return null;
  const { who, what } = move;
  const give = {
    giver: move.giver ?? null,
    onShift: move.onShift === undefined ? null : { userId: move.onShift.userId, name: move.onShift.name || null },
  };
  switch (who.kind) {
    case "owner": return { who: null, whoKind: "owner", userId: null, what, ...give };
    case "person": return { who: who.name || null, whoKind: "person", userId: who.userId, what, ...give };
    case "model": return { who: row.modelName, whoKind: "model", userId: null, what, ...give };
    case "fan": return { who: row.fanUsername ?? row.fanDisplayName ?? row.buyer, whoKind: "fan", userId: null, what, ...give };
  }
}

// ── An order ────────────────────────────────────────────────────────────────

/** The four facts of a row (`customOrderFactsOf`). */
export function factsOfRow(row: CustomOrderRow): CustomOrderFacts {
  return customOrderFactsOf({
    state: row.state, priceMills: row.priceMills, payments: row.payments, paidGrossMills: row.paidGrossMills,
    paymentReversed: row.paymentReversed, paidWord: paidWordOf(row.paidWord), sentAt: row.sentAt,
  });
}

export function orderDocOf(row: CustomOrderRow, leaders: CustomLeaderContext | null, onShift: CustomOnShift): WbCustomOrder {
  const facts = factsOfRow(row);
  return {
    pageLabel: row.pageLabel,
    platform: row.platform,
    model: row.modelName,
    modelSlug: row.modelSlug,
    fan: row.fanId === null || row.fanRef === null || row.platform === null
      ? null
      : { platform: row.platform, fanRef: row.fanRef, username: row.fanUsername, displayName: row.fanDisplayName },
    buyer: row.fanId === null ? row.buyer : null,
    fanErased: row.fanErasedAt !== null,
    what: whatOf(cardOf(row.card)),
    deadlineOn: row.deadlineOn,
    deadlineDefault: row.deadlineDefault,
    state: row.state,
    leader: leaderWire(leaders, row),
    stateAt: row.stateAt.toISOString(),
    stateNote: row.stateNote,
    stateRef: row.stateRef,
    paidGrossMills: row.paidGrossMills,
    paidNetMills: row.paidNetMills,
    payments: row.payments,
    firstPaidAt: row.firstPaidAt?.toISOString() ?? null,
    givenAt: row.givenAt?.toISOString() ?? null,
    givenMessageRef: row.givenMessageRef,
    givenBy: row.givenBy,
    acceptedBy: row.acceptedBy,
    acceptedByUserId: row.acceptedByUserId,
    acceptedByName: row.acceptedByName,
    telegramRefs: row.telegramRefs,
    contentopsRef: row.contentopsRef,
    origin: row.origin,
    facts,
    priceMills: row.priceMills,
    paidWord: paidWordOf(row.paidWord),
    holdReason: row.holdReason,
    issue: issueOf(row.issue),
    fanAskedAt: row.fanAskedAt?.toISOString() ?? null,
    sentAt: row.sentAt?.toISOString() ?? null,
    move: moveWire(leaders, row, facts, onShift),
    partsDone: row.partsDone,
    openRevisions: row.openRevisions,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** The order's fan as the board names him, or the card's buyer; null — not known, or erased. */
export function fanNameOf(row: CustomOrderRow): string | null {
  if (row.fanErasedAt !== null) return null;
  return row.fanDisplayName ?? row.fanUsername ?? row.buyer;
}

/** The order on the board's lists, with the steps taken on it by themselves lately. */
export function customDocOf(row: CustomOrderRow, leaders: CustomLeaderContext, onShift: CustomOnShift, steps: readonly CustomOrderSelfChangeRow[]): WbCustomDoc {
  return {
    ...orderDocOf(row, leaders, onShift),
    volume: cardOf(row.card).duration ?? null,
    fanName: fanNameOf(row),
    changes: steps.map(({ id, at, event, door, actorAgentKeyId, changes, applied }) => (
      { id, at: at.toISOString(), event, door, agentKeyId: actorAgentKeyId, changes, applied })),
  };
}

// ── The board ───────────────────────────────────────────────────────────────

/** The last good pass of the customs' reader and of the nightly reconciliation; null — never. */
export async function customsPassedOf(db: Database): Promise<Pick<WbCustomBoardDoc, "readerAt" | "nightlyAt">> {
  const passed = await listRoutineSuccesses(db, [CUSTOMS_ROUTINES.reader.key, CUSTOMS_ROUTINES.nightly.key]);
  const at = (key: string) => passed.get(key)?.toISOString() ?? null;
  return { readerAt: at(CUSTOMS_ROUTINES.reader.key), nightlyAt: at(CUSTOMS_ROUTINES.nightly.key) };
}

// ── Everything of an order ──────────────────────────────────────────────────

/** How long a sale is offered as a payment, and how many. */
export const CUSTOM_PAYMENT_DAYS = 30;
/** The kinds of sale that can pay a custom: what an agent may name, and what it is offered. */
export const CUSTOM_PAYING_KINDS = ["tip", "subscription", "message_purchase"] as const;
const SUGGESTIONS = 10;
const HISTORY = 300;
/** The states a delivery is looked for in. */
const IN_WORK: ReadonlySet<CustomOrderRow["state"]> = new Set(["recorded", "paid", "checked", "at_model", "partly", "shot", "revision"]);

export function messageWire(message: CustomOrderMessageRow): CustomOrderMessage {
  return {
    telegramRef: message.telegramRef,
    eventRef: message.eventRef,
    ordinal: message.ordinal,
    kind: message.kind,
    part: message.part,
    complete: message.complete,
    at: message.postedAt?.toISOString() ?? null,
    author: message.author,
    excerpt: message.excerpt,
    doneAt: message.doneAt?.toISOString() ?? null,
    retractedAt: message.retractedAt?.toISOString() ?? null,
  };
}

export const paymentWire = (sale: CustomOrderSaleRow): WbCustomPayment => ({
  transactionRef: String(sale.transactionId),
  kind: sale.kind,
  grossMills: sale.grossMills,
  netMills: sale.netMills,
  at: sale.at.toISOString(),
  note: sale.note,
});

export function cardTextOf(row: CustomOrderRow): string {
  return renderCardText({
    id: row.id,
    card: cardOf(row.card),
    deadlineOn: row.deadlineOn,
    createdAt: row.createdAt,
    buyer: row.buyer,
    fan: row.fanId === null || row.fanRef === null || row.platform === null ? null : { platform: row.platform, fanRef: row.fanRef, username: row.fanUsername },
  });
}

/**
 * The board's «Это оплата?»: the fan's sales (any account of the person) that can pay a custom, on every page of the
 * order's model — as an agent is offered them (`unlinkedSalesOf`) — no order took.
 */
export async function paymentsOffered(
  db: Database, orders: readonly Pick<CustomOrderRow, "id" | "pageId" | "fanId">[], now: Date, limit: number,
): Promise<Map<number, CustomOrderSaleRow[]>> {
  const known = orders.flatMap(({ id, pageId, fanId }) => (pageId === null || fanId === null ? [] : [{ id, pageId, fanId }]));
  const [pages, fans] = await Promise.all([
    listCustomModelPageIdsOf(db, [...new Set(known.map((order) => order.pageId))]), listPersonFanIdsOf(db, [...new Set(known.map((order) => order.fanId))]),
  ]);
  return listCustomPaymentCandidatesOf(db, {
    orders: known.map((order) => ({ orderId: order.id, pageIds: pages.get(order.pageId) ?? [order.pageId], fanIds: fans.get(order.fanId) ?? [order.fanId] })),
    kinds: CUSTOM_PAYING_KINDS, now, days: CUSTOM_PAYMENT_DAYS, limit,
  });
}

/** «Отдали: это он?»: media the page sent in the fan's chat since the payment, or since the record. */
export const deliveriesOffered = (
  db: Database, orders: readonly Pick<CustomOrderRow, "id" | "pageId" | "conversationRef" | "firstPaidAt" | "createdAt">[], limit: number,
): Promise<Map<number, CustomDeliverySuggestion[]>> => listCustomDeliverySuggestionsOf(db, orders.flatMap((order) => (order.pageId === null || order.conversationRef === null ? []
  : [{ orderId: order.id, pageId: order.pageId, conversationRef: order.conversationRef, since: order.firstPaidAt ?? order.createdAt }])), limit);

/** What the orders' own pages show besides their lines on the board. As many queries for one order as for forty. */
export async function orderDetailsOf(db: Database, orders: readonly CustomOrderRow[], now: Date): Promise<Map<number, WbCustomDetailDoc>> {
  const ids = orders.map((order) => order.id);
  const [messages, payments, sales, deliveries, events] = await Promise.all([
    listCustomOrderMessagesOf(db, ids),
    listCustomOrderPaymentsOf(db, ids),
    paymentsOffered(db, orders.filter((order) => order.state !== "cancelled"), now, SUGGESTIONS),
    deliveriesOffered(db, orders.filter((order) => IN_WORK.has(order.state)), SUGGESTIONS),
    listObjectEventsOf(db, { objectType: "custom_order", objectIds: ids.map(String), limit: HISTORY }),
  ]);
  const people = [...new Set(events.flatMap((event) => [event.actorUserId, event.onBehalfOfUserId]))].filter((id) => id !== null);
  const names = (await listCustomOrderActorNames(db, { userIds: people, agentKeyIds: [] })).users;
  const history = new Map<string, WbCustomDetailDoc["history"]>();
  for (const event of events) {
    history.set(event.objectId, [...history.get(event.objectId) ?? [], {
      id: event.id,
      at: event.createdAt.toISOString(),
      event: event.event,
      actor: event.actorUserId === null ? null : names.get(event.actorUserId) ?? null,
      agentKeyId: event.actorUserId === null ? event.actorAgentKeyId : null,
      onBehalfOf: event.onBehalfOfUserId === null ? null : names.get(event.onBehalfOfUserId) ?? null,
      door: event.door,
      changes: event.changes,
    }]);
  }
  return new Map(orders.map((order) => [order.id, {
    card: cardOf(order.card),
    cardText: cardTextOf(order),
    sourceText: order.sourceText,
    conversationRef: order.conversationRef,
    messages: (messages.get(order.id) ?? []).map(messageWire),
    payments: (payments.get(order.id) ?? []).map(paymentWire),
    paymentSuggestions: (sales.get(order.id) ?? []).map(paymentWire),
    deliverySuggestions: (deliveries.get(order.id) ?? []).map((message) => ({
      messageRef: message.messageRef, at: message.at.toISOString(), mediaCount: message.mediaCount, priceMills: message.priceMills,
    })),
    history: history.get(String(order.id)) ?? [],
  }]));
}

// ── A custom with no order ──────────────────────────────────────────────────

export function findingDocOf(row: CustomFindingRow): WbFindingDoc {
  const verdict = customReviewVerdict.safeParse(row.review?.verdict);
  return {
    ...(row.review && verdict.success ? { review: {
      verdict: verdict.data, at: row.review.at.toISOString(), proofAt: row.review.proofAt?.toISOString() ?? null,
      proof: row.review.proof, code: row.review.code,
      ...(row.review.file && { file: { at: row.review.file.at.toISOString(), caption: row.review.file.caption } }),
    } } : {}),
    source: row.source,
    ref: row.ref,
    pageLabel: row.pageLabel,
    fan: row.fanRef === null || row.platform === null
      ? null
      : { platform: row.platform, fanRef: row.fanRef, username: row.fanUsername, displayName: row.fanDisplayName },
    amountMills: row.amountMills,
    quote: row.quote,
    happenedAt: row.happenedAt.toISOString(),
    status: row.status,
    orderCode: row.orderId === null ? null : customOrderCode(row.orderId),
    dismissReason: row.dismissReason,
    resolvedAt: row.resolvedAt?.toISOString() ?? null,
    resolvedByKeyId: row.resolvedByAgentKeyId,
    createdAt: row.createdAt.toISOString(),
  };
}
