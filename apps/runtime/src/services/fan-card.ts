import {
  CLIENT_FAN_CARD_MAX_SUGGESTIONS,
  CLIENT_FAN_FACT_QUOTE_MAX_CHARS,
  type ClientFanCardPage,
  type ClientFanFactChangeBody,
  type ClientFanFactChangeResponse,
  type ClientFanFactQuote,
  type ClientFanCardResponse,
  type ClientFanLinkDecideBody,
  type ClientFanLinkDecideResponse,
} from "@agency_hub_core/contracts";
import {
  changeFanFact, contactEntries, visibleContact,
  findCardFan,
  findFanFact,
  isPersonOnPage,
  findFanLinkDecision,
  findPageSummaryByLabel,
  listCardPages,
  listFanLinkSuggestions,
  listFactQuotes,
  listPersonFacts,
  listPersonFans,
  recordFanLinkDecision,
  type CardFan,
  type CardPageRow,
  type FanFactQuote,
} from "@agency_hub_core/db";

import type { AppContext } from "../bootstrap.ts";
import { canAccessPage, requireApiKeyUser, type HumanAuthPrincipal } from "./auth.ts";
import { reactivationScope } from "./fan-sources.ts";
import { requireClientGrantedPage } from "./client-switches.ts";
import { ClientFeatureDisabledError, ConflictError, ForbiddenError, NotFoundError } from "./errors.ts";
import { extensionCardCustoms } from "./custom-orders/extension.ts";

/**
 * Chat Memory week 2 (docs/plans/2026-10-24-chat-memory/week-2.md §1–2): the
 * fan's card across pages (`clientFanCard`) and the chatter's «same person»
 * decision (`clientFanLinkDecide`).
 *
 * The person is the asked fan and every account linked to it by a `same`
 * decision (fan_links, 0307). A Fansly fan is already one account on every
 * Fansly page, so his lora-1 marks reach ari-1 with no decision at all.
 *
 * WHOSE CARD. Only a fan of the asked page: he, or an account joined to him,
 * has a page-fan row or a chat there. Any other fan of the platform is an
 * unknown fan (review 2026-10-25: a chatter of ari-1 could read the card of a
 * fan only lora-1 has, by his id).
 *
 * WHAT ANOTHER PAGE SHOWS. A page the caller does not work shows the team's
 * alias with its marks, the subscription and the money (`granted: false`) —
 * never a message, a fact or a custom from its chats (week-2.md §2).
 *
 * Database only: nothing here asks a platform or queues work.
 */

export const FAN_CARD_FEATURE = "fan-card";
/** Suggestions a decision is checked against: more than the card shows, so a pair just past its tail still counts. */
const DECIDABLE_SUGGESTIONS = 50;

const iso = (at: Date | null) => (at === null ? null : at.toISOString());

/** A fact's message as the card quotes it: text cut at CLIENT_FAN_FACT_QUOTE_MAX_CHARS with «…». Pure. */
export function quoteOf(quote: FanFactQuote | undefined): ClientFanFactQuote | null {
  if (quote === undefined) return null;
  const text = quote.text.replace(/\s+/g, " ").trim();
  const chars = [...text];
  return {
    text: chars.length > CLIENT_FAN_FACT_QUOTE_MAX_CHARS ? `${chars.slice(0, CLIENT_FAN_FACT_QUOTE_MAX_CHARS - 1).join("").trimEnd()}…` : text,
    from: quote.fromFan ? "fan" : "model",
    at: quote.at.toISOString(),
    media: quote.media,
  };
}

function pageOf(row: CardPageRow, fans: ReadonlyMap<number, CardFan>, principal: HumanAuthPrincipal): ClientFanCardPage {
  return {
    pageLabel: row.pageLabel,
    platform: row.platform,
    modelName: row.modelName,
    fanRef: fans.get(row.fanId)?.platformUserId ?? "0",
    granted: canAccessPage(principal, row.pageId),
    alias: row.alias,
    subscribed: row.isSubscriber,
    subscribedSince: iso(row.subscriberSince),
    subscriptionEndsAt: iso(row.subscriptionExpiresAt),
    spentMills: row.lifetimeGrossMills,
    last30Mills: row.last30GrossMills,
    lastPurchaseAt: iso(row.lastPurchaseAt),
  };
}

const accountOf = (fan: CardFan) => ({
  platform: fan.platform,
  fanRef: fan.platformUserId,
  username: fan.username,
  displayName: fan.displayName,
  gone: fan.gone,
});

/** A linked account never supplies a claim or a link into a different person's conversation. */
async function workboardContact(app: AppContext, principal: HumanAuthPrincipal, page: number, member: number, at: Date):
Promise<ClientFanCardResponse["contact"]> {
  const { scope } = await reactivationScope(app, principal);
  if (scope && !scope.includes(page)) return;
  const fan = await visibleContact(app.db, page, member, at);
  if (!fan) return;
  const entries = await contactEntries(app.db, page, [fan], { asOf: at });
  const held = entries.find((e) => e.slot === "holder" && e.active);
  const boundary = entries.find((e) => e.slot === "boundary" && e.active);
  return {
    member, held: !!held, mine: held?.page === page && held.holder === principal.user.id,
    holder: held?.page === page ? held.name ?? null : null,
    restriction: boundary && boundary.page !== page ? "restricted" : boundary?.condition ?? null,
    remindOn: entries.find((e) => e.slot === "remind" && e.author === principal.user.id)?.day ?? null,
    teamDay: fan.teamDay,
  };
}

async function cardOf(
  app: AppContext,
  principal: HumanAuthPrincipal,
  input: { pageLabel: string; fanRef: string; fan: CardFan | null; pageId?: number },
): Promise<ClientFanCardResponse> {
  const now = new Date();
  if (input.fan === null) {
    return {
      pageLabel: input.pageLabel, fanRef: input.fanRef, known: false, accounts: [], pages: [], suggestions: [], facts: [],
      customs: [], customPayments: [], serverNow: now.toISOString(),
    };
  }
  const person = await listPersonFans(app.db, input.fan.id);
  const personIds = person.map((fan) => fan.id);
  if (input.pageId !== undefined && !(await isPersonOnPage(app.db, personIds, input.pageId))) {
    return cardOf(app, principal, { pageLabel: input.pageLabel, fanRef: input.fanRef, fan: null });
  }
  const suggestions = await listFanLinkSuggestions(app.db, { personFanIds: personIds, limit: CLIENT_FAN_CARD_MAX_SUGGESTIONS });
  const fans = new Map<number, CardFan>([...person, ...suggestions.map((suggestion) => suggestion.fan)].map((fan) => [fan.id, fan]));
  const pages = await listCardPages(app.db, [...fans.keys()], now);
  // Facts and customs only of the pages the caller works (week-2.md §2: no text of another page).
  const facts = (await listPersonFacts(app.db, personIds)).filter((fact) => canAccessPage(principal, fact.pageId));
  // The message each fact comes from, so a chatter checks it without opening the chat.
  const quotes = await listFactQuotes(app.db, facts);
  // Package I: the customs are the custom orders, in the extension's old shapes (custom-orders/extension.ts).
  const { customs, customPayments } = await extensionCardCustoms(app, principal, {
    personIds, askedPageId: input.pageId === undefined ? null : input.pageId, now,
  });
  const personSet = new Set(personIds);
  const contact = principal.authMethod === "device_token" && input.pageId !== undefined && !input.fan.gone
    ? await workboardContact(app, principal, input.pageId, input.fan.id, now) : undefined;

  return {
    pageLabel: input.pageLabel,
    fanRef: input.fanRef,
    known: true,
    ...(contact && { contact }),
    accounts: person.map((fan, index) => ({ ...accountOf(fan), linkedBy: index === 0 ? null : fan.linkedByUsername })),
    pages: pages.filter((row) => personSet.has(row.fanId)).map((row) => pageOf(row, fans, principal)),
    suggestions: suggestions.map((suggestion) => ({
      ...accountOf(suggestion.fan),
      reason: suggestion.reasonKind,
      shared: suggestion.shared,
      sharedOn: suggestion.pageLabel,
      pages: pages.filter((row) => row.fanId === suggestion.fan.id).map((row) => pageOf(row, fans, principal)),
    })),
    facts: facts.map((fact) => ({
      id: fact.id,
      kind: fact.kind,
      text: fact.text,
      pageLabel: fact.pageLabel,
      granted: canAccessPage(principal, fact.pageId),
      conversationRef: fact.conversationRef,
      messageRef: fact.messageRef,
      messageAt: iso(fact.messageAt),
      source: fact.source,
      author: fact.authorUsername,
      createdAt: fact.createdAt.toISOString(),
      quote: quoteOf(quotes.get(`${fact.pageId}:${fact.platform}:${fact.messageRef}`)),
    })),
    customs,
    customPayments,
    serverNow: now.toISOString(),
  };
}

export async function readClientFanCard(
  app: AppContext,
  principal: HumanAuthPrincipal,
  input: { pageLabel: string; fanRef: string },
): Promise<ClientFanCardResponse> {
  // A cookie session → 403: the card is a client's.
  requireApiKeyUser(principal);
  const page = await requireClientGrantedPage(app, principal, await findPageSummaryByLabel(app.db, input.pageLabel), FAN_CARD_FEATURE);
  const fan = await findCardFan(app.db, page.platform, input.fanRef);
  return cardOf(app, principal, { pageLabel: page.label, fanRef: input.fanRef, fan, pageId: page.id });
}

/**
 * The card as the owner's console shows it. The console's reads never name
 * anything of a page the viewer does not reach, so what a chatter's client may
 * see of such a page (its alias, marks and money, week-2.md §2) stays out, and
 * so does an account known only there. An account on no page at all stays: it
 * shows nothing of another page. Pure; the owner reaches every page.
 */
export function cardForDashboard(card: ClientFanCardResponse): ClientFanCardResponse {
  const unreachable = new Set(card.pages.concat(card.suggestions.flatMap((one) => one.pages))
    .filter((page) => !page.granted)
    .map((page) => page.pageLabel));
  const onlyThere = (account: { platform: string; fanRef: string }, pages: readonly ClientFanCardPage[]) => {
    const own = pages.filter((page) => page.platform === account.platform && page.fanRef === account.fanRef);
    return own.length > 0 && own.every((page) => !page.granted);
  };
  return {
    ...card,
    // The asked fan is on the asked page: the first account always stays.
    accounts: card.accounts.filter((account, index) => index === 0 || !onlyThere(account, card.pages)),
    pages: card.pages.filter((page) => page.granted),
    suggestions: card.suggestions
      .filter((suggestion) => !onlyThere(suggestion, suggestion.pages))
      .map((suggestion) => ({
        ...suggestion,
        sharedOn: suggestion.sharedOn !== null && unreachable.has(suggestion.sharedOn) ? null : suggestion.sharedOn,
        pages: suggestion.pages.filter((page) => page.granted),
      })),
  };
}

/** The console's read of the card: a dashboard session, on a page it reaches (the route's declared auth). No client switch: that one is for the extension. */
/** A fan's reference on a platform: its user number, as every fan field of the contract requires. */
const PLATFORM_FAN_REF = /^[1-9]\d{0,29}$/u;

export async function readPageFanCard(
  app: AppContext,
  principal: HumanAuthPrincipal,
  input: { pageLabel: string; platformUserId: string },
): Promise<ClientFanCardResponse> {
  const page = await findPageSummaryByLabel(app.db, input.pageLabel);
  if (!page) throw new NotFoundError(`Page "${input.pageLabel}" was not found`);
  if (!canAccessPage(principal, page.id)) throw new ForbiddenError("Page access denied");
  // A fan's reference is the platform's number. Anything else — a username, a label — names no fan: a 404, not the
  // «unknown fan» card, whose `fanRef` must be that number (an echoed username failed the response schema: a 500).
  if (!PLATFORM_FAN_REF.test(input.platformUserId)) throw new NotFoundError(`No fan "${input.platformUserId}" on page "${page.label}"`);
  const fan = await findCardFan(app.db, page.platform, input.platformUserId);
  return cardForDashboard(await cardOf(app, principal, { pageLabel: page.label, fanRef: input.platformUserId, fan, pageId: page.id }));
}

export async function decideClientFanLink(
  app: AppContext,
  principal: HumanAuthPrincipal,
  input: { pageLabel: string; fanRef: string; body: ClientFanLinkDecideBody },
): Promise<ClientFanLinkDecideResponse> {
  requireApiKeyUser(principal);
  const page = await requireClientGrantedPage(app, principal, await findPageSummaryByLabel(app.db, input.pageLabel), FAN_CARD_FEATURE);
  const fan = await findCardFan(app.db, page.platform, input.fanRef);
  const person = fan === null ? [] : await listPersonFans(app.db, fan.id);
  // Only a fan of this page (he or an account joined to him has it), like the card.
  if (fan === null || !(await isPersonOnPage(app.db, person.map((one) => one.id), page.id))) {
    throw new ConflictError("The fan is not suggested anything", { reason: "not_suggested" });
  }
  // A pair decided before keeps its decision: a repeat (its answer was lost) reads it back.
  const other = await findCardFan(app.db, input.body.otherPlatform, input.body.otherFanRef);
  const decided = other === null ? null : await findFanLinkDecision(app.db, fan.id, other.id);
  if (decided !== null) {
    return { decision: decided, recorded: false, card: await cardOf(app, principal, { pageLabel: page.label, fanRef: input.fanRef, fan, pageId: page.id }) };
  }
  const suggestions = await listFanLinkSuggestions(app.db, { personFanIds: person.map((one) => one.id), limit: DECIDABLE_SUGGESTIONS });
  const suggestion = suggestions.find((one) =>
    one.fan.platform === input.body.otherPlatform && one.fan.platformUserId === input.body.otherFanRef);
  if (suggestion === undefined) {
    // Never suggested: a chatter links only what Hub put in front of them.
    throw new ConflictError("This account is not suggested for this fan", { reason: "not_suggested" });
  }
  // The pair is the asked fan and the suggested account: a person of several accounts joins through it.
  const result = await recordFanLinkDecision(app.db, {
    fanId: fan.id,
    otherFanId: suggestion.fan.id,
    decision: input.body.decision,
    reasonKind: suggestion.reasonKind,
    reasonDetail: suggestion.pageLabel === null ? suggestion.shared : `${suggestion.shared} (${suggestion.pageLabel})`,
    userId: principal.user.id,
  });
  app.logger?.info(
    { pageId: page.id, userId: principal.user.id, decision: result.decision, recorded: result.recorded, reason: suggestion.reasonKind },
    "fan link decided",
  );
  const card = await cardOf(app, principal, { pageLabel: page.label, fanRef: input.fanRef, fan, pageId: page.id });
  return { decision: result.decision, recorded: result.recorded, card };
}

export async function changeClientFanFact(
  app: AppContext,
  principal: HumanAuthPrincipal,
  input: { pageLabel: string; fanRef: string; factId: number; body: ClientFanFactChangeBody },
): Promise<ClientFanFactChangeResponse> {
  requireApiKeyUser(principal);
  const page = await requireClientGrantedPage(app, principal, await findPageSummaryByLabel(app.db, input.pageLabel), FAN_CARD_FEATURE);
  const fan = await findCardFan(app.db, page.platform, input.fanRef);
  const fact = await findFanFact(app.db, input.factId);
  const person = fan === null ? [] : await listPersonFans(app.db, fan.id);
  // A fact of another fan reads like one that does not exist.
  if (fan === null || fact === null || !person.some((one) => one.id === fact.fanId)) {
    throw new NotFoundError("The fact was not found");
  }
  // Only the people who work the fact's page change it.
  if (!canAccessPage(principal, fact.pageId)) throw new ClientFeatureDisabledError(FAN_CARD_FEATURE, "not_granted");
  const result = await changeFanFact(app.db, input.body.action === "delete"
    ? { factId: fact.id, userId: principal.user.id, action: "delete" }
    : { factId: fact.id, userId: principal.user.id, action: "correct", text: input.body.text });
  const card = await cardOf(app, principal, { pageLabel: page.label, fanRef: input.fanRef, fan, pageId: page.id });
  return { changed: result.changed, card };
}

