import type {
  KernelOperationResponse,
  PageConversationPreviewParams,
  PageConversationPreviewQuery,
  PageConversationPreviewResponse,
} from "@agency_hub_core/contracts";
import {
  PAGE_DM_MESSAGE_HISTORY_LIMIT,
  findFanChatOnPage,
  findPageSummaryByLabel,
  getPageConversationPreview,
  getPageDmSyncCoverage,
  readDmReaderStore,
  chatUnavailabilityCause,
  readChatPartnerPublicChecks,
  readOpenChatUnavailability,
  type Database,
  type ChatUnavailabilityCause,
  type ChatUnavailabilityEpisode,
  type PageConversationMessageProvenance,
  type PageConversationPreviewMessageRow,
} from "@agency_hub_core/db";
import { normalizeDmMessageText, platformHasLiveOverlay, type Platform } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { canAccessPage, type AuthPrincipal } from "./auth.ts";
import { requireTeamReader } from "./teams.ts";
import { ForbiddenError, NotFoundError } from "./errors.ts";
import { buildConversationHistorySyncUx } from "./sync-ux.ts";
import { getSyncStatusSnapshot, mapDomainBlockToSyncUx } from "./sync-status.ts";

function serializeTimestamp(value: Date | string | null | undefined) {
  if (!value) {
    return null;
  }

  return new Date(value).toISOString();
}

/** Additive provenance of a message (plan §7.11): only rows of a page that
 * reads the live overlay carry it, so the confirmed-only response is the
 * same, byte for byte, as before the overlay. */
function serializeProvenance(provenance: PageConversationMessageProvenance | undefined) {
  if (provenance === undefined) return {};
  return provenance.source === "live"
    ? { source: "live" as const, apiUnavailable: provenance.apiUnavailable }
    : { source: "rest" as const };
}

/** The chat's open unavailability episode and why, as far as Hub can tell. */
interface ChatAccessRead {
  episode: ChatUnavailabilityEpisode;
  cause: ChatUnavailabilityCause;
}

/** The chat's open unavailability episode (arena "vanished chat", plan §5):
 * additive, so a chat without one answers byte for byte as before. The cause
 * is the partner's session-less public check (plan §7, §8 (а)): found →
 * `probably_blocked`, not found → `probably_deleted`, none → `unchecked`; the
 * chatters' copy is keyed by it. */
function serializeChatAccess(access: ChatAccessRead | undefined) {
  if (access === undefined) return {};
  const { episode } = access;
  return {
    chatAccess: {
      state: episode.state,
      openedAt: episode.openedAt.toISOString(),
      establishedAt: serializeTimestamp(episode.establishedAt),
      lastRefusalAt: episode.lastRefusalAt.toISOString(),
      refusals: episode.refusals,
      ownerNote: episode.ownerNote,
      cause: access.cause,
    },
  };
}

/** The open episode of one chat of the page (one indexed read) and, when it
 * has one, its partner's public check. Only the Fansly engine writes
 * episodes: another platform's chat never has one. */
async function readChatAccessEpisode(
  app: AppContext,
  pageId: number,
  platformConversationId: string,
): Promise<ChatAccessRead | undefined> {
  const episodes = await readOpenChatUnavailability(app.db, { pageId, groupIds: [platformConversationId] });
  const episode = episodes.get(platformConversationId);
  if (episode === undefined) return undefined;
  const checks = await readChatPartnerPublicChecks(app.db, { threadIds: [episode.threadId] });
  return { episode, cause: chatUnavailabilityCause(checks.get(episode.threadId)) };
}

function serializePageMetric(value: number | null | undefined) {
  return {
    value: value ?? null,
    available: value !== null && value !== undefined,
  };
}

function serializePage(page: {
  id: number;
  label: string;
  platform: Platform;
  username: string | null;
  displayName: string | null;
  followerCount: number | null;
  subscriberCount: number | null;
  lastLightSyncAt: Date | null;
  lastFollowerSyncAt: Date | null;
  modelSlug: string;
  modelName: string;
}) {
  return {
    id: page.id,
    label: page.label,
    platform: page.platform,
    username: page.username,
    displayName: page.displayName,
    followerCount: serializePageMetric(page.followerCount),
    subscriberCount: serializePageMetric(page.subscriberCount),
    lastLightSyncAt: serializeTimestamp(page.lastLightSyncAt),
    lastFollowerSyncAt: serializeTimestamp(page.lastFollowerSyncAt),
    modelSlug: page.modelSlug,
    modelName: page.modelName,
  };
}

async function resolveConversationHistorySyncUx(app: AppContext, pageId: number) {
  const [freshness, snapshot] = await Promise.all([
    getPageDmSyncCoverage(app.db, pageId),
    getSyncStatusSnapshot(app, {
      pageIds: [pageId],
      // Preview UX consumes only the message domains; retain the shared
      // snapshot's global task context for queue siblings.
      monitorStreams: ["dm_conversations"],
    }),
  ]);
  const page = snapshot.pages[0];
  const conversationSyncUx = page ? mapDomainBlockToSyncUx(page.blocks.messages_live) : null;
  const messageSyncUx = page ? mapDomainBlockToSyncUx(page.blocks.messages_history) : null;

  return buildConversationHistorySyncUx({
    conversationSyncUx,
    messageSyncUx,
    pendingMessageBackfillCount: freshness.pendingMessageBackfillCount,
    previewReadyConversationCount: freshness.previewReadyConversationCount,
  });
}

async function resolveAccessiblePage(
  app: AppContext,
  principal: AuthPrincipal,
  pageLabel: string,
) {
  const page = await findPageSummaryByLabel(app.db, pageLabel);
  if (!page) {
    throw new NotFoundError(`Page "${pageLabel}" was not found`);
  }
  if (!canAccessPage(principal, page.id)) {
    throw new ForbiddenError();
  }

  return page;
}

/** The page's archive or message table, with the same live overlay on both reads. */
function readPreview(
  db: Database,
  page: { id: number; platform: Platform },
  platformConversationId: string,
  limit: number,
  store: Awaited<ReturnType<typeof readDmReaderStore>>,
) {
  return getPageConversationPreview(db, {
    platformAccountId: page.id,
    platformConversationId,
    limit: Math.min(limit, PAGE_DM_MESSAGE_HISTORY_LIMIT),
    liveOverlay: platformHasLiveOverlay(page.platform),
    store,
  });
}

export async function getPageConversationPreviewReport(
  app: AppContext,
  principal: AuthPrincipal,
  params: PageConversationPreviewParams,
  query: PageConversationPreviewQuery,
): Promise<PageConversationPreviewResponse> {
  // Any role of the team (the fans screens, products package M), on a page of their teams (fan-reads.ts).
  requireTeamReader(principal);
  const page = await resolveAccessiblePage(app, principal, params.pageLabel);
  const store = await readDmReaderStore(app.db, page.id);
  const [preview, messageSyncUx, chatAccess] = await Promise.all([
    readPreview(app.db, page, params.platformConversationId, query.limit, store),
    resolveConversationHistorySyncUx(app, page.id),
    readChatAccessEpisode(app, page.id, params.platformConversationId),
  ]);

  if (!preview) {
    throw new NotFoundError("Conversation preview was not found");
  }

  return {
    page: serializePage(page),
    fan: preview.fan
      ? {
        fanId: preview.fan.id,
        platform: page.platform,
        platformUserId: preview.fan.platformUserId,
        pageAlias: preview.fan.pageAlias,
        username: preview.fan.username,
        displayName: preview.fan.displayName,
      }
      : null,
    conversation: {
      platformConversationId: preview.conversation.platformConversationId,
      storedMessageCount: preview.conversation.storedMessageCount,
      messageCoverageStatus: preview.conversation.messageCoverageStatus,
      messageBackfillComplete: preview.conversation.messageBackfillComplete,
      messageSyncEligibility: preview.conversation.messageSyncEligibility,
      messageSyncExcludedReason: preview.conversation.messageSyncExcludedReason,
      lastMessageSyncAt: serializeTimestamp(preview.conversation.lastMessageSyncAt),
      unreadCount: preview.conversation.unreadCount,
      lastMessageAt: serializeTimestamp(preview.conversation.lastMessageAt),
      ...serializeChatAccess(chatAccess),
    },
    messageSyncUx,
    messages: preview.messages.map(previewMessage),
  };
}

function previewMessage(message: PageConversationPreviewMessageRow) {
  return {
    platformMessageId: message.platformMessageId,
    senderPlatformUserId: message.senderPlatformUserId,
    senderRole: message.senderRole,
    createdAt: message.createdAt.toISOString(),
    content: normalizeDmMessageText(message.content),
    totalTipAmountCents: message.totalTipAmountCents,
    ...serializeProvenance(message.provenance),
  };
}

/** Findings need the chat and its messages, without spending a round trip on the fan card
 * or computing page-wide sync progress. Use the same grants, ordering, store and live overlay. */
export async function getPageFanChatPreview(
  app: AppContext,
  principal: AuthPrincipal,
  params: { pageLabel: string; platformUserId: string },
  query: PageConversationPreviewQuery,
): Promise<KernelOperationResponse<"pageFanChatPreview">> {
  requireTeamReader(principal);
  const page = await resolveAccessiblePage(app, principal, params.pageLabel);
  // The chosen thread and its messages must name the same fan at the same instant, even
  // if another chat becomes the newest one, disappears or changes hands during the read.
  return app.db.transaction(async (tx) => {
    const chat = await findFanChatOnPage(tx, { pageId: page.id, platform: page.platform, platformUserId: params.platformUserId });
    if (!chat) throw new NotFoundError("Fan not found on page");
    if (chat.conversationRef === null) return { conversationRef: null, messages: [] };

    const preview = await readPreview(tx, page, chat.conversationRef, query.limit, await readDmReaderStore(tx, page.id));
    if (preview?.fan?.id !== chat.fanId) throw new NotFoundError("Conversation preview was not found");
    return { conversationRef: chat.conversationRef, messages: preview.messages.map(previewMessage) };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}
