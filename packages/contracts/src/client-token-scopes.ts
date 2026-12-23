import { routeSchemas, type RouteAuthPolicy } from "./routes.ts";
import type { KernelOperationKey } from "./sdk-runtime.ts";

/**
 * Narrow device-token profiles (chat-extension hub-pr-plan H-3, §4.10.4).
 *
 * A client may ask, at password sign-in, for a device token bound to a
 * profile. The token stores the profile's NAME (`device_tokens.client_profile`,
 * immutable), never a list of operations: a route the profile gains later
 * reaches tokens already issued, with no re-issue.
 *
 * The API server refuses every route outside `operations` with a reason-less
 * 403; routes that take no principal (`public`, `hmac`) are not subject to
 * it. The capture
 * lane accepts only `ingestKinds` from such a token, under the profile's own
 * producer.
 *
 * Never on a list: `/ofapi/*`, the event streams, the full persona texts and
 * their writes, the raw AI gateway, and any cookie-session route.
 *
 * The boundary is honest about what it is: it keeps a leaked or misbehaving
 * extension inside its own surface. The person behind it can still sign in
 * with the same password and take a full token.
 */
export const CLIENT_TOKEN_PROFILES = {
  "chat-extension": {
    operations: [
      "authRevokeCurrentDeviceToken",
      "me",
      "clientBootstrap",
      "aiPersonaCatalog",
      "aiFeatureStream",
      "aiRecapStatus",
      "pageConversationProfile",
      "pageFanProfile",
      "spenders",
      "spenderDetail",
      "spenderBatch",
      "pageSpenderAutoLists",
      "ingestObservations",
      "clientConversationRecaps",
      "clientConversationFeed",
      "clientFanProfileFromGeneration",
      // Every later client route joins here in its own PR.
      "clientAiUsageDaily",
      "clientSpenderStats",
      "clientSpenderAwaitingReply",
      // H-7b: the greeting lease and send custody. The manual resolve
      // (clientSendCustodyResolve) is a cookie-session route and never joins.
      "clientFanClaim",
      "clientFanClaimStatus",
      // H-7c: the "new subscribers" list.
      "clientAudienceNew",
      // send-attribution-v1: who sent each outgoing message (the person's own
      // sends from the page's composer, as the extension observed them).
      "clientSendAttributions",
      // message-authors-v1: who sent each outgoing message of a fan's chat, read back.
      "clientMessageAuthors",
      // deleted-messages-v1: the fan's deleted messages of a page, with their text.
      "clientDeletedMessages",
      // fansly-proxies-v1: the proxies of the caller's Fansly pages, with their logins.
      "clientFanslyProxies",
      // note-attribution-v1: who wrote each fan note (the extension's confirmed writes).
      "clientNoteAttributions",
      // note-attribution-read-v1: who created each note of a fan and who edited it last.
      "clientFanNoteAttributions",
      // Chat Memory: the extension's beat, for the actual shift.
      "clientActivity",
      // Chat Memory: who is talking to which fan of the page now.
      "clientInConversation",
      // Chat Memory week 2: the fan's card across pages and the «same person» decision.
      "clientFanCard",
      "clientFanLinkDecide",
      "clientFanFactChange",
      // Fan marks: «бомж» lists and FANSLY BLOCKLIST posts about the open Fansly fan.
      "clientFanMarks",
      // The mark on fans of a list the client made itself.
      "clientOtherPages",
      // Chat Memory week 3: the win-back list and the approach pick.
      "clientWinBack",
      "clientWinBackAttempt",
      // Chat Memory week 3: the shift handoff of a page.
      "clientHandoff",
      // «Онлайн»: the page's fans seen online, a tab's presence reports, the page's probe lent to one tab, the window's rows.
      "clientOnline",
      "clientOnlinePresence",
      "clientOnlineProbe",
      "clientOnlineAttempt",
      // fan-badges-v1: FBuddy's tier and Fansly's blue card of the fans a tab just read.
      "clientFanBadges",
      // Fan queues: the caller's queues, a portion, each fan's outcome, giving a portion back.
      "clientFanQueues",
      "clientFanQueueTake",
      "clientFanQueueItemDone",
      "clientFanQueueRelease",
      // «Рассылки» kept by Hub: the page's outreaches, one of them, its save, each fan's claimed send, the touches.
      "clientOutreaches",
      "clientOutreach",
      "clientOutreachSave",
      "clientOutreachSend",
      "clientOutreachTouches",
      // ai-limit-v1: the person's own daily AI limit and today's AI spend.
      "clientAiLimit",
      // Дела: how many matters wait for the person and the newest of them, no evidence (the badge of a later package).
      "clientMatters",
      // Отчёт смены (ecosystem package F): the person's shift and its draft, their words on a line, the comment,
      // «мимо площадки», «Сдать смену», and their shifts with the report's state — the extension's «Смена».
      "shiftReport",
      "shiftReportsList",
      "shiftReportClaimable",
      "shiftReportLineSet",
      "shiftReportReportSale",
      "shiftReportCommentSet",
      "shiftReportOffPlatformAdd",
      "shiftReportOffPlatformWithdraw",
      "shiftReportSubmit",
      // Заявки (ecosystem package G): the other side answers a claim on the extension's «Смена».
      "saleClaimAnswer",
      // The «Отчёт» board (package R): the board in the extension's frame runs every request through the background with
      // this token (chat-extension's allow-list follows R-protocol.md): the current shift, «Подтверждаю», «Исправить» and
      // its «Отмена», «Досдать», a question from the draft and its «Отменить», a card of Gengar, «Добавить» a «нет в Hub»;
      // and what the site's own list showed («нет в Hub»).
      "shiftReportCurrent",
      "shiftReportLive",
      "shiftReportConfirm",
      "shiftReportReopen",
      "shiftReportReopenCancel",
      "shiftReportResend",
      "shiftReportAsk",
      "shiftReportAskWithdraw",
      "shiftReportProposalAnswer",
      "shiftReportSightingAdd",
      "shiftReportPostCopied",
      // The sale game (PR-H2): a move of one's own share («Отдать…», «Поделить…», «Не моя», «В общак» on a counted
      // report), its «Отменить», and «Спор» on a sale; every path under /api/v1/shift-reports (no extension change).
      "shiftReportMove",
      "shiftReportMoveWithdraw",
      "shiftReportDispute",
      "shiftReportAppeal",
      "clientSaleSightings",
      // Workboard's screens in the extension's frame (products package R5; the frame host of package R): «Записать кастом»
      // (the customs record form) and «Спросить» (the question window) run their requests through the background with
      // this token, as the board does — the order recorded, the question asked (the page and the fan come from the fan
      // panel: the page list stays off); and the fan panel's «Отдан», the same step as the order's card on the board.
      // This token reads as a narrow session there: a chatter whatever the role (customViewerOf), never a decider.
      "customOrderCreate",
      "customOrderAct",
      "teamQuestionAsk",
      // The launcher's «Кастомы»: Workboard's customs facts screen in the same frame reads the board, its given and
      // closed, the findings, what changed by itself, and one order, and takes a narrow session's steps through
      // `customOrderAct` above (a chatter's: a payment, «отдан» and its undo, their own order's card). A finding's
      // resolution needs the password (`customFindingAct`, never here); the page list stays off.
      "customOrdersBoard",
      "customOrdersDone",
      "customFindingsList",
      "customOrderChanges",
      "customOrder",
      "customOrderTakers",

      // chatspace-tab-state-v1: the always-on ChatSpace tab's report (the server's own hub user).
      "clientChatspaceTabState",
      // onlyfans-feed-v1: what the page's ChatSpace already received, passed on
      // (messages, deletions, purchases, tips, fans, chats, the sales ledger).
      "clientOnlyfansFeed",
      // onlyfans-poll-v1: the page's light reads of ChatSpace lent to one tab.
      "clientOnlyfansPoll",
      // connectivity-reports-v1: the person's named report of an outage, and their ChatGoose Doctor ticket. Both take
      // this profile's token alone (services/client-connectivity.ts).
      "clientConnectivityReport",
      "clientConnectivityTicket",
      // R20 HF-4б: the voice notes of a Fansly page (the paid render of a
      // voice script, its status, its audio), behind the page's `voice` flag
      // (modules/voice).
      "voiceNoteCreate",
      "voiceNoteStatus",
      "voiceNoteAudio",
      // The page's voice-note limits and what is left of today's characters
      // (free, read-only), behind the same flag.
      "voiceNoteAllowance",
      // web-link-v1: a one-time link into the team's place. It opens a NARROW
      // web session (web-session-scopes.ts) that dies with this token: the
      // profile's boundary holds in the browser too.
      "authWebLink",
    ] as const satisfies readonly KernelOperationKey[],
    // `client_health` (H-11b) is never journaled: the capture lane folds it
    // into hourly rollups that hold no user.
    ingestKinds: ["ai_acceptance", "client_health"] as const,
  },
} as const;

export type ClientTokenProfile = keyof typeof CLIENT_TOKEN_PROFILES;

/** The profile names, as the sign-in body and the database CHECK spell them. */
export const CLIENT_TOKEN_PROFILE_NAMES = Object.keys(CLIENT_TOKEN_PROFILES) as readonly ClientTokenProfile[];

export function isClientTokenProfile(value: unknown): value is ClientTokenProfile {
  return typeof value === "string" && Object.hasOwn(CLIENT_TOKEN_PROFILES, value);
}

/** Route kinds that take no principal (sign-in, webhooks): a narrow token's
 *  list does not apply to them. */
const UNGUARDED_ROUTE_KINDS: ReadonlySet<RouteAuthPolicy["kind"]> = new Set(["public", "hmac"]);

/** Whether a narrow token's list is checked on a route of this kind. */
export function clientTokenAllowlistApplies(auth: Pick<RouteAuthPolicy, "kind">): boolean {
  return !UNGUARDED_ROUTE_KINDS.has(auth.kind);
}

/** Whether a token of this profile may call the route with this key. */
export function clientTokenProfileAllows(profile: ClientTokenProfile, operationKey: string): boolean {
  return (CLIENT_TOKEN_PROFILES[profile].operations as readonly string[]).includes(operationKey);
}

/**
 * The operations a client SDK calls that a token of this profile is refused:
 * empty when each is on the profile's list or takes no principal (the
 * password sign-in, health). A key no route has counts as refused. For the
 * frozen-SDK registry (hub-pr-plan H-1a, critic 2): a chat-extension SDK row
 * must call nothing its narrow token cannot reach, or the gap shows up only in
 * prod.
 */
export function operationsOutsideClientTokenProfile(
  profile: ClientTokenProfile,
  operations: readonly string[],
): string[] {
  const schemas = routeSchemas as unknown as Record<string, { auth?: RouteAuthPolicy } | undefined>;
  return operations.filter((key) => {
    const auth = schemas[key]?.auth;
    return (auth === undefined || clientTokenAllowlistApplies(auth)) && !clientTokenProfileAllows(profile, key);
  });
}
