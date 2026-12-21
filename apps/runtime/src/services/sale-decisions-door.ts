import type { AgentSaleDecision, AgentSaleQuestion } from "@agency_hub_core/contracts";
import {
  applySaleDelivery,
  findHandinPersonBy,
  findSaleClaim,
  findSaleIdByPlatformRef,
  insertSaleClaim,
  insertSaleDecision,
  isOwnerTelegramUser,
  saleDecisionOwnerId,
  isTestPage,
  listActiveSaleDecisions,
  listCurrentReportsOfSales,
  listHandinColleagues,
  listHandinNames,
  listHandinPeopleOfUsers,
  listHandinSaleFans,
  listHandinSalesByIds,
  listLoginsByPersonCode,
  listMatterPageLabels,
  listSaleClaims,
  listSaleDecisions,
  listSaleDeliveries,
  listTestPageIds,
  lockSaleSettlements,
  scheduleSaleDeliveries,
  supersedeSaleDecision,
  updateSaleClaim,
  type Database,
  type HandinSaleRow,
  type SaleClaimRow,
  type SaleDecisionKind,
  type SaleDecisionRow,
} from "@agency_hub_core/db";
import { formatUsdFromMills, moscowDayOfMs } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { recordOwnerWrite, type OperatorContext } from "./auth.ts";
import { BadRequestError, ConflictError, NotFoundError } from "./errors.ts";
import { blockerMoscowDay, payoutSaleBlockers, type PayoutSaleBlockerItem, type SaleBlockerCoverage } from "./payout-sale-blockers.ts";
import { recheckPotDecisionTarget, validatePotDecisionTarget } from "./pots.ts";
import { applySaleDecision, cancelSaleDecisionApplied, closeDeclinedDeliveryMatters, runSaleClaims, syncUnlinkedDecisions, type SettleBy } from "./sale-claims.ts";
import { applyMove, isOwnersWord, undoMove } from "./sale-moves.ts";

/**
 * «Чья продажа» «со слов» (review R2b-3): the agent's door for what the team's chat agent records — a decision about a
 * sale and a question about one. Hub is their only home: the same `sale_owner_decisions` and `sale_claims` the owner's
 * disputes and the records carried over from the ledger use, so a decision made anywhere is seen everywhere. A decision
 * on a sale Hub knows goes through `applySaleDecision`, the owner's own path, and its cancel through
 * `cancelSaleDecisionApplied`. The lists render as the agent's memory file has them (`decisionsMarkdown`,
 * `questionsMarkdown`): the information `ledger decision list --md` gave; the fan is named as Hub's own fan rows name
 * him, and a note or a question is the team's free text, served as written.
 *
 * A key changes only what is its own to change (final review, round 2). A number it names — the decision a new one
 * replaces, the question it answers, the decision it cancels or marks — is read in the transaction that writes, and must
 * be of the key's pages (one of another page, or of no page, answers exactly as a number that does not exist), about
 * the very sale of the new decision (with no sale: the same page and fan). The owner's word — a decision he made
 * himself in Workboard, or one recorded from his own message — is cancelled or replaced only on the owner's own message
 * (`refuseOwners`), and then goes the same path.
 */

type DoorApp = Pick<AppContext, "db" | "config" | "logger">;

export interface DoorActor {
  agentKeyId: number;
  pageIds: readonly number[];
  telegramUserId: number;
  sourceRef: string;
}

type LedgerKind = AgentSaleDecision["kind"];

const money = (mills: number) => formatUsdFromMills(mills);
const notFound = () => new NotFoundError("Not found");

/** Whether an object is the key's to change: it names a page, and the page is of the key's grant. */
const ofKeysPages = (actor: Pick<DoorActor, "pageIds">, pageId: number | null) => pageId !== null && actor.pageIds.includes(pageId);

/**
 * Whether a decision is the owner's word (sale-moves.ts): line 3 by its line (the sale game); before the lines — a
 * dispute's (decided in the interface), one a signed-in decider made (`decided_by_user_id`), or one recorded «со слов»
 * from a message whose sender is the Telegram account the people registry gives a person whose role is owner.
 */
export { isOwnersWord };

/**
 * The owner's word (`isOwnersWord`: a decision made in Workboard, or recorded from his message) is changed only on the
 * owner's own word: the write is recorded from his message — its sender is the Telegram account the people registry
 * gives a person whose role is owner. A confirmed second account counts only for a new decision (saleOwner),
 * never to cancel one or write a receipt. Neither sender can override line 3 or a signed-in decision.
 * Anyone else's message changes nothing, and the refusal says how it is changed.
 */
async function refuseOwners(
  db: Database,
  actor: Pick<DoorActor, "telegramUserId">,
  decision: Pick<SaleDecisionRow, "id" | "source" | "decidedByUserId" | "saidByTelegramId" | "line">,
  /**
   * `final` (the default): a write that changes whose the sale is (a new decision over it, its cancel) never touches the
   * decider's word of line 3. False — a receipt only («учтено» in a post-based report): the owner's own message may
   * still write it, as before the lines.
   */
  options: { final?: boolean; saleOwner?: boolean } = {},
): Promise<void> {
  // A decision a signed-in owner made (Workboard, or the owner's agent door: `decided_by_user_id`) is changed only by
  // the owner's own principal, never through this door — not even with the owner's Telegram id (payouts plan §11,
  // «Защита слова владельца»). The owner's word recorded from his message (`said_by_telegram_id`) keeps today's rule.
  if (decision.decidedByUserId !== null) {
    throw new ConflictError(
      `Решение ${decision.id}: решение владельца, принятое им самим (в Workboard или его агентом), меняет только он сам — не через эту дверь`,
      { reason: "owner_decision" },
    );
  }
  // The decider's word of line 3 is final (the sale game): no message through this door changes it.
  if (decision.line === 3 && options.final !== false) {
    throw new ConflictError(`Решение ${decision.id}: решение владельца или тимлида окончательное, его меняет только он сам в Workboard, не через эту дверь`, { reason: "owner_decision" });
  }
  if (!(await isOwnersWord(db, decision)) || options.saleOwner || (await isOwnerTelegramUser(db, actor.telegramUserId))) return;
  throw new ConflictError(
    `Решение ${decision.id}: решение владельца меняет только он сам: запишите его слова с его сообщением (--sender — Telegram id владельца, --message — его сообщение)`,
    { reason: "owner_decision" },
  );
}

/**
 * Whether a decision or a question recorded before (`was`) is about what a new decision is about. One that names its
 * sale: only that very sale's. One that names none: the same page and the same fan — by the words when the new one
 * names no sale either, else by its sale's fan as Hub knows him (his id, his login, «u» and his id). Pure.
 */
export function sameSaleOf(
  now: { sale: Pick<HandinSaleRow, "transactionId" | "fan"> | null; pageId: number | null; fanRef: string | null },
  was: Pick<SaleDecisionRow, "transactionId" | "pageId" | "ledgerRef">,
): boolean {
  if (was.transactionId !== null) return now.sale !== null && now.sale.transactionId === was.transactionId;
  if (was.pageId === null || was.pageId !== now.pageId) return false;
  const lower = (value: unknown) => (typeof value === "string" && value.trim() !== "" ? value.trim().toLowerCase() : null);
  const named = lower(was.ledgerRef?.fanRef);
  if (now.sale === null) return named === lower(now.fanRef);
  const fan = now.sale.fan;
  return named !== null && [fan.fanRef, fan.username, fan.fanRef === null ? null : `u${fan.fanRef}`].some((ref) => lower(ref) === named);
}

/** A day or a moment («2026-11-01» or an ISO time) as an instant; a day is its Moscow noon. */
function instantOf(value: string): Date {
  const at = /^\d{4}-\d{2}-\d{2}$/.test(value) ? Date.parse(`${value}T12:00:00+03:00`) : Date.parse(value);
  if (Number.isNaN(at)) throw new BadRequestError("A day ГГГГ-ММ-ДД or a time ISO 8601", { reason: "bad_time" });
  return new Date(at);
}

const moscow = (at: Date) => new Date(at.getTime() + 3 * 3_600_000).toISOString();
const moscowDay = (at: Date) => moscowDayOfMs(at.getTime());
/** «2026-11-11 18:41» by Moscow time. */
const moscowMinute = (at: Date) => moscow(at).slice(0, 16).replace("T", " ");

/** The ledger's kind as Hub keeps it. */
function hubKindOf(kind: LedgerKind): SaleDecisionKind {
  return kind === "owner" || kind === "split" ? "split" : kind === "exclude" ? "nobody" : kind;
}

/** Hub's kind in the ledger's words: whole to one is `owner`. */
function ledgerKindOf(decision: Pick<SaleDecisionRow, "kind" | "shares">): LedgerKind {
  if (decision.kind === "nobody") return "exclude";
  if (decision.kind === "split") return decision.shares.length === 1 && decision.shares[0]!.percent === 100 ? "owner" : "split";
  return decision.kind;
}

/** The kind's rules, as the ledger kept them. */
function checkShares(kind: LedgerKind, shares: ReadonlyArray<{ person: string; percent: number }>, pot: string | undefined): void {
  const refuse = (message: string) => new BadRequestError(message, { reason: "bad_decision" });
  if (kind === "pot") {
    if (shares.length > 0) throw refuse("A pot's decision has no shares: the pot shares it");
    if (pot === undefined) throw refuse("A pot's decision names the pot");
    return;
  }
  if (pot !== undefined) throw refuse("Only a pot's decision names a pot");
  if (kind === "exclude") {
    if (shares.length > 0) throw refuse("«Не считается никому» has no shares");
    return;
  }
  if (shares.length === 0) throw refuse(`A decision of kind ${kind} needs shares`);
  if (kind === "owner" && (shares.length !== 1 || shares[0]!.percent !== 100)) throw refuse("owner: one share of 100%");
  if (kind === "split" && shares.length < 2) throw refuse("split: two shares or more; a sale of one person is owner");
  if (new Set(shares.map((share) => share.person)).size !== shares.length) throw refuse("A person is in the shares twice");
  if (shares.reduce((sum, share) => sum + share.percent, 0) !== 100) throw refuse("The shares make 100%");
}

/** The sale the words name, on the key's pages: a known one, or the words that will find it. */
async function saleOf(
  db: Database,
  pageIds: readonly number[],
  words: { transactionId?: number | undefined; pageLabel?: string | undefined; transactionRef?: string | undefined; fanRef?: string | undefined; occurredAt?: string | undefined; netMills?: number | undefined },
): Promise<{ sale: HandinSaleRow | null; pageId: number | null; pageLabel: string | null; ref: Record<string, unknown> | null }> {
  const pages = await listMatterPageLabels(db);
  let id = words.transactionId ?? null;
  if (id === null && words.pageLabel !== undefined && words.transactionRef !== undefined) {
    id = await findSaleIdByPlatformRef(db, { pageLabel: words.pageLabel, transactionRef: words.transactionRef });
  }
  if (id !== null) {
    const sale = (await listHandinSalesByIds(db, [id]))[0];
    if (sale === undefined || !pageIds.includes(sale.pageId)) throw notFound();
    return { sale, pageId: sale.pageId, pageLabel: sale.pageLabel, ref: null };
  }
  if (words.transactionId !== undefined || words.transactionRef !== undefined) throw notFound();
  if (words.pageLabel === undefined) throw new BadRequestError("Name the sale, or at least its page", { reason: "no_sale" });
  const pageId = pages.idOf.get(words.pageLabel);
  if (pageId === undefined || !pageIds.includes(pageId)) throw notFound();
  // The words that will find it — never a fan's name.
  const ref = {
    pageLabel: words.pageLabel,
    ...(words.fanRef !== undefined ? { fanRef: words.fanRef } : {}),
    ...(words.occurredAt !== undefined ? { occurredAt: words.occurredAt } : {}),
    ...(words.netMills !== undefined ? { netMills: words.netMills } : {}),
  };
  return { sale: null, pageId, pageLabel: words.pageLabel, ref };
}

// ── Decisions ────────────────────────────────────────────────────────────────

/** `agentSaleDecisionAdd`: a decision «со слов»; a known sale's follows the owner's own path. */
export async function recordSaleDecision(
  app: DoorApp,
  actor: DoorActor,
  input: {
    transactionId?: number | undefined; pageLabel?: string | undefined; transactionRef?: string | undefined; fanRef?: string | undefined;
    occurredAt?: string | undefined; netMills?: number | undefined; kind: LedgerKind; shares: ReadonlyArray<{ person: string; percent: number }>;
    pot?: string | undefined; saidBy: string; saidAt: string; note?: string | undefined; supersedes?: number | undefined; answers?: number | undefined;
    move?: boolean | undefined;
  },
  now: Date = new Date(),
  options: { fetchImpl?: typeof fetch } = {},
): Promise<{ decision: AgentSaleDecision; versions: Array<{ shiftId: number; version: number }>; savedAt: string }> {
  const { db } = app;
  checkShares(input.kind, input.shares, input.pot);
  const saidAt = instantOf(input.saidAt);

  // Money outside the platform names no sale: only its page.
  const found = input.kind === "off_platform"
    ? await saleOf(db, actor.pageIds, { pageLabel: input.pageLabel, fanRef: input.fanRef, occurredAt: input.occurredAt, netMills: input.netMills })
    : await saleOf(db, actor.pageIds, input);
  // Whose message it is decides what it may write (the sale game): the pot, «никому», «мимо площадки» are the owner's
  // word alone — refused before anything else is asked (the pot's coverage, the ledger).
  const ownerId = await saleDecisionOwnerId(db, actor.telegramUserId);
  const fromOwner = ownerId !== null;
  // A move asked for is never the owner's word: his message is a decision of his own (line 3), not a chatters' move.
  if (input.move === true && fromOwner) {
    throw new ConflictError("The owner's message is his decision, not a move: record it with hub sale decide", { reason: "owner_sender" });
  }
  if (!fromOwner && input.kind !== "owner" && input.kind !== "split") {
    throw new ConflictError("Общак, «никому» и «мимо площадки» решает только владелец: задайте ему вопрос (hub sale ask)", { reason: "owner_only" });
  }
  const test = found.pageId !== null && await isTestPage(db, found.pageId);
  const logins = await listLoginsByPersonCode(db, input.shares.map((share) => share.person), test ? "test" : "live");
  const unknown = input.shares.filter((share) => (logins.get(share.person) ?? []).length === 0).map((share) => share.person);
  if (unknown.length > 0) throw new BadRequestError(`No person with the code: ${unknown.join(", ")}`, { reason: "person_unknown" });
  // A person's login that works the sale's page (a move lands only with a colleague of the page), else the first.
  const onPage = found.pageId === null ? new Set<number>()
    : new Set((await listHandinColleagues(db, { pageIds: [found.pageId], exceptUserIds: [] })).map((one) => one.userId));
  const shares = input.shares.map((share) => {
    const all = logins.get(share.person)!;
    return { userId: all.find((id) => onPage.has(id)) ?? all[0]!, percent: share.percent };
  });
  const sale = found.sale;

  const knownSale = sale !== null && input.kind !== "off_platform" ? sale : null;
  // A quoted price and the time of an agreement are not a payment. A sale awaiting sync
  // can still be recorded by the time the fan actually paid.
  if (fromOwner && knownSale === null && hubKindOf(input.kind) === "split"
    && (input.occurredAt === undefined || instantOf(input.occurredAt) > now)) {
    throw new ConflictError("Долю можно записать после оплаты. Укажите продажу (--sale) или время платежа (--at).", { reason: "sale_unknown" });
  }
  const about = { sale: knownSale, pageId: found.pageId, fanRef: typeof found.ref?.fanRef === "string" ? found.ref.fanRef : null };

  // Validate pot coverage BEFORE opening any DB transaction (may query ledger on days < pots_from); what Hub holds of it
  // is read again in the decision's transaction (`named`).
  let resolvedPot: string | null = input.pot ?? null;
  let potCheck: { input: Parameters<typeof recheckPotDecisionTarget>[1]; target: Awaited<ReturnType<typeof validatePotDecisionTarget>> } | null = null;
  if (input.kind === "pot" && found.pageId !== null && found.pageLabel !== null) {
    const decisionDay = knownSale !== null
      ? moscowDayOfMs(knownSale.occurredAt.getTime())
      : input.occurredAt !== undefined
        ? moscowDayOfMs(instantOf(input.occurredAt).getTime())
        : moscowDayOfMs(now.getTime());
    const testPage = await isTestPage(db, found.pageId);
    const target = { pageId: found.pageId, pageLabel: found.pageLabel, day: decisionDay, isTest: testPage };
    const validated = await validatePotDecisionTarget(app, {
      ...target,
      requestedPot: input.pot ?? null,
      fallbackHomePot: knownSale?.home?.pot ?? null,
      fallbackReason: knownSale?.home?.reason ?? null,
    }, options);
    resolvedPot = validated.potCode;
    potCheck = { input: target, target: validated };
  }

  /**
   * What the decision replaces and what it answers, read in the transaction that writes it (in the settlements' turn,
   * so nothing changes between this read and the write) and refused before any write.
   */
  const named = async (txDb: Database): Promise<{ supersedes: number | null; answers: number | null }> => {
    // A revocation or reassignment while waiting for the ledger/settlement lock must win.
    if (fromOwner && (await saleDecisionOwnerId(txDb, actor.telegramUserId, true)) !== ownerId) {
      throw new ConflictError("The owner's Telegram changed", { reason: "owner_only" });
    }
    let supersedes: number | null = null;
    const active = knownSale === null ? null : (await listActiveSaleDecisions(txDb, [knownSale.transactionId])).get(knownSale.transactionId) ?? null;
    if (active !== null) {
      // A sale with an active decision: the owner's own is replaced only on his own message; any is replaced only when named.
      await refuseOwners(txDb, actor, active, { saleOwner: fromOwner });
      if (input.supersedes !== active.id) {
        throw new ConflictError(`The sale has an active decision ${active.id}: name it in supersedes (--supersedes ${active.id})`, { reason: "decision_exists" });
      }
    } else if (input.supersedes !== undefined) {
      const replaced = (await listSaleDecisions(txDb, { ids: [input.supersedes] }))[0] ?? null;
      if (replaced === null || replaced.state !== "active" || !ofKeysPages(actor, replaced.pageId)) {
        throw new ConflictError("The decision it replaces is not active", { reason: "not_active" });
      }
      await refuseOwners(txDb, actor, replaced, { saleOwner: fromOwner });
      // The sale's own active decision is the one a decision of a sale replaces; with no sale, one of the same page and fan.
      if (knownSale !== null || !sameSaleOf(about, replaced)) {
        throw new ConflictError(`Decision ${replaced.id} is about another sale: a decision replaces the active one of its own sale`, { reason: "other_sale" });
      }
      supersedes = replaced.id;
    }
    let answers: number | null = null;
    if (input.answers !== undefined) {
      const question = await findSaleClaim(txDb, input.answers, { lock: true });
      if (question === null || (question.kind !== "question" && question.kind !== "imported") || (question.state !== "owner" && question.state !== "asked")
        || !ofKeysPages(actor, question.pageId)) {
        throw new ConflictError("No open question with this number", { reason: "question_closed" });
      }
      if (!sameSaleOf(about, question)) {
        throw new ConflictError(`Question ${question.id} is about another sale: a decision answers a question about its own sale`, { reason: "other_sale" });
      }
      answers = question.id;
    }
    // A Workboard pot closed while the decision waited for its turn: 409, nothing written.
    if (potCheck !== null) await recheckPotDecisionTarget(txDb, potCheck.input, potCheck.target);
    return { supersedes, answers };
  };

  const by: SettleBy = { door: "telegram", actorUserId: null, agentKeyId: actor.agentKeyId, telegramMessageRef: actor.sourceRef, telegramSenderId: actor.telegramUserId };
  // Whose message it was: the owner's is his word (line 3, the sale game); anyone else's is a chatters' move (line 1) of
  // the sender's own share — never the pot, «никому» or «мимо площадки», never a sale Hub does not know.
  if (!fromOwner) {
    if (knownSale === null) throw new ConflictError("Передача доли записывается только по продаже, которую знает Hub", { reason: "sale_unknown" });
    // The owner's word first: nobody's message moves a sale he (or the lead) decided.
    const active = (await listActiveSaleDecisions(db, [knownSale.transactionId])).get(knownSale.transactionId) ?? null;
    if (active !== null) await refuseOwners(db, actor, active);
    if (active !== null && input.supersedes !== active.id) {
      throw new ConflictError(`The sale has an active decision ${active.id}: name it in supersedes (--supersedes ${active.id})`, { reason: "decision_exists" });
    }
    if (active === null && input.supersedes !== undefined) throw new ConflictError("The decision it replaces is not active", { reason: "not_active" });
    const sender = await findHandinPersonBy(db, { telegramUserId: actor.telegramUserId });
    if (sender === null || sender.userIds.length === 0) throw new ConflictError("Отдать продажу может только тот, чья она: отправитель не найден", { reason: "sender_not_giver" });
    // The move is the sender's: the record names them as Hub knows them, whatever name the words gave.
    const senderName = (await listHandinPeopleOfUsers(db, [sender.userIds[0]!])).get(sender.userIds[0]!)?.displayName ?? input.saidBy;
    let moved: Awaited<ReturnType<typeof applyMove>>;
    try {
      moved = await applyMove(app, {
        transactionId: knownSale.transactionId, expectedDecisionId: active?.id ?? null, target: shares,
        mover: { userIds: sender.userIds, userId: sender.userIds[0]!, name: senderName, by, said: { agentKeyId: actor.agentKeyId, sourceLink: actor.sourceRef, telegramSenderId: actor.telegramUserId } },
        also: async (txDb) => ({ answers: (await named(txDb)).answers }),
      }, now);
    } catch (error) {
      // The sender holds no share of a sale the door knows (the board says «нет такой продажи» to keep its search blind):
      // here it is no share of theirs to give.
      if ((error instanceof ConflictError && (error.reason === "not_giver" || error.reason === "not_own_share")) || error instanceof NotFoundError) {
        throw new ConflictError("Отдать можно только свою долю: продажу отдаёт тот, чья она, своими словами", { reason: "sender_not_giver" });
      }
      throw error;
    }
    const [wire] = await decisionWires(app, moved.decisionId === null ? [] : [moved.decisionId]);
    return { decision: wire!, versions: moved.versions, savedAt: now.toISOString() };
  }

  const insert = {
    kind: hubKindOf(input.kind), shares: input.kind === "pot" || input.kind === "exclude" ? [] : shares, pot: input.kind === "pot" ? resolvedPot : null,
    outcome: "said" as const, note: input.note ?? null, decidedByUserId: null, decidedAt: now, saidBy: input.saidBy, source: "agent" as const,
    ledgerDecisionId: null, ledgerRef: found.ref, saidAt, sourceLink: actor.sourceRef, agentKeyId: actor.agentKeyId,
    // Whose message it was recorded from: the owner's makes it his word (`isOwnersWord`), line 3.
    saidByTelegramId: Number.isSafeInteger(actor.telegramUserId) && actor.telegramUserId > 0 ? actor.telegramUserId : null,
    line: 3 as const,
  };
  let decisionId: number | null = null;
  let versions: Array<{ shiftId: number; version: number }> = [];
  if (knownSale !== null) {
    // Asked once before the decision's path too, so a refusal does not wait for the ledger; the read that counts is the
    // one in the transaction (`first`).
    await named(db);
    // A known sale: exactly the owner's decision of a dispute — reports, claims, home, matters.
    const applied = await applySaleDecision(app, {
      transactionId: knownSale.transactionId,
      insert,
      first: named,
      madeFor: (id) => ({ kind: "decision", decisionId: id ?? 0, transactionId: knownSale.transactionId, outcome: "said" }),
      by,
    }, knownSale, now);
    decisionId = applied.decisionId;
    versions = applied.versions.map((one) => ({ shiftId: one.shiftId, version: one.version }));
  } else {
    await db.transaction(async (tx) => {
      const txDb = tx as unknown as Database;
      await lockSaleSettlements(txDb);
      const also = await named(txDb);
      const saved = await insertSaleDecision(txDb, { ...insert, transactionId: null, pageId: found.pageId, ruleHome: null }, now);
      decisionId = saved?.id ?? null;
      if (saved !== null) await scheduleSaleDeliveries(txDb, saved);
      if (also.supersedes !== null && !(await supersedeSaleDecision(txDb, { id: also.supersedes, at: now }))) {
        throw new ConflictError("The decision it replaces is not active", { reason: "not_active" });
      }
      if (also.supersedes !== null) await closeDeclinedDeliveryMatters(txDb, [also.supersedes], now);
      if (also.answers !== null) await updateSaleClaim(txDb, also.answers, { state: "decided", decisionId, closedAt: now }, now);
    });
    await runSaleClaims(app, now).catch(() => undefined);
  }
  const [wire] = await decisionWires(app, decisionId === null ? [] : [decisionId]);
  return { decision: wire!, versions, savedAt: now.toISOString() };
}

/**
 * `agentSaleDecisionCancel`: cancelled with why. The reports it settled get a new version with what rules now, the
 * claims and questions it decided wait again, the sale's home is computed without it (`cancelSaleDecisionApplied`).
 */
export async function cancelSaleDecisionSaid(app: DoorApp, actor: DoorActor, input: { decisionId: number; note: string }, now: Date = new Date()) {
  const by: SettleBy = { door: "telegram", actorUserId: null, agentKeyId: actor.agentKeyId, telegramMessageRef: actor.sourceRef, telegramSenderId: actor.telegramUserId };
  const found = (await listSaleDecisions(app.db, { ids: [input.decisionId] }))[0] ?? null;
  if (found === null || !ofKeysPages(actor, found.pageId)) throw notFound();
  // Gengar's verdict (line 2) and the decider's word (line 3) are never cancelled through this door (the sale game).
  if (found.line === 2) throw new ConflictError(`Решение ${found.id}: решение Генгара не отменяется, не согласные идут к владельцу`, { reason: "verdict" });
  if (found.line === 3) throw new ConflictError(`Решение ${found.id}: решение владельца или тимлида окончательное, его меняет только он сам в Workboard`, { reason: "owner_decision" });
  // A chatters' move (line 1): only its author takes it back, as on the board — undisputed, the colleague's share still
  // waiting, never on a paid day; what it replaced comes back.
  if (found.line === 1) {
    const sender = await findHandinPersonBy(app.db, { telegramUserId: actor.telegramUserId });
    if (sender === null) throw new ConflictError("Отменить передачу может только тот, кто отдал", { reason: "not_author" });
    await undoMove(app, { decisionId: found.id, userIds: sender.userIds, as: "author", by, note: input.note }, now);
    const [wire] = await decisionWires(app, [input.decisionId]);
    return { decision: wire!, versions: [], savedAt: now.toISOString() };
  }
  const cancelled = await cancelSaleDecisionApplied(app, {
    decisionId: input.decisionId,
    note: input.note,
    check: async (decision, db) => {
      if (decision === null || !ofKeysPages(actor, decision.pageId)) throw notFound();
      await refuseOwners(db, actor, decision);
      if (decision.line !== null) throw new ConflictError("The decision has changed: read it again", { reason: "stale" });
      return decision;
    },
    by,
  }, now);
  const [wire] = await decisionWires(app, [input.decisionId]);
  return { decision: wire!, versions: cancelled.versions.map((one) => ({ shiftId: one.shiftId, version: one.version })), savedAt: now.toISOString() };
}

/** `agentSaleDecisionApplied`: taken into a person's post of a date. */
export async function markSaleDecisionTaken(
  app: DoorApp, actor: DoorActor | { owner: true; operator: OperatorContext }, input: { decisionId: number; person: string; reportDate: string }, now: Date = new Date(),
) {
  const refreshUnlinked = await app.db.transaction(async (tx) => {
    const db = tx as unknown as Database;
    await lockSaleSettlements(db);
    const [decision] = await listSaleDecisions(db, { ids: [input.decisionId] });
    if (decision === undefined) throw notFound();
    const test = decision.pageId !== null && await isTestPage(db, decision.pageId);
    if ("owner" in actor) {
      if (test) throw notFound();
    } else {
      if (!ofKeysPages(actor, decision.pageId)) throw notFound();
      await refuseOwners(db, actor, decision, { final: false });
    }
    const logins = (await listLoginsByPersonCode(db, [input.person], test ? "test" : "live")).get(input.person);
    if (logins === undefined) throw new BadRequestError("Unknown person", { reason: "person_unknown" });
    const share = decision.shares.find((one) => one.percent > 0 && logins.includes(one.userId));
    if (share === undefined) throw new BadRequestError("This person has no share of the decision", { reason: "not_recipient" });
    // A person who hands shifts in by the board gets their share in a report of theirs (the sale game): never ticked off
    // by an agent with no report. The owner's own door (`hub owner sale applied`) still settles one by hand.
    if (!("owner" in actor) && (await listHandinPeopleOfUsers(db, [share.userId])).get(share.userId)?.submitsShiftSince != null) {
      throw new ConflictError("Этот человек сдаёт смену в системе: его доля придёт в его отчёт, отмечать её не нужно", { reason: "board_person" });
    }
    if (decision.state !== "active" || !(await applySaleDelivery(db, { id: decision.id, userId: share.userId, reportDate: input.reportDate, at: now }))) {
      throw new ConflictError("Only an active share not yet taken into a report can be applied", { reason: "not_open" });
    }
    if ("owner" in actor) {
      await recordOwnerWrite(db, actor.operator.onBehalfOfUserId, actor.operator, "sale.decision_applied", {
        decisionId: decision.id, recipientUserId: share.userId, person: input.person, reportDate: input.reportDate,
      });
    }
    return decision.needsLink && !test;
  });
  if (refreshUnlinked) await syncUnlinkedDecisions(app, now).catch((error: unknown) => {
    app.logger.warn({ decisionId: input.decisionId, err: error instanceof Error ? error.message : String(error) }, "The next claims pass will refresh unlinked decisions after the receipt");
  });
  const [wire] = await decisionWires(app, [input.decisionId]);
  return { decision: wire!, versions: [], savedAt: now.toISOString() };
}

/** The decisions as the door serves them, in the order named. */
async function decisionWires(app: DoorApp, ids: readonly number[]): Promise<AgentSaleDecision[]> {
  if (ids.length === 0) return [];
  const rows = await listSaleDecisions(app.db, { ids });
  return decisionWiresOf(app, ids.map((id) => rows.find((row) => row.id === id)!).filter((row) => row !== undefined));
}

async function decisionWiresOf(app: DoorApp, decisions: readonly SaleDecisionRow[]): Promise<AgentSaleDecision[]> {
  const { db } = app;
  const userIds = decisions.flatMap((one) => [...one.shares.map((share) => share.userId), ...(one.appliedUserId === null ? [] : [one.appliedUserId])]);
  const codes = await listHandinPeopleOfUsers(db, userIds);
  const names = await listHandinNames(db, userIds);
  const pages = await listMatterPageLabels(db);
  const saleIds = decisions.flatMap((one) => (one.transactionId === null ? [] : [one.transactionId]));
  const sales = new Map((await listHandinSalesByIds(db, saleIds)).map((sale) => [sale.transactionId, sale]));
  const fans = await listHandinSaleFans(db, saleIds);
  const held = new Map<number, Array<{ userId: number; reportDate: string }>>();
  for (const report of await listCurrentReportsOfSales(db, saleIds)) {
    for (const line of report.lines) {
      if (line.transactionId === null || !saleIds.includes(line.transactionId) || (line.amountMills <= 0 && (line.claimedMills ?? 0) <= 0 && line.settled === undefined)) continue;
      held.set(line.transactionId, [...(held.get(line.transactionId) ?? []), { userId: report.userId, reportDate: report.reportDate }]);
    }
  }
  const deliveryRows = await listSaleDeliveries(db, { decisionIds: decisions.map((one) => one.id) });
  const byDecision = new Map<number, typeof deliveryRows>();
  for (const row of deliveryRows) {
    const list = byDecision.get(row.decision.id) ?? [];
    list.push(row);
    byDecision.set(row.decision.id, list);
  }
  const heldCodes = await listHandinPeopleOfUsers(db, [...held.values()].flat().map((one) => one.userId));
  const successors = new Map<number, number>();
  for (const one of decisions) if (one.transactionId !== null) successors.set(one.transactionId, Math.max(successors.get(one.transactionId) ?? 0, one.id));
  // «Источник» of a decision that names no one who said it: the owner, when it is his word.
  const ownersWord = new Set<number>();
  for (const one of decisions) if (one.saidBy === null && (await isOwnersWord(db, one))) ownersWord.add(one.id);
  const codeOf = (userId: number) => codes.get(userId)?.code ?? heldCodes.get(userId)?.code ?? null;
  return decisions.map((decision): AgentSaleDecision => {
    const ref = decision.ledgerRef ?? {};
    const sale = decision.transactionId === null ? undefined : sales.get(decision.transactionId);
    const fan = decision.transactionId === null ? undefined : fans.get(decision.transactionId);
    const holders = decision.transactionId === null ? [] : held.get(decision.transactionId) ?? [];
    const deliveries = byDecision.get(decision.id) ?? [];
    let status: AgentSaleDecision["status"];
    let statusWords: string;
    if (decision.state === "cancelled") [status, statusWords] = ["cancelled", `отменено: ${decision.cancelNote ?? ""}`];
    else if (decision.state === "superseded") [status, statusWords] = ["superseded", "заменено новым решением"];
    else if (deliveries.length) {
      const waiting = deliveries.filter((row) => row.state === "pending");
      status = waiting.length ? "open" : deliveries.every((row) => row.state === "declined") ? "declined"
        : deliveries.some((row) => row.state === "applied" && row.shiftId === null) ? "applied" : "held";
      const words = deliveries.map((row) => {
        const person = codeOf(row.recipient) ?? `#${row.recipient}`;
        if (row.state === "pending") return `ждёт отчёта: ${person}`;
        if (row.state === "declined") return `${person}: не моё`;
        return `${row.shiftId === null ? "учтено в отчёте" : "в отчёте, сданном в системе"}: ${person} за ${row.reportDate}`;
      });
      statusWords = holders.length === 0 && waiting.length === deliveries.length ? "открыто, ждёт отчёта" : words.join("; ");
    } else if (decision.appliedAt !== null) {
      status = "applied";
      statusWords = `учтено в отчёте ${decision.appliedUserId === null ? "?" : codeOf(decision.appliedUserId) ?? `#${decision.appliedUserId}`} за ${decision.appliedReportDate ?? "?"}`;
    } else {
      // Held: the reports handed in Hub that hold the sale follow the decision by themselves — when they are the reports
      // of everyone it gives a share to. A person it gives a share to whose report does not hold the sale still waits
      // for it (a post-based report takes it from this list), whoever else's report holds the line.
      const inHub = `в отчёте, сданном в системе: ${holders.map((one) => `${codeOf(one.userId) ?? `#${one.userId}`} за ${one.reportDate}`).join(", ")}`;
      const loginsOf = (userId: number) => codes.get(userId)?.userIds ?? [userId];
      const waiting = decision.shares.filter((share) => !holders.some((one) => loginsOf(share.userId).includes(one.userId)));
      if (holders.length > 0 && waiting.length === 0) [status, statusWords] = ["held", inHub];
      else if (holders.length > 0) [status, statusWords] = ["open", `открыто, ждёт отчёта: ${waiting.map((share) => codeOf(share.userId) ?? `#${share.userId}`).join(", ")}; ${inHub}`];
      else [status, statusWords] = ["open", "открыто, ждёт отчёта"];
    }
    const pageLabel = decision.pageId === null ? (typeof ref.pageLabel === "string" ? ref.pageLabel : null) : pages.labelOf.get(decision.pageId) ?? null;
    return {
      id: decision.id,
      transactionId: decision.transactionId,
      pageLabel,
      fan: fan === undefined
        ? { fanRef: typeof ref.fanRef === "string" ? ref.fanRef : null, name: null, username: null }
        : { fanRef: fan.fanRef, name: fan.name, username: fan.username },
      netMills: sale?.netMills ?? (typeof ref.netMills === "number" ? ref.netMills : null),
      occurredAt: sale?.occurredAt.toISOString() ?? (typeof ref.occurredAt === "string" && !Number.isNaN(Date.parse(ref.occurredAt)) ? new Date(ref.occurredAt).toISOString() : null),
      kind: ledgerKindOf(decision),
      shares: decision.shares.map((share) => ({ person: codeOf(share.userId), name: names.get(share.userId) ?? `#${share.userId}`, percent: share.percent })),
      pot: decision.pot,
      saidBy: decision.saidBy ?? (ownersWord.has(decision.id) ? "владелец" : null),
      saidAt: (decision.saidAt ?? decision.decidedAt).toISOString(),
      sourceLink: decision.sourceLink,
      note: decision.note,
      source: decision.source,
      status,
      statusWords,
      supersededBy: decision.state === "superseded" && decision.transactionId !== null && (successors.get(decision.transactionId) ?? 0) > decision.id
        ? successors.get(decision.transactionId)! : null,
    };
  });
}

/**
 * The decisions as the agent's memory file has them, one bullet each — the information `ledger decision list --md` gave:
 *   - **<fan> / <ref>** (<page>). <the sale, net, when>. <whose>: <why>. Источник: <who>, <when>, <link>. Статус: <…>.
 * Pure.
 */
export function decisionsMarkdown(decisions: readonly AgentSaleDecision[]): string {
  const lines = decisions.map((one) => {
    const fan = [one.fan.name, one.fan.username ?? one.fan.fanRef].filter((part, at, all) => part !== null && all.indexOf(part) === at).join(" / ") || "фан?";
    const what = [
      one.transactionId === null ? "Продажи ещё нет" : `Продажа ${one.transactionId}`,
      one.netMills === null ? null : `нетто ${money(one.netMills)}`,
      one.occurredAt === null ? null : moscowMinute(new Date(one.occurredAt)),
    ].filter((part): part is string => part !== null).join(", ");
    const shares = one.shares.map((share) => `${share.person ?? share.name} ${share.percent}%`).join(", ");
    const whose = one.kind === "owner" ? `Вся продажа — ${one.shares[0]?.person ?? one.shares[0]?.name ?? "?"}`
      : one.kind === "split" ? `Делится: ${shares}`
        : one.kind === "pot" ? `В общак ${one.pot ?? ""}`.trim()
          : one.kind === "off_platform" ? `Мимо платформы, в отчёт: ${shares}`
            : "Не считается никому";
    const note = one.note === null ? "" : `: ${one.note.split(/\s+/u).join(" ").replace(/\.$/u, "")}`;
    const source = [one.saidBy ?? "?", one.saidAt === null ? "?" : moscowDay(new Date(one.saidAt)), ...(one.sourceLink === null ? [] : [one.sourceLink])].join(", ");
    return `- **${fan}** (${one.pageLabel ?? "?"}). ${what}. ${whose}${note}. Источник: ${source}. Статус: ${one.statusWords}. (№${one.id})`;
  });
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}

/** `agentSaleDecisions`: the decisions on the key's pages, every source, the oldest first. */
export async function listSaleDecisionsSaid(app: DoorApp, input: { pageIds: readonly number[]; open: boolean; since?: string | undefined; format: "json" | "md" }, now: Date = new Date()) {
  const rows = (await listSaleDecisions(app.db, {
    ...(input.since !== undefined ? { since: new Date(`${input.since}T00:00:00+03:00`) } : {}),
    ...(input.open ? { open: true } : {}),
    limit: 2000,
  })).filter((one) => {
    if (one.pageId !== null) return input.pageIds.includes(one.pageId);
    return false;
  }).reverse();
  let decisions = await decisionWiresOf(app, rows);
  if (input.open) decisions = decisions.filter((one) => one.status === "open");
  return { decisions, markdown: input.format === "md" ? decisionsMarkdown(decisions) : null, serverNow: now.toISOString() };
}

// ── Questions ────────────────────────────────────────────────────────────────

/** `agentSaleQuestionAsk`: a question about whose a sale is, of the owner or of the chatters. */
export async function askSaleQuestion(
  app: DoorApp,
  actor: DoorActor,
  input: {
    transactionId?: number | undefined; pageLabel?: string | undefined; transactionRef?: string | undefined; fanRef?: string | undefined;
    occurredAt?: string | undefined; netMills?: number | undefined; askedOf: "owner" | "chatters"; who?: string | undefined;
    people: readonly string[]; question: string; note?: string | undefined; askedAt: string;
  },
  now: Date = new Date(),
): Promise<{ question: AgentSaleQuestion; savedAt: string }> {
  const { db } = app;
  const found = await saleOf(db, actor.pageIds, input);
  const test = found.pageId !== null && await isTestPage(db, found.pageId);
  const logins = await listLoginsByPersonCode(db, input.people, test ? "test" : "live");
  const unknown = input.people.filter((code) => (logins.get(code) ?? []).length === 0);
  if (unknown.length > 0) throw new BadRequestError(`No person with the code: ${unknown.join(", ")}`, { reason: "person_unknown" });
  const people = input.people.map((code) => logins.get(code)![0]!);
  const askedAt = instantOf(input.askedAt);
  const owner = input.askedOf === "owner";
  // In the settlements' turn: a question never lands between a decision's read and its write (`lockSaleSettlements`).
  const inserted = await db.transaction(async (tx) => {
    const txDb = tx as unknown as Database;
    await lockSaleSettlements(txDb);
    return insertSaleClaim(txDb, {
      transactionId: found.sale?.transactionId ?? null,
      pageId: found.pageId,
      kind: "question",
      claimantUserId: people[0] ?? null,
      claimantHandinId: null,
      claimantVersion: null,
      statement: null,
      shareWithUserId: null,
      claimantNote: null,
      claimedAt: askedAt,
      sideUserId: people[1] ?? null,
      sideShiftId: null,
      // Asked of the owner: the owner's dispute at once; of the chatters: theirs to settle, no matter.
      state: owner ? "owner" : "asked",
      escalatedAt: owner ? now : null,
      escalatedWhy: owner ? "question" : null,
      question: input.note === undefined ? input.question : `${input.question}\n${input.note}`,
      whoText: input.who ?? null,
      ledgerRef: found.ref,
      askedOf: input.askedOf,
      sourceLink: actor.sourceRef,
      askedByAgentKeyId: actor.agentKeyId,
    }, now);
  });
  if (inserted === null) throw new ConflictError("The question was not written", { reason: "not_written" });
  await runSaleClaims(app, now).catch(() => undefined);
  const [wire] = await questionWires(app, [inserted.id]);
  return { question: wire!, savedAt: now.toISOString() };
}

const OPEN_QUESTION = ["owner", "asked"] as const;

/**
 * An open question of the key's pages closed once (an answer in words, or a close with why): in the settlements' turn
 * (`lockSaleSettlements`, then the question's row), as a decision that answers it closes it, and written only from an
 * open state — a second answer or close, or one after a decision answered it, is 409 `question_closed` and writes
 * nothing.
 */
async function closeQuestionOnce(
  app: DoorApp,
  mayClose: (pageId: number | null) => boolean,
  questionId: number,
  patch: Parameters<typeof updateSaleClaim>[2],
  now: Date,
  operator?: OperatorContext,
): Promise<number> {
  const closed = () => new ConflictError("This question is already closed", { reason: "question_closed" });
  return app.db.transaction(async (tx) => {
    const txDb = tx as unknown as Database;
    await lockSaleSettlements(txDb);
    const question = await findSaleClaim(txDb, questionId, { lock: true });
    if (question === null || (question.kind !== "question" && question.kind !== "imported") || !mayClose(question.pageId)) throw notFound();
    if (!(OPEN_QUESTION as readonly string[]).includes(question.state)) throw closed();
    if (!(await updateSaleClaim(txDb, question.id, { ...patch, state: "decided", closedAt: now }, now, { ifState: OPEN_QUESTION }))) throw closed();
    if (operator) {
      await recordOwnerWrite(txDb, operator.onBehalfOfUserId, operator, "sale.question_closed", { questionId, closeNote: patch.closeNote });
    }
    return question.id;
  });
}

/** `agentSaleQuestionAnswer`: closed with an answer in words (an answer that decides the sale is a decision). */
export async function answerSaleQuestion(app: DoorApp, actor: DoorActor, input: { questionId: number; answer: string }, now: Date = new Date()) {
  const id = await closeQuestionOnce(app, (pageId) => ofKeysPages(actor, pageId), input.questionId, {
    answerText: input.answer, answeredByAgentKeyId: actor.agentKeyId, answerDoor: "telegram", answerRef: actor.sourceRef,
  }, now);
  await runSaleClaims(app, now).catch(() => undefined);
  const [wire] = await questionWires(app, [id]);
  return { question: wire!, savedAt: now.toISOString() };
}

/** `agentSaleQuestionClose`: closed without an answer, with why. */
export async function closeSaleQuestion(app: DoorApp, actor: DoorActor, input: { questionId: number; note: string }, now: Date = new Date()) {
  const id = await closeQuestionOnce(app, (pageId) => ofKeysPages(actor, pageId), input.questionId, { closeNote: input.note }, now);
  await runSaleClaims(app, now).catch(() => undefined);
  const [wire] = await questionWires(app, [id]);
  return { question: wire!, savedAt: now.toISOString() };
}

/**
 * The owner's agent door's close (owner-agent-door.ts `sale.close`): an open question of the live agency — a page's,
 * or one of no page the owner reviews — closed with why, once, as `closeSaleQuestion` closes one (the same guard).
 */
export async function closeSaleQuestionAsOwner(app: DoorApp, input: { questionId: number; note: string }, operator: OperatorContext, now: Date = new Date()) {
  const test = new Set(await listTestPageIds(app.db));
  const id = await closeQuestionOnce(app, (pageId) => pageId === null || !test.has(pageId), input.questionId, { closeNote: input.note }, now, operator);
  await runSaleClaims(app, now).catch(() => undefined);
  const [wire] = await questionWires(app, [id]);
  return { question: wire! };
}

/** Every decision about one sale as the door serves them, oldest first (the owner's agent door's `sale.show`). */
export async function saleDecisionWires(app: DoorApp, transactionId: number): Promise<AgentSaleDecision[]> {
  return decisionWiresOf(app, (await listSaleDecisions(app.db, { transactionIds: [transactionId] })).reverse());
}

/** One decision as the door serves it (after the owner's agent door's write). */
export async function saleDecisionWire(app: DoorApp, decisionId: number): Promise<AgentSaleDecision | null> {
  return (await decisionWires(app, [decisionId]))[0] ?? null;
}

async function questionWires(app: DoorApp, ids: readonly number[]): Promise<AgentSaleQuestion[]> {
  if (ids.length === 0) return [];
  const rows = await listSaleClaims(app.db, { ids: [...ids] });
  return questionWiresOf(app, ids.map((id) => rows.find((row) => row.id === id)).filter((row): row is SaleClaimRow => row !== undefined));
}

async function questionWiresOf(app: DoorApp, questions: readonly SaleClaimRow[]): Promise<AgentSaleQuestion[]> {
  const { db } = app;
  const pages = await listMatterPageLabels(db);
  const saleIds = questions.flatMap((one) => (one.transactionId === null ? [] : [one.transactionId]));
  const sales = new Map((await listHandinSalesByIds(db, saleIds)).map((sale) => [sale.transactionId, sale]));
  const fans = await listHandinSaleFans(db, saleIds);
  return questions.map((question): AgentSaleQuestion => {
    const ref = question.ledgerRef ?? {};
    const sale = question.transactionId === null ? undefined : sales.get(question.transactionId);
    const fan = question.transactionId === null ? undefined : fans.get(question.transactionId);
    const open = question.state === "owner" || question.state === "asked";
    return {
      id: question.id,
      transactionId: question.transactionId,
      pageLabel: question.pageId === null ? (typeof ref.pageLabel === "string" ? ref.pageLabel : null) : pages.labelOf.get(question.pageId) ?? null,
      fan: fan === undefined ? { fanRef: typeof ref.fanRef === "string" ? ref.fanRef : null, name: null, username: null } : { fanRef: fan.fanRef, name: fan.name, username: fan.username },
      netMills: sale?.netMills ?? (typeof ref.netMills === "number" ? ref.netMills : null),
      askedOf: question.askedOf ?? (typeof ref.askedOf === "string" && ref.askedOf === "chatters" ? "chatters" : "owner"),
      who: question.whoText,
      question: question.question ?? "",
      askedAt: question.claimedAt.toISOString(),
      sourceLink: question.sourceLink,
      status: open ? "open" : question.decisionId !== null ? "decided" : question.answerText !== null || typeof ref.answer === "string" ? "answered" : "closed",
      decisionId: question.decisionId,
      answer: question.answerText ?? (typeof ref.answer === "string" ? ref.answer : null),
      ledgerQuestionId: question.ledgerQuestionId,
    };
  });
}

const COVERAGE_REASON_WORDS: Record<SaleBlockerCoverage["reasons"][number], string> = {
  person_not_in_hub: "человека нет в реестре Hub",
  pages_outside_key: "у ключа нет доступа ко всем рабочим страницам человека",
  unlinked_questions_omitted: "есть несвязанные открытые вопросы без страницы — их видит владелец в Workboard",
  truncated: "список обрезан лимитом",
};

/**
 * The open questions as the agent's memory file has them, by whom they wait for — what `ledger question list --md` gave:
 *   ## Ждёт владельца / ## Решают сами чаттеры
 *   - **<fan>** (<page>). Нетто <net>. <question> Договориться: <who>. Спросили: <when>, <link>. (№<id>)
 * When `coverage` is partial, appends an explicit warning so a partial read never masquerades as "no blockers". Pure.
 */
export function questionsMarkdown(questions: readonly AgentSaleQuestion[], coverage?: SaleBlockerCoverage): string {
  const sentence = (text: string) => {
    const one = text.split(/\s+/u).join(" ").trim();
    return one === "" || /[.?!…]$/u.test(one) ? one : `${one}.`;
  };
  const groups: string[] = [];
  for (const [of, title] of [["owner", "Ждёт владельца"], ["chatters", "Решают сами чаттеры"]] as const) {
    const lines = questions.filter((one) => one.askedOf === of && one.status === "open").map((one) => {
      const fan = [one.fan.name, one.fan.username ?? one.fan.fanRef].filter((part, at, all) => part !== null && all.indexOf(part) === at).join(" / ") || "фан?";
      const parts = [`- **${fan}** (${one.pageLabel ?? "?"}).`];
      if (one.netMills !== null) parts.push(`Нетто ${money(one.netMills)}.`);
      // The question, and its note on its own line (`questionTextOf`): each its own sentence, as the ledger's list had them.
      parts.push(...one.question.split(/\n+/u).map(sentence).filter((part) => part !== ""));
      if (one.who !== null) parts.push(sentence(`Договориться: ${one.who}`));
      parts.push(`Спросили: ${[moscowDay(new Date(one.askedAt)), ...(one.sourceLink === null ? [] : [one.sourceLink])].join(", ")}. (№${one.id})`);
      return parts.join(" ");
    });
    if (lines.length > 0) groups.push(`## ${title}\n\n${lines.join("\n")}\n`);
  }
  if (coverage?.state === "partial" && coverage.reasons.length > 0) {
    const words = coverage.reasons.map((reason) => COVERAGE_REASON_WORDS[reason]).join("; ");
    groups.push(`> Покрытие неполное: ${words}.\n`);
  }
  return groups.join("\n");
}

function blockerToAgentQuestion(item: PayoutSaleBlockerItem, fans: ReadonlyMap<number, { fanRef: string | null; name: string | null; username: string | null }>): AgentSaleQuestion {
  const { claim } = item;
  const ref = claim.ledgerRef ?? {};
  const fan = claim.transactionId === null ? undefined : fans.get(claim.transactionId) ?? item.sale?.fan;
  const open = claim.state === "owner" || claim.state === "asked";
  return {
    id: item.id,
    transactionId: item.transactionId,
    pageLabel: item.pageLabel,
    fan: fan === undefined
      ? { fanRef: typeof ref.fanRef === "string" ? ref.fanRef : null, name: null, username: null }
      : { fanRef: fan.fanRef, name: fan.name, username: fan.username },
    netMills: item.netMills,
    askedOf: item.askedOf,
    who: item.who,
    question: item.text,
    askedAt: item.askedAt,
    sourceLink: item.sourceLink,
    status: open ? "open" : claim.decisionId !== null ? "decided" : claim.answerText !== null || typeof ref.answer === "string" ? "answered" : "closed",
    decisionId: claim.decisionId,
    answer: claim.answerText ?? (typeof ref.answer === "string" ? ref.answer : null),
    ledgerQuestionId: claim.ledgerQuestionId,
    kind: item.kind,
    match: item.match,
  };
}

/**
 * `agentSaleQuestions`: the questions on the key's pages (carried over and asked here), the oldest first.
 * When `person` is named, delegates to Hub's one canonical selector (`payoutSaleBlockers`), the same selector
 * Workboard's payout panel uses: all logins and working pages of the person, access and relevance checked before limit.
 */
export async function listSaleQuestionsSaid(
  app: DoorApp,
  input: {
    pageIds: readonly number[];
    realm?: "live" | "test";
    open: boolean;
    format: "json" | "md";
    person?: string | undefined;
    from?: string | undefined;
    to?: string | undefined;
    limit?: number | undefined;
  },
  now: Date = new Date(),
) {
  const realm = input.realm ?? "live";
  const limit = input.limit ?? 2000;
  if (input.person !== undefined) {
    const selected = await payoutSaleBlockers(app, {
      person: input.person,
      from: input.from ?? null,
      to: input.to ?? null,
      pageScope: input.pageIds,
      realm,
      openOnly: input.open,
      requirePerson: true,
      limit,
    }, now);
    const saleIds = selected.items.flatMap((item) => (item.transactionId === null ? [] : [item.transactionId]));
    const fans = await listHandinSaleFans(app.db, saleIds);
    const questions = selected.items.map((item) => blockerToAgentQuestion(item, fans));
    const coverage = {
      state: selected.coverage.state,
      reasons: selected.coverage.reasons.filter((reason): reason is "pages_outside_key" | "unlinked_questions_omitted" | "truncated" => reason !== "person_not_in_hub"),
    };
    return {
      questions,
      markdown: input.format === "md" ? questionsMarkdown(questions, coverage) : null,
      coverage,
      serverNow: now.toISOString(),
    };
  }
  const hasWindow = input.from !== undefined || input.to !== undefined;
  // Access (`pageIds`) and realm are enforced in SQL BEFORE any row limit.
  const rows = (await listSaleClaims(app.db, {
    kinds: ["question", "imported"],
    ...(input.open ? { states: ["owner", "asked"] as const } : {}),
    pageIds: input.pageIds,
    realm,
    limit: hasWindow ? null : limit,
  })).reverse();
  let filtered = rows;
  if (hasWindow) {
    const saleIds = rows.flatMap((one) => (one.transactionId === null ? [] : [one.transactionId]));
    const sales = new Map((await listHandinSalesByIds(app.db, saleIds)).map((sale) => [sale.transactionId, sale]));
    filtered = rows.filter((one) => {
      const day = blockerMoscowDay(one, one.transactionId === null ? undefined : sales.get(one.transactionId));
      return (input.from === undefined || day >= input.from) && (input.to === undefined || day <= input.to);
    }).slice(0, limit);
  }
  const questions = await questionWiresOf(app, filtered);
  return { questions, markdown: input.format === "md" ? questionsMarkdown(questions) : null, serverNow: now.toISOString() };
}
