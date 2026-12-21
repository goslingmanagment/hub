import type { AgentCustomFindingsBody, CustomReviewVerdict } from "@agency_hub_core/contracts";
import {
  dismissReviewedCustomFinding, findCustomFinding, findCustomOrder, findCustomPageMessage, freshCustomDelivery,
  insertCustomFindingEvent, listCustomSaleFacts,
  type CustomPageMessageRow, type Database,
} from "@agency_hub_core/db";

type Input = AgentCustomFindingsBody["findings"][number];
const DAY = 86_400_000;

/** The message named by the reader, in the fan's own words. Never accept a model, broadcast or other buyer's line. */
export function fanWordsAt(message: CustomPageMessageRow | null, fanId: number | null, quote?: string) {
  if (!message?.at || !fanId || message.chatFanId !== fanId || message.sentByPage || message.role !== "fan" || !message.text?.trim()) return null;
  if (quote !== undefined && (!quote.trim() || !message.text.includes(quote))) return null;
  return message.at;
}

/** The archive lookup already excludes mass and deleted messages. Locked offers are not a handoff. */
function isAccessibleFile(sent: CustomPageMessageRow | null, fanId: number, since: Date): sent is CustomPageMessageRow & { at: Date } {
  return !!sent?.at && sent.sentByPage && sent.role === "model" && sent.chatFanId === fanId && sent.media > 0
    && sent.at >= since && (sent.priceMills === 0 || sent.bought);
}

/** Report exactly what the archive supports. A direct reply can even be a complaint about a wrong file. */
export function repliedToFile(input: {
  fanId: number; since: Date; sent: CustomPageMessageRow | null; reply: CustomPageMessageRow | null;
}) {
  const { sent, reply, since, fanId } = input;
  const at = fanWordsAt(reply, fanId);
  return isAccessibleFile(sent, fanId, since) && !!at && at >= sent.at && reply?.pageId === sent.pageId && reply.replyTo === sent.messageRef;
}

/** Advisory by default. Only an explicit, evidenced decision can close a new finding, never an order or payment. */
export async function reviewFinding(db: Database, input: Input, pageId: number, agentKeyId: number, now: Date) {
  const review = input.review!;
  return db.transaction(async (tx) => {
    const store = tx as unknown as Database;
    const row = await findCustomFinding(store, review.id, { lock: true });
    if (!row || row.pageId !== pageId || !row.fanId || row.fanRef !== input.fanRef || row.source !== input.source || row.ref !== input.ref
      || !["fan_chat", "sale", "shift_report"].includes(row.source)) return "not_found" as const;
    if (row.status !== "open" || row.revision !== review.revision || row.happenedAt.getTime() !== Date.parse(input.happenedAt)) return "unverified" as const;
    if (row.review) return "already" as const;
    const proof = input.proofRef ? await findCustomPageMessage(store, { pageIds: [pageId], messageRef: input.proofRef }) : null;
    const when = fanWordsAt(proof, row.fanId);
    const verdict: CustomReviewVerdict = review.verdict;
    if ((input.proofRef || (verdict !== "unclear" && verdict !== "delivery")) && (!when || when.getTime() < row.happenedAt.getTime() - 4 * DAY || when > now)) return "unverified" as const;
    const sent = review.deliveryRef ? await findCustomPageMessage(store, { pageIds: [pageId], messageRef: review.deliveryRef }) : null;
    if (verdict === "reply" && !repliedToFile({ since: row.happenedAt, fanId: row.fanId, sent, reply: proof })) return "unverified" as const;
    if (verdict === "delivery") {
      // The reader matches the brief to the caption or a later reaction. Keep the actual evidence for a human.
      if (!isAccessibleFile(sent, row.fanId, row.happenedAt) || sent.at > now || sent.pageId !== pageId) return "unverified" as const;
      if (proof && (!when || when < sent.at || proof.pageId !== pageId || proof.replyTo !== null)) return "unverified" as const;
      if (!proof && !sent.text?.trim()) return "unverified" as const;
    }
    const mayResolve = review.resolve === true && !row.manualOnly && !!when && when >= row.happenedAt;
    const payment = row.source !== "fan_chat";
    const transactionId = Number(row.ref);
    const sale = payment && (verdict === "waiting" || verdict === "lead" || mayResolve) && Number.isSafeInteger(transactionId)
      ? (await listCustomSaleFacts(store, { orderId: 0, transactionIds: [transactionId] })).get(transactionId) : null;
    const live = sale?.live && !sale.reversed && sale.heldBy === null && sale.fanId === row.fanId && sale.pageId === pageId
      && (sale.kind === "subscription" || sale.kind === "tip");
    if (verdict === "waiting" && (!live || !when || when < row.happenedAt)) return "unverified" as const;
    if (verdict === "order") {
      const order = review.code ? await findCustomOrder(store, Number(review.code.slice(2))) : null;
      if (!order || order.fanId !== row.fanId || order.pageId !== pageId || order.state === "cancelled"
        || (order.givenAt && order.givenAt < row.happenedAt)) return "unverified" as const;
    }
    // A report may call the included tier benefit a custom before the holder chooses it.
    // Never dismiss a tip as a negotiation, or let a matching order swallow a separate payment.
    if (verdict === "lead" && payment && !(row.source === "shift_report" && live && sale.kind === "subscription")) return "unverified" as const;
    let reason: Parameters<typeof dismissReviewedCustomFinding>[1]["reason"] | undefined;
    if (mayResolve && (!payment || live)) {
      if (verdict === "order" && !payment) reason = "duplicate";
      if (verdict === "lead") reason = payment ? "not_asked" : "not_agreed";
      if ((verdict === "delivery" || verdict === "reply") && sent && proof
        && await freshCustomDelivery(store, { sent, proof, since: row.happenedAt })) reason = "delivered";
    }
    const closed = reason && await dismissReviewedCustomFinding(store, { id: row.id, reason, agentKeyId, at: now });
    // Keep references only. The board reads the current text for assessments. People can reopen agent dismissals.
    await insertCustomFindingEvent(store, {
      findingId: row.id, door: "api", event: closed ? "custom_finding.dismissed" : "custom_finding.reviewed", agentKeyId, at: now,
      changes: { ...(closed && { reason }), verdict, revision: row.revision, proofId: proof?.archiveId, proofHash: proof?.textHash,
        deliveryId: sent?.archiveId, deliveryHash: sent?.textHash, code: review.code },
    });
    return closed ? "dismissed" as const : "reviewed" as const;
  });
}
