import { createHash } from "node:crypto";

import {
  CLIENT_ACTIVITY_LOST_MINUTES, IN_CONVERSATION_MINUTES,
  type ClientFanQueueItem, type FanQueueCheck,
} from "@agency_hub_core/contracts";
import {
  contactRestriction, findFanQueuePerson, findLeasedFanQueueItem, getFanQueue, listOnlineCandidates,
  listRecentPageAuthors, pulseConversation, pulseTails, readDmLiveAhead,
  type Database, type FanQueueItemRow, type FanQueueRow, type OnlineCandidateRow,
} from "@agency_hub_core/db";

import type { HumanAuthPrincipal } from "./auth.ts";
import { inConversationOf } from "./client-in-conversation.ts";
import type { OthersTalking } from "./client-online-rules.ts";
import { ConflictError } from "./errors.ts";
import { fanQueueAllows, fanQueuePolicy, judgeFanQueueItem } from "./fan-queue-rules.ts";

export function mayWork(queue: FanQueueRow, userId: number) {
  return queue.people.length === 0 ? queue.distribution === "pool" : queue.people.includes(userId);
}

export async function othersTalking(db: Database, pageId: number, me: number, now: Date): Promise<Map<string, OthersTalking>> {
  const authors = await listRecentPageAuthors(db, { pageId, now, minutes: IN_CONVERSATION_MINUTES, lostMinutes: CLIENT_ACTIVITY_LOST_MINUTES });
  const others = new Map<string, OthersTalking>();
  for (const fan of inConversationOf(authors, me)) {
    const chatters = fan.chatters.filter((chatter) => !chatter.isMe);
    if (chatters.length > 0) others.set(fan.fanRef, { names: chatters.map((chatter) => chatter.name), lastSentAt: new Date(chatters[0]!.lastSentAt) });
  }
  return others;
}

export function judgeAssignment(queue: FanQueueRow, item: FanQueueItemRow, row: OnlineCandidateRow | undefined, now: Date, others: OthersTalking | null) {
  const { condition } = fanQueuePolicy(queue, item);
  // An incoming message may be precisely what the assignment was waiting for.
  // The other checks (a purchase, a teammate talking, etc.) still apply.
  const chatterDecides = queue.scenario.chatterDecides === true || condition === "on_return" || condition === "on_request";
  return judgeFanQueueItem(item, row, { now, others, platform: queue.platform, chatterDecides });
}

type Check = ClientFanQueueItem["check"];

/**
 * One version of what a person can act on. Renewal of the same lease and
 * passive presence do not change it. Reassignment (even to the same person),
 * a queue edit, a different chat, a changed message or a new boundary do.
 * Use the same socket/archive merge and redactions as the conversation reader.
 */
export async function assignmentChecks(
  db: Database, queue: FanQueueRow, items: readonly FanQueueItemRow[], byFan: Map<number, OnlineCandidateRow>, now: Date,
) {
  const { pageId, platform } = queue;
  const checks = new Map<number, Check>();
  if (items.length === 0) return checks;
  const chats = items.flatMap((item) => {
    const conversation = byFan.get(item.fanId)?.conversationRef;
    return conversation ? [{ member: item.fanId, conversation, ref: item.fanRef }] : [];
  });
  const live = platform === "fansly" ? await readDmLiveAhead(db, pageId, { conversations: chats.map((chat) => chat.conversation) }) : undefined;
  const read = { asOf: now, live };
  const tails = await pulseTails(db, pageId, platform, chats, read);
  for (const item of items) {
    const row = byFan.get(item.fanId);
    if (!row || row.fanRef !== item.fanRef) continue;
    const { condition, chatCounts } = fanQueuePolicy(queue, item);
    const boundary = await contactRestriction(db, pageId, item.fanId, now);
    const chat = chats.find((one) => one.member === item.fanId);
    const evidence: Check["evidence"] = [];
    if (chat && (condition === "on_return" || condition === "on_request")) {
      const { rows } = await pulseConversation(db, pageId, platform, chat, read, { showDeleted: false });
      for (const line of rows.reverse()) {
        // Tips, purchases, deleted or still hidden messages never unlock a task.
        if (line.kind !== "fan" || new Date(line.at) <= item.createdAt || (!line.text.trim() && (condition === "on_request" || !line.media))) continue;
        evidence.push({ ref: line.ref, at: new Date(line.at).toISOString(), text: line.text.slice(0, 1000) });
        if (condition === "on_return" || evidence.length === 12) break;
      }
    }
    const blockedBy = boundary === "initiative" && condition === "on_request" ? null : boundary;
    const version = createHash("sha256").update(JSON.stringify([
      queue.id, queue.revision, pageId, item.id, item.fanId, item.fanRef, item.assigneeUserId, item.leasedToUserId, item.leaseGeneration,
      item.text, item.why, item.notBefore, condition, chatCounts, boundary, evidence,
      row.conversationRef, row.anyFanMessageAt, row.answeredAt, row.personalAt, row.lastAttributionAt, row.lastTransactionAt,
      row.lastSentAttemptAt, row.mark, tails.find((tail) => tail.member === item.fanId)?.tail,
    ])).digest("hex");
    checks.set(item.id, {
      version, revision: queue.revision, condition, chatCounts, evidence,
      blockedBy: blockedBy ?? (condition === "blocked" ? "instruction" : condition && !evidence.length ? "waiting" : null),
    });
  }
  return checks;
}

export function staleAssignment(reason = "fan_queue_item_stale"): never {
  throw new ConflictError("Refresh the queue and check the conversation", { reason });
}

/**
 * Caller owns a transaction until the observation and the reservation commit.
 * Always lock the queue first, as close, take, move and draft changes do.
 */
export async function checkAssignment(
  tx: Database, principal: HumanAuthPrincipal, pageId: number, check: FanQueueCheck,
  options: { skip?: boolean; batch?: boolean; act?: string | undefined } = {},
) {
  const me = principal.user.id;
  const queue = await getFanQueue(tx, check.queueId, { forUpdate: true });
  if (!queue || queue.pageId !== pageId || !mayWork(queue, me) || queue.status !== "active") staleAssignment();
  const person = await findFanQueuePerson(tx, { username: principal.user.username, pageId });
  if (!person?.granted || person.userId !== me) staleAssignment();
  const item = await findLeasedFanQueueItem(tx, { itemId: check.itemId, pageId, userId: me });
  if (!item || item.queueId !== queue.id || (queue.distribution === "people" && item.assigneeUserId !== me)) {
    staleAssignment("fan_queue_item_not_leased");
  }
  const now = new Date();
  const [row] = await listOnlineCandidates(tx, { pageId, platform: queue.platform, now, minutes: 0, onlineRefs: [], limit: 1, fanIds: [item.fanId] });
  if (!row || row.fanRef !== item.fanRef) staleAssignment();
  const current = (await assignmentChecks(tx, queue, [item], new Map([[row.fanId, row]]), now)).get(item.id);
  if (!current || current.version !== check.version) staleAssignment();
  if (!options.skip) {
    const others = (await othersTalking(tx, pageId, me, now)).get(item.fanRef) ?? null;
    if (judgeAssignment(queue, item, row, now, others).kind !== "go") staleAssignment();
    if (options.batch && (queue.scenario.sendMode !== "batch" || queue.scenario.action !== "template" || options.act !== "template")) staleAssignment();
    if (!fanQueueAllows(current, check.evidence, options.batch === true)) staleAssignment("fan_queue_condition");
  }
  const at = new Date();
  if (!item.leaseUntil || item.leaseUntil <= at || (queue.endsAt && queue.endsAt <= at) || (item.notBefore && item.notBefore > at)) {
    staleAssignment();
  }
  return { item, queue, current, row, at };
}

/** A window asks explicitly. Holding an assignment never changes a regular chat's prompt. */
export async function assignmentHint(
  db: Database, principal: HumanAuthPrincipal, input: { pageId: number; fanRef: string; conversation: string; check: FanQueueCheck },
) {
  return db.transaction(async (transaction) => {
    const { item, queue, current, row } = await checkAssignment(transaction as unknown as Database, principal, input.pageId, input.check);
    if (item.fanRef !== input.fanRef || (row.conversationRef !== null && row.conversationRef !== input.conversation)) staleAssignment();
    return [
      "Respect these constraints even when rewriting. Do not invent a request or add a new link, offer or purchase suggestion.",
      queue.goal, queue.scenario.hint, item.why,
      current.condition === "on_return" ? "Only after the fan came back. A reply is not a request for a link." : null,
      current.condition === "on_request" ? "Answer only the specific request identified by the chatter." : null,
    ].filter((line) => typeof line === "string" && line.trim()).join("\n");
  });
}
