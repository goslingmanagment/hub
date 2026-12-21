import { errorResponseSchema } from "./primitives.ts";
import {
  agentPostCommandResponseSchema,
  agentPostDeleteBodySchema,
  agentPostParamsSchema,
  agentPublicationChangesQuerySchema,
  agentPublicationChangesResponseSchema,
  agentPublicationCreateBodySchema,
  agentPublicationListQuerySchema,
  agentPublicationMediaQuerySchema,
  agentPublicationMediaResponseSchema,
  agentPublicationStatusesQuerySchema,
  agentPublicationStatusesResponseSchema,
  agentPublicationTargetsResponseSchema,
  agentVaultAlbumQuoteBodySchema,
  agentVaultAlbumQuoteResponseSchema,
  agentVaultAlbumDeleteBodySchema,
  agentVaultAlbumDeleteResponseSchema,
  agentVaultAlbumRemoveBodySchema,
  agentVaultAlbumRemoveResponseSchema,
  agentVaultAlbumRenameBodySchema,
  agentVaultAlbumRenameParamsSchema,
  agentVaultAlbumRenameResponseSchema,
  publicationApproveBodySchema,
  publicationApproveResponseSchema,
  publicationCreateBodySchema,
  publicationDetailSchema,
  publicationIdParamsSchema,
  publicationListQuerySchema,
  publicationListResponseSchema,
  publicationPageParamsSchema,
  publicationResolveBodySchema,
  publicationResolveResponseSchema,
  publicationSchema,
  publicationSettingsListResponseSchema,
  publicationSettingsSchema,
  publicationSettingsUpdateBodySchema,
  publicationUpdateBodySchema,
  publicationQueueListResponseSchema,
  publicationQueueRefreshBodySchema,
  publicationQueueRefreshResponseSchema,
  publicationQueueSnapshotSchema,
  publicationWithdrawPageBodySchema,
  publicationWithdrawResponseSchema,
} from "./publications.ts";

// Publications (docs/plans/2026-10-23-wall-posts, spec §9). The owner's routes
// draft, approve, cancel, answer "unknown" and set the pages' publishing; an
// agent key with write:publication_drafts drafts on its own pages, reads
// their statuses and picks files from the page's media; one with
// approve:publications also approves them, on the owner's word in the chat
// (owner 2026-10-27). An agent cancels what its key drafted while Hub has not
// handed it to the platform (owner 2026-10-29); one with withdraw:publications
// takes any Hub post of its pages off the platform's schedule, as the owner's
// «Снять» does, and reads the page's schedule (owner 2026-11-11). Only the
// withdrawal talks to a platform, through the owner's own services. By the
// platform's post id (owner 2026-11-11) a key takes any post of its pages off
// the schedule, one placed by hand too, and with delete:posts deletes a
// published one — the owner's «да» for that post is the agent's to hold.

const owner = { kind: "owner-session" } as const;
const ownerErrors = {
  400: errorResponseSchema, 401: errorResponseSchema, 403: errorResponseSchema, 404: errorResponseSchema,
  // publication_version_conflict | publication_not_editable | publication_not_unknown
  409: errorResponseSchema,
} as const;
const agentErrors = { ...ownerErrors, 429: errorResponseSchema, 503: errorResponseSchema } as const;
// publication_handed_to_platform: Hub has sent it to the platform; a cancel no longer applies, a withdrawal does.

export const publicationRouteSchemas = {
  adminPublicationList: {
    auth: owner, tags: ["admin"],
    summary: "Publications of every page (or one) by publish time, with their draft-check findings",
    querystring: publicationListQuerySchema,
    response: { 200: publicationListResponseSchema, ...ownerErrors },
  },
  adminPublicationCreate: {
    auth: owner, tags: ["admin"],
    summary: "Draft a publication as the owner; it is checked at once and approved separately",
    body: publicationCreateBodySchema,
    response: { 200: publicationSchema, ...ownerErrors },
  },
  adminPublicationGet: {
    auth: owner, tags: ["admin"],
    summary: "One publication with its findings re-checked, its status journal and its approval",
    params: publicationIdParamsSchema,
    response: { 200: publicationDetailSchema, ...ownerErrors },
  },
  adminPublicationUpdate: {
    auth: owner, tags: ["admin"],
    summary: "Edit a draft or an approved publication (compare-and-set on version); an approved one returns to draft",
    params: publicationIdParamsSchema,
    body: publicationUpdateBodySchema,
    response: { 200: publicationSchema, ...ownerErrors },
  },
  adminPublicationApprove: {
    auth: owner, tags: ["admin"],
    summary: "Approve one or many drafts in order; each is checked again and refused on a blocking finding",
    body: publicationApproveBodySchema,
    response: { 200: publicationApproveResponseSchema, ...ownerErrors },
  },
  adminPublicationCancel: {
    auth: owner, tags: ["admin"],
    summary: "Cancel a draft or an approved publication before Hub sends it",
    params: publicationIdParamsSchema,
    response: { 200: publicationSchema, ...ownerErrors },
  },
  adminPublicationResolve: {
    auth: owner, tags: ["admin"],
    summary: "Answer an unknown outcome: it went out (the platform post), or it did not (a linked new draft)",
    params: publicationIdParamsSchema,
    body: publicationResolveBodySchema,
    response: { 200: publicationResolveResponseSchema, ...ownerErrors },
  },
  adminPublicationWithdraw: {
    auth: owner, tags: ["admin"],
    summary: "Withdraw a Hub post from OnlyFans' schedule: 15 minutes or more before its time, after a fresh complete"
      + " read shows it there; sent once, its own outcome. Works while publishing is off, not while the page is stopped",
    params: publicationIdParamsSchema,
    response: { 200: publicationWithdrawResponseSchema, ...ownerErrors },
  },
  adminPublicationDeletePost: {
    auth: owner, tags: ["admin"],
    summary: "Delete a published Fansly post Hub made from the Fansly wall: one request through the page's browser,"
      + " sent once; a fresh read by its id after it settles «withdrawn», a lost answer «unknown». Works while publishing"
      + " is off, not while the page is stopped",
    params: publicationIdParamsSchema,
    response: { 200: publicationWithdrawResponseSchema, ...ownerErrors },
  },
  adminPublicationWithdrawPage: {
    auth: owner, tags: ["admin"],
    summary: "Withdraw every post Hub put in the page's OnlyFans schedule, one command per post, each its own outcome",
    body: publicationWithdrawPageBodySchema,
    response: { 200: publicationWithdrawResponseSchema, ...ownerErrors },
  },
  adminPublicationReplace: {
    auth: owner, tags: ["admin"],
    summary: "Draft a replacement of a withdrawn publication (only after a confirmed withdrawal); it is approved again",
    params: publicationIdParamsSchema,
    response: { 200: publicationSchema, ...ownerErrors },
  },
  adminPublicationQueueList: {
    auth: owner, tags: ["admin"],
    summary: "The latest read of every OnlyFans page's schedule: Hub's posts in it, the ones put there by hand, and"
      + " whether the read was complete and fresh",
    response: { 200: publicationQueueListResponseSchema, ...ownerErrors },
  },
  adminPublicationQueueRefresh: {
    auth: owner, tags: ["admin"],
    summary: "Read the page's OnlyFans schedule again within a minute (spends OnlyFansAPI credits)",
    body: publicationQueueRefreshBodySchema,
    response: { 200: publicationQueueRefreshResponseSchema, ...ownerErrors },
  },
  adminPublicationSettingsList: {
    auth: owner, tags: ["admin"],
    summary: "The global switch and every page's publishing settings (off by default)",
    response: { 200: publicationSettingsListResponseSchema, ...ownerErrors },
  },
  adminPublicationSettingsUpdate: {
    auth: owner, tags: ["admin"],
    summary: "Set one page's publishing: on/off, paid price range (mills), repeat threshold, daily limit",
    params: publicationPageParamsSchema,
    body: publicationSettingsUpdateBodySchema,
    response: { 200: publicationSettingsSchema, ...ownerErrors },
  },
  agentPublicationCreate: {
    auth: { kind: "agentKey", scope: "page" }, tags: ["agent"],
    summary: "Draft a publication on a granted page (needs write:publication_drafts). A person approves it,"
      + " or this key when it has approve:publications. Replayable by idempotencyKey",
    params: publicationPageParamsSchema,
    body: agentPublicationCreateBodySchema,
    response: { 200: publicationSchema, ...agentErrors },
  },
  agentPublicationList: {
    auth: { kind: "agentKey", scope: "page" }, tags: ["agent"],
    summary: "The page's publications and their statuses and findings (needs write:publication_drafts)",
    params: publicationPageParamsSchema,
    querystring: agentPublicationListQuerySchema,
    response: { 200: publicationListResponseSchema, ...agentErrors },
  },
  agentPublicationMedia: {
    auth: { kind: "agentKey", scope: "page" }, tags: ["agent"],
    summary: "The page's media a draft can use, newest first: when each file last went out on the page and the"
      + " live publication that uses it (needs write:publication_drafts). Keyset-paginated by cursor",
    params: publicationPageParamsSchema,
    querystring: agentPublicationMediaQuerySchema,
    response: { 200: agentPublicationMediaResponseSchema, ...agentErrors },
  },
  agentPublicationChanges: {
    auth: { kind: "agentKey" }, tags: ["agent"],
    summary: "This key's own publications on its pages changed since a time, oldest change first: status, its"
      + " reason, the platform's post or album, times (needs write:publication_drafts). Keyset-paginated by cursor",
    querystring: agentPublicationChangesQuerySchema,
    response: { 200: agentPublicationChangesResponseSchema, ...agentErrors },
  },
  agentPublicationCancel: {
    auth: { kind: "agentKey" }, tags: ["agent"],
    summary: "Cancel a publication this key drafted while Hub has not handed it to the platform: a draft or an"
      + " approved one (needs write:publication_drafts). Later it is 409 publication_handed_to_platform: a key"
      + " with withdraw:publications takes it off the schedule (agentPublicationWithdraw). A cancelled one answers"
      + " as it is",
    params: publicationIdParamsSchema,
    response: { 200: publicationSchema, ...agentErrors },
  },
  agentPublicationWithdraw: {
    // An id path, so no declarative page scope: the service checks the grant.
    auth: { kind: "agentKey" }, tags: ["agent"],
    summary: "Take a Hub post of a granted page off the platform's schedule (needs withdraw:publications), any Hub"
      + " post there, whoever drafted it: the owner's own withdrawal, with the same refusals (only a scheduled post,"
      + " 15 minutes or more before its time, the page not stopped, one cancel per post). Fansly answers accepted"
      + " and the result comes as the publication's status; OnlyFans answers its outcome",
    params: publicationIdParamsSchema,
    response: { 200: publicationWithdrawResponseSchema, ...agentErrors },
  },
  agentPostWithdraw: {
    auth: { kind: "agentKey", scope: "page" }, tags: ["agent"],
    summary: "Take a post of a granted page off the platform's schedule by the platform's post id — one put there"
      + " by hand too (needs withdraw:publications). Only a post Hub's own read of the page's schedule, an hour old"
      + " at most, shows waiting, 15 minutes or more before its time, the page not stopped. A Hub post goes through"
      + " its publication's withdrawal. One command per post: a repeat answers its state and sends nothing. Never a"
      + " deletion",
    params: agentPostParamsSchema,
    response: { 200: agentPostCommandResponseSchema, ...agentErrors },
  },
  agentPostDelete: {
    auth: { kind: "agentKey", scope: "page" }, tags: ["agent"],
    summary: "Delete a published post of a granted page by the platform's post id (needs delete:posts; only on the"
      + " owner's «да» for that post). Only a post Hub has among the page's own posts, not in its schedule. A daily"
      + " ceiling per key; the reason goes to the owner's audit. One command per post: a repeat answers its state"
      + " and sends nothing; an unknown outcome is never sent again",
    params: agentPostParamsSchema,
    body: agentPostDeleteBodySchema,
    response: { 200: agentPostCommandResponseSchema, ...agentErrors },
  },
  agentPublicationQueue: {
    auth: { kind: "agentKey", scope: "page" }, tags: ["agent"],
    summary: "The latest read of the page's own schedule on the platform: Hub's posts in it, the ones put there by"
      + " hand, when it was read and whether it was complete and fresh (needs write:publication_drafts or"
      + " withdraw:publications)",
    params: publicationPageParamsSchema,
    response: { 200: publicationQueueSnapshotSchema, ...agentErrors },
  },
  agentPublicationQueueRefresh: {
    auth: { kind: "agentKey", scope: "page" }, tags: ["agent"],
    summary: "Read the page's schedule again within a minute, as the owner's «Обновить» (needs"
      + " write:publication_drafts or withdraw:publications). On OnlyFans it spends OnlyFansAPI credits",
    params: publicationPageParamsSchema,
    response: { 200: publicationQueueRefreshResponseSchema, ...agentErrors },
  },
  agentVaultAlbumQuote: {
    auth: { kind: "agentKey", scope: "page" }, tags: ["agent"],
    summary: "The price of a vault album before «да» (needs write:publication_drafts): the album new, found or"
      + " similar titles; per file its credits, already on the page, too big; the order when it is not the folder's;"
      + " the sum in credits and dollars; the albums' day ceiling, spent, left, the balance; whether sending is on."
      + " Sends nothing to the platform; an old list of the page's albums asks the minutely job for a walk",
    params: publicationPageParamsSchema,
    body: agentVaultAlbumQuoteBodySchema,
    response: { 200: agentVaultAlbumQuoteResponseSchema, ...agentErrors },
  },
  agentVaultAlbumRename: {
    auth: { kind: "agentKey", scope: "page" }, tags: ["agent"],
    summary: "Rename a Fansly vault album of a granted page — its own title, not a card's (needs"
      + " write:publication_drafts and approve:publications or approve:vault_albums). The album by its exact title now"
      + " or by its id, among the page's albums Hub knows; refused when the title names none or several, the new title"
      + " is its title already or another album's of the page. No approval: albums are invisible to fans. ONE command"
      + " on the page's engine, one attempt, never sent again; follow it by its commandId",
    params: publicationPageParamsSchema,
    body: agentVaultAlbumRenameBodySchema,
    response: { 200: agentVaultAlbumRenameResponseSchema, ...agentErrors },
  },
  agentVaultAlbumRenameGet: {
    auth: { kind: "agentKey", scope: "page" }, tags: ["agent"],
    summary: "Where an agent's rename of a Fansly vault album stands, by its command id (the same rights as the"
      + " rename). Reads only",
    params: agentVaultAlbumRenameParamsSchema,
    response: { 200: agentVaultAlbumRenameResponseSchema, ...agentErrors },
  },
  agentVaultAlbumRemove: {
    auth: { kind: "agentKey", scope: "page" }, tags: ["agent"],
    summary: "Take cards out of a Fansly vault album of a granted page, ONLY on the owner's «да» (needs"
      + " write:publication_drafts and approve:publications or approve:vault_albums). The album by its exact title now"
      + " or by its id, among the page's albums Hub knows; the cards by their media ids, up to 100, each one Hub knows"
      + " in that album (else refused, nothing sent, `notInAlbum` names them). Their files stay in the vault and in"
      + " every other album. ONE command on the page's engine, one attempt, never sent again; after Fansly's answer"
      + " Hub reads the album whole: removed only when none of the cards is there. The reason goes to the owner's"
      + " audit. Follow it by its commandId",
    params: publicationPageParamsSchema,
    body: agentVaultAlbumRemoveBodySchema,
    response: { 200: agentVaultAlbumRemoveResponseSchema, ...agentErrors },
  },
  agentVaultAlbumRemoveGet: {
    auth: { kind: "agentKey", scope: "page" }, tags: ["agent"],
    summary: "Where an agent's removal of cards from a Fansly vault album stands, by its command id (the same rights"
      + " as the removal): accepted, removed, unknown (with the cards still there), rejected or not_sent. Sends nothing;"
      + " may ask the page's engine for the read of the album that decides it",
    params: agentVaultAlbumRenameParamsSchema,
    response: { 200: agentVaultAlbumRemoveResponseSchema, ...agentErrors },
  },
  agentVaultAlbumDelete: {
    auth: { kind: "agentKey", scope: "page" }, tags: ["agent"],
    summary: "Delete a Fansly vault album of a granted page, ONLY on the owner's «да» (needs write:publication_drafts"
      + " and approve:publications or approve:vault_albums). The album by its exact title now or by its id, among the"
      + " page's albums Hub knows; refused while a Hub publication in draft, approved or submitting would fill it"
      + " (`publications` names them). Its files stay in the vault. ONE command on the page's engine, one attempt, one"
      + " delete of an album ever; after Fansly's answer Hub reads the page's albums: deleted only when it is no longer"
      + " listed. The reason goes to the owner's audit. Follow it by its commandId",
    params: publicationPageParamsSchema,
    body: agentVaultAlbumDeleteBodySchema,
    response: { 200: agentVaultAlbumDeleteResponseSchema, ...agentErrors },
  },
  agentVaultAlbumDeleteGet: {
    auth: { kind: "agentKey", scope: "page" }, tags: ["agent"],
    summary: "Where an agent's delete of a Fansly vault album stands, by its command id (the same rights as the"
      + " delete): accepted, deleted, unknown, rejected or not_sent. Sends nothing; may ask the page's engine for the"
      + " read of the page's albums that decides it",
    params: agentVaultAlbumRenameParamsSchema,
    response: { 200: agentVaultAlbumDeleteResponseSchema, ...agentErrors },
  },
  agentPublicationStatuses: {
    auth: { kind: "agentKey", scope: "page" }, tags: ["agent"],
    summary: "Publications in [from, to) and the last stored queue counts for the page (read:work_status). Never requests a refresh",
    params: publicationPageParamsSchema,
    querystring: agentPublicationStatusesQuerySchema,
    response: { 200: agentPublicationStatusesResponseSchema, ...agentErrors },
  },
  agentPublicationTargets: {
    auth: { kind: "agentKey", scope: "page" }, tags: ["agent"],
    summary: "The page's Fansly walls and subscription tiers a draft may name, without prices"
      + " (needs write:publication_drafts)",
    params: publicationPageParamsSchema,
    response: { 200: agentPublicationTargetsResponseSchema, ...agentErrors },
  },
  agentPublicationGet: {
    // An id path, so no declarative page scope: the handler checks the grant.
    auth: { kind: "agentKey" }, tags: ["agent"],
    summary: "One publication of a granted page with its status journal (needs write:publication_drafts)",
    params: publicationIdParamsSchema,
    response: { 200: publicationDetailSchema, ...agentErrors },
  },
  agentPublicationApprove: {
    auth: { kind: "agentKey" }, tags: ["agent"],
    summary: "Approve drafts of granted pages in order, on the owner's word in the chat (needs approve:publications);"
      + " each is checked again and refused on a blocking finding, as the owner's approval is",
    body: publicationApproveBodySchema,
    response: { 200: publicationApproveResponseSchema, ...agentErrors },
  },
  agentPublicationUpdate: {
    auth: { kind: "agentKey" }, tags: ["agent"],
    summary: "Edit a publication this key drafted; an approved one returns to draft and is approved again",
    params: publicationIdParamsSchema,
    body: publicationUpdateBodySchema,
    response: { 200: publicationSchema, ...agentErrors },
  },
} as const;
