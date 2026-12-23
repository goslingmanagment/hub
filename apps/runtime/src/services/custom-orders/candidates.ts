import {
  CUSTOM_CANDIDATE_DAYS,
  CUSTOM_CANDIDATE_TIP_MIN_MILLS,
  parseCustomOrderCode,
  type AgentCustomCandidatesResponse,
} from "@agency_hub_core/contracts";
import {
  customReaderChat, customReaderHistory, findCustomOrder, findPageFanByInput, listBoardCustomFindings, listCustomCandidateTiers, listCustomCandidateTips, listPersonFans,
} from "@agency_hub_core/db";

import type { AppContext } from "../../bootstrap.ts";
import type { AgentCustomScope } from "./agent.ts";
import { customTierOverridesNow } from "./tier-overrides.ts";

/**
 * Заказ кастома, the reader's candidates (customs facts spec §8): Hub never guesses a custom from the stream of tips, it
 * names the sales worth reading the chat around — tips of $40 and more of the last two weeks that pay no order and have
 * no finding, and fans holding a tier that includes a custom whose current period's sale is no finding yet — of the
 * key's pages only. Read only; the reader posts a finding or leaves the sale. A tier bought is no custom asked for (the
 * owner, 2026-11-22): a holder's finding is the fan's chat when he asks.
 */

const DAY_MS = 86_400_000;
const LIMIT = 500;

export async function agentCustomCandidates(
  app: Pick<AppContext, "db" | "config">,
  scope: { pages: AgentCustomScope["pages"]; test: boolean; context?: string | undefined },
  now: Date = new Date(),
): Promise<AgentCustomCandidatesResponse> {
  const overrides = await customTierOverridesNow(app);
  const pageIds = scope.pages.map((page) => page.id);
  const [tips, tiers, rows] = await Promise.all([
    listCustomCandidateTips(app.db, { pageIds, since: new Date(now.getTime() - CUSTOM_CANDIDATE_DAYS * DAY_MS), minMills: CUSTOM_CANDIDATE_TIP_MIN_MILLS, limit: LIMIT }),
    listCustomCandidateTiers(app.db, { pageIds, overrides, now, limit: LIMIT }),
    listBoardCustomFindings(app.db, { pageIds, realm: scope.test ? "test" : "live", limit: LIMIT }),
  ]);
  const open = rows.filter((row) => row.fanId !== null && row.fanRef && row.revision
    && (row.source === "fan_chat" || row.source === "sale" || row.source === "shift_report"));
  // The key must name a candidate in this grant, an open finding or a granted order. No arbitrary chat lookup.
  if (scope.context) {
    const empty = { nextReview: null, tips: [], tiers: [], serverNow: now.toISOString(), context: null };
    const finding = open.find((row) => `finding:${row.id}` === scope.context);
    const candidate = tips.find((row) => `sale:${row.transactionId}` === scope.context)
      ?? tiers.find((row) => (row.transactionId ? `sale:${row.transactionId}` : `tier:${row.pageLabel}:${row.fan?.fanRef}:${row.tierRef}`) === scope.context);
    const orderId = parseCustomOrderCode(scope.context);
    const order = orderId ? await findCustomOrder(app.db, orderId) : null;
    const page = scope.pages.find((entry) => order ? entry.id === order.pageId : entry.pageLabel === (finding?.pageLabel ?? candidate?.pageLabel));
    if (order?.fanErasedAt) return empty;
    const fanRef = finding?.fanRef ?? candidate?.fan?.fanRef ?? order?.fanRef;
    if (!page || !fanRef) return empty;
    const fanId = finding?.fanId ?? order?.fanId ?? (await findPageFanByInput(app.db, {
      pageId: page.id, platform: page.platform, platformUserId: fanRef, username: null,
    }))?.fanId;
    if (!fanId) return empty;
    const anchor = finding?.happenedAt ?? candidate?.at ?? order?.createdAt ?? new Date(now.getTime() - 31 * DAY_MS);
    const related = open.filter((row) => row.pageId === page.id && row.fanId === fanId);
    const start = Math.min(anchor.getTime(), ...related.map((row) => row.happenedAt.getTime())) - 4 * DAY_MS;
    const from = new Date(Math.max(start, now.getTime() - 90 * DAY_MS));
    const fans = await listPersonFans(app.db, fanId);
    const [{ clipped, ...chat }, history] = await Promise.all([
      customReaderChat(app.db, { pageId: page.id, fanId, anchor, from, now,
        refs: related.filter((row) => row.source === "fan_chat").map((row) => row.ref) }),
      customReaderHistory(app.db, { pageIds: scope.pages.filter((p) => p.modelSlug === page.modelSlug).map((p) => p.id),
        fanIds: fans.map((fan) => fan.id), from, now }),
    ]);
    return { ...empty, context: {
      open: related.map((row) => ({
        id: row.id, source: row.source, ref: row.ref, happenedAt: row.happenedAt.toISOString(), quote: row.quote,
        revision: row.revision, reviewed: !!row.review,
      })),
      pageLabel: page.pageLabel, fanRef, from: from.toISOString(), ...chat, ...history,
      truncated: history.truncated || clipped || chat.messageCount > chat.chat.length || from.getTime() > start,
    } };
  }
  // Piggyback on an existing pass. Never send the backlog or wake the model for reviews.
  // Unseen sales go first. Rotate ties so a single incomplete chat cannot block the queue.
  const due = open.filter((row) => !row.manualOnly && !row.review && (!row.lastReviewedAt || now.getTime() - row.lastReviewedAt.getTime() >= 6 * 3_600_000));
  const paid = due.filter((row) => row.source !== "fan_chat");
  const backlog = paid.length ? paid : due;
  const fresh = backlog.filter((row) => !row.lastReviewedAt);
  const pool = fresh.length ? fresh : backlog;
  const next = pool.length ? pool[Math.floor(now.getTime() / 1_800_000) % pool.length] : null;
  return {
    nextReview: next ? `finding:${next.id}` : null,
    context: null,
    tips: tips.map((tip) => ({
      saleRef: String(tip.transactionId), pageLabel: tip.pageLabel, fan: tip.fan, grossMills: tip.grossMills, at: tip.at.toISOString(), note: tip.note,
    })),
    tiers: tiers.map((tier) => ({
      pageLabel: tier.pageLabel, fan: tier.fan, tierRef: tier.tierRef, tierName: tier.tierName, endsAt: tier.endsAt?.toISOString() ?? null,
      saleRef: tier.transactionId === null ? null : String(tier.transactionId), grossMills: tier.grossMills, at: tier.at?.toISOString() ?? null,
    })),
    serverNow: now.toISOString(),
  };
}
