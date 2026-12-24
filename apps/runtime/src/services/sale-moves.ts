import type { ShiftReportMoveBody, ShiftReportResponse } from "@agency_hub_core/contracts";
import {
  findHandinByShift,
  insertHandinEvent,
  insertHandinVersion,
  insertSaleClaim,
  isOwnerTelegramUser,
  listActiveSaleDecisions,
  listCurrentHandinVersions,
  listCurrentReportsOfSales,
  listHandinColleagues,
  listHandinMarks,
  listHandinNames,
  listHandinPeopleOfUsers,
  listHandinSalesByIds,
  listOpenPotOffers,
  listSaleClaims,
  listSaleDecisions,
  listSaleDeliveries,
  lockSaleSettlements,
  relinkClosedSaleClaims,
  setHandinMark,
  type Database,
  type HandinPerson,
  type HandinSaleRow,
  type HandinVersionLine,
  type SaleDecisionRow,
} from "@agency_hub_core/db";

import type { AppContext } from "../bootstrap.ts";
import { runReportDeadlines } from "../workboard/deadlines.ts";
import { BadRequestError, ConflictError, NotFoundError } from "./errors.ts";
import { reportSums } from "./sale-claim-rules.ts";
import {
  applySaleDecision,
  cancelSaleDecisionApplied,
  countsOrDisputes,
  holdDisputedWithin,
  personSettleBy,
  refreshHomeOf,
  refreshHomeWithin,
  refusePaidDays,
  refuseUnaskedReports,
  runSaleClaims,
  withPaidGuard,
  type SettleBy,
} from "./sale-claims.ts";
import { appealSaleVerdict, arbiterUntilFor, closedByRule, saleArbiterMinutesNow } from "./sale-arbiter.ts";
import { SALE_RULE, validateShares } from "./sale-rule.ts";
import { syncCheckMatters } from "./shift-handin-check.ts";
import { boardFor, type Board } from "./shift-report-board.ts";
import { phaseOf } from "./shift-report-board-view.ts";
import { lineWithWord, requireSeen } from "./shift-report-phases.ts";
import { lockedBoard, readSubject, requireShiftStays, type HandinPersonActor } from "./shift-handins.ts";
import { draftFacts, draftLines, ledgerDayPaid, lineHashOf, writer } from "./shift-report-draft.ts";

/**
 * The sale game's line 1 (PR-H2): the chatters move a sale's shares themselves. One service for a move («Отдать…»,
 * «Поделить…» — a part of one's own share to a colleague), its undo (the author's «Отменить», the colleague's «Не моя»
 * on what came to them), a word on one line of a counted report («Не моя», «В общак»), and «Спор» on a sale.
 *
 * A move is a decision of line 1 (`sale_owner_decisions`: `line` 1, `moved_by_user_id` its author, `replaces_decision_id`
 * the decision it was made over, `ledger_ref.move` who got how many percent): it takes effect at once through the
 * decisions' own path (`applySaleDecision`): the giver's counted report gets a quiet version, the colleague's share lands
 * in their current or next shift. The strict rule (`moveCheck`): grouped by person (every login of one), ONLY the giver's
 * share falls, by exactly what one colleague gains; everyone else's stays. Never over the owner's or the lead's word
 * (line 3, or an older decision of theirs), never while a dispute of the sale waits, never on a paid day (the ledger is
 * asked before the settlements' turn: `paidPolicy: "refuse"`), always bound to the decision the person saw
 * (`expectedDecisionId`). An undo restores what the move replaced, its line too (a verdict of Gengar stays his), or,
 * over the rule, cancels it. Database, and the ledger's payouts read before any lock.
 */

type MovesApp = Pick<AppContext, "db" | "config" | "logger">;

/** A line-1 move's own words, kept with its decision (`ledger_ref.move`): who gave how many percent, and to whom. */
export interface MoveWords {
  fromUserId: number;
  toUserId: number;
  percent: number;
}

/** The move words of a decision; null — not a move (or one recorded before they were kept). Pure. */
export function moveWordsOf(decision: Pick<SaleDecisionRow, "ledgerRef">): MoveWords | null {
  const move = decision.ledgerRef?.move;
  if (move === null || typeof move !== "object") return null;
  const { fromUserId, toUserId, percent } = move as Record<string, unknown>;
  return typeof fromUserId === "number" && typeof toUserId === "number" && typeof percent === "number" ? { fromUserId, toUserId, percent } : null;
}

/**
 * Whether a decision is the owner's (or the lead's) word: line 3; a decision from before the lines — a dispute's, one
 * carried over from the ledger (the owner's word there, owner 2026-12-03), one a signed-in decider made
 * (`decided_by_user_id`), or one recorded «со слов» from the owner's own Telegram message. Read as the people registry
 * stands now.
 */
export async function isOwnersWord(
  db: Database,
  decision: Pick<SaleDecisionRow, "source" | "decidedByUserId" | "saidByTelegramId" | "line">,
): Promise<boolean> {
  if (decision.line !== null) return decision.line === 3;
  if (decision.source === "dispute" || decision.source === "ledger" || decision.decidedByUserId !== null) return true;
  return decision.saidByTelegramId !== null && (await isOwnerTelegramUser(db, decision.saidByTelegramId));
}

/**
 * Whether a sale's dispute is over for good (review 2026-12, e): the owner's (or the lead's) decision stands on it
 * (`isOwnersWord`), or the decider closed a dispute of it «По правилу» (`closedByRule`), whatever decision is active.
 * It blocks three things: a new «Спор» (`openSaleDispute`), Gengar's line (`arbiterUntilFor`) and another person's take
 * (`askShiftReport`). A move and a word on a counted line check the owner's word only: the one the rule left the sale
 * to may still give their share or say «Не моя». `active` — the sale's active decision as the caller read it on `db`
 * (null — none); absent — read here.
 */
export async function saleFinalized(db: Database, transactionId: number, active?: SaleDecisionRow | null): Promise<boolean> {
  const decision = active === undefined ? (await listActiveSaleDecisions(db, [transactionId])).get(transactionId) ?? null : active;
  if (decision !== null && (await isOwnersWord(db, decision))) return true;
  return closedByRule(await listSaleClaims(db, { transactionIds: [transactionId], states: ["decided"], limit: null }));
}

// ── The arithmetic, pure ─────────────────────────────────────────────────────

export interface Share {
  userId: number;
  percent: number;
}

/**
 * Whole percents of a sale's shares in mills (the rule's home names mills): each the whole percent below its part, the
 * ones left over to 100 by the largest remainder (a tie to the lower login). Pure.
 */
export function percentsOfMills(net: number, shares: ReadonlyArray<{ userId: number; mills: number }>): Share[] {
  const size = Math.abs(net);
  const held = shares.filter((share) => share.mills !== 0);
  if (held.length === 0) return [];
  if (size === 0 || held.length === 1) return held.length === 1 ? [{ userId: held[0]!.userId, percent: 100 }] : [];
  const parts = held.map((share) => {
    const exact = (Math.abs(share.mills) * 100) / size;
    return { userId: share.userId, percent: Math.floor(exact), rest: exact - Math.floor(exact) };
  });
  let left = 100 - parts.reduce((sum, part) => sum + part.percent, 0);
  for (const part of [...parts].sort((a, b) => b.rest - a.rest || a.userId - b.userId)) {
    if (left <= 0) break;
    part.percent += 1;
    left -= 1;
  }
  return parts.filter((part) => part.percent > 0).map((part) => ({ userId: part.userId, percent: part.percent }));
}

/**
 * The sale's shares now as a move reads them, by login: the active decision's (a split), else the rule's home. Null —
 * nothing a move may take (the pot's, nobody's, «мимо площадки», a home not computed or held by no shift). Pure.
 */
export function currentSharesOf(sale: Pick<HandinSaleRow, "netMills" | "home">, decision: Pick<SaleDecisionRow, "kind" | "shares"> | undefined): Share[] | null {
  if (decision !== undefined) {
    if (decision.kind !== "split") return null;
    const shares = decision.shares.filter((share) => share.percent > 0);
    return shares.length === 0 ? null : shares.map((share) => ({ userId: share.userId, percent: share.percent }));
  }
  // By the rule: only a sale a shift or a look-in holds (never the pot's, nobody's, the owner's to decide, a PPV that still
  // waits for its sender's shift, one before the rule or not known).
  if (sale.home === null || (sale.home.home !== "shift" && sale.home.home !== "visit")) return null;
  // Only a sale the holders' mills cover whole: $10 of a $40 sale (a part nobody holds) is never 100% of it to give.
  if (sale.home.shares.reduce((sum, share) => sum + share.mills, 0) !== sale.netMills) return null;
  const shares = percentsOfMills(sale.netMills, sale.home.shares);
  return shares.length === 0 ? null : shares;
}

export type MoveRefusal = "not_giver" | "not_own_share";

/**
 * The strict rule of a move: grouped by person (`personOf`, every login of one person the same key), the giver's share
 * falls by `delta` > 0, exactly one other person's grows by exactly `delta`, and every other share stays. The person
 * who gains (`recipient`) and by how much; else why not. Pure.
 */
export function moveCheck(input: {
  current: readonly Share[];
  target: readonly Share[];
  personOf: (userId: number) => string;
  giver: string;
}): { ok: true; delta: number; recipient: string } | { ok: false; reason: MoveRefusal } {
  const byPerson = (shares: readonly Share[]) => {
    const out = new Map<string, number>();
    for (const share of shares) out.set(input.personOf(share.userId), (out.get(input.personOf(share.userId)) ?? 0) + share.percent);
    return out;
  };
  const now = byPerson(input.current);
  const then = byPerson(input.target);
  const delta = (now.get(input.giver) ?? 0) - (then.get(input.giver) ?? 0);
  if (delta <= 0) return { ok: false, reason: "not_giver" };
  const changed = [...new Set([...now.keys(), ...then.keys()])]
    .filter((person) => person !== input.giver && (now.get(person) ?? 0) !== (then.get(person) ?? 0));
  if (changed.length !== 1) return { ok: false, reason: "not_own_share" };
  const recipient = changed[0]!;
  if ((then.get(recipient) ?? 0) - (now.get(recipient) ?? 0) !== delta) return { ok: false, reason: "not_own_share" };
  return { ok: true, delta, recipient };
}

const sameShares = (a: readonly Share[], b: readonly Share[]) => {
  const key = (shares: readonly Share[]) => [...shares].filter((one) => one.percent > 0).sort((x, y) => x.userId - y.userId).map((one) => `${one.userId}:${one.percent}`).join(",");
  return key(a) === key(b);
};

// ── A move ───────────────────────────────────────────────────────────────────

/** Who makes a move: the giver's logins (the person's), the login it is recorded by, the words of the record. */
export interface Mover {
  /** Every login of the giver. */
  userIds: readonly number[];
  /** The login the move is recorded by (`moved_by_user_id`). */
  userId: number;
  /** Their name, kept as who said it. */
  name: string;
  /** The way it is written (a press on the board, an agent's «со слов»). */
  by: SettleBy;
  /** Recorded «со слов»: the message, the key, the sender. */
  said?: { agentKeyId: number; sourceLink: string | null; telegramSenderId: number };
}

const personKeyOf = (people: ReadonlyMap<number, HandinPerson>) => (userId: number) => {
  const person = people.get(userId);
  return person === undefined ? `u${userId}` : `p${person.personId}`;
};

/**
 * What a move would be now, read on `db` (the pool before, the transaction in the turn): the sale and its decision, the
 * shares now and the target checked by the strict rule, the colleague who gains. Throws to refuse; `idempotent` — the
 * very move already stands (a repeat).
 */
async function planMove(
  db: Database,
  input: { transactionId: number; expectedDecisionId: number | null; target: readonly Share[]; mover: Mover; refresh?: { now: Date } },
): Promise<{ sale: HandinSaleRow; active: SaleDecisionRow | undefined; delta: number; recipientUserId: number; idempotent: boolean }> {
  let sale = (await listHandinSalesByIds(db, [input.transactionId]))[0];
  if (sale === undefined) throw new NotFoundError("No such sale");
  const active = (await listActiveSaleDecisions(db, [input.transactionId])).get(input.transactionId);
  // The very move again (a press twice, a slow answer): it stands, nothing new is written.
  if (active !== undefined && active.id !== input.expectedDecisionId && active.line === 1 && active.replacesDecisionId === input.expectedDecisionId
    && active.movedByUserId !== null && input.mover.userIds.includes(active.movedByUserId) && sameShares(active.shares, input.target)) {
    return { sale, active, delta: 0, recipientUserId: moveWordsOf(active)?.toUserId ?? active.shares[0]!.userId, idempotent: true };
  }
  // A sale the mover holds no share of, and whose move is not theirs, says nothing of itself: the same 404 as none.
  const holds = (currentSharesOf(sale, active) ?? []).some((share) => input.mover.userIds.includes(share.userId));
  if (!holds && !(active?.movedByUserId != null && input.mover.userIds.includes(active.movedByUserId))) {
    // A line of the mover's own report whose share went elsewhere meanwhile (the pot, nobody, a colleague): the board they
    // saw is stale. Anyone else's sale: the same 404 as none.
    const ownLine = (await listCurrentReportsOfSales(db, [input.transactionId]))
      .some((report) => input.mover.userIds.includes(report.userId) && report.lines.some((line) => line.transactionId === input.transactionId));
    if (ownLine) throw new ConflictError("Пока вы смотрели, доли изменились", { reason: "stale" });
    throw new NotFoundError("No such sale");
  }
  if ((active?.id ?? null) !== input.expectedDecisionId) {
    throw new ConflictError("The sale has changed: read it again", { reason: "stale" });
  }
  if (active !== undefined && (await isOwnersWord(db, active))) {
    throw new ConflictError("Эту продажу решил владелец: менять её может только он", { reason: "owner_decision" });
  }
  if ((await listSaleClaims(db, { transactionIds: [input.transactionId], states: ["asked", "owner"] })).length > 0) {
    throw new ConflictError("По этой продаже идёт спор: до решения она не меняется", { reason: "disputed" });
  }
  if ((await listOpenPotOffers(db)).some((one) => one.transactionId === input.transactionId)) {
    throw new ConflictError("Эта продажа ждёт решения владельца по общаку", { reason: "pot_offer_open" });
  }
  // Over the rule, the home is read fresh in the turn: a fact since the last pass never lets one give what is not theirs.
  if (active === undefined && input.refresh !== undefined) {
    await refreshHomeWithin(db, sale.occurredAt, input.refresh.now, { deferPots: true });
    sale = (await listHandinSalesByIds(db, [input.transactionId]))[0] ?? sale;
  }
  const current = currentSharesOf(sale, active);
  if (current === null) throw new ConflictError("Эту продажу нельзя отдать: она в общаке или ничья", { reason: "not_movable" });
  const target = [...input.target].sort((a, b) => a.userId - b.userId);
  const people = await listHandinPeopleOfUsers(db, [...current, ...target].map((one) => one.userId).concat(input.mover.userIds));
  const refused = validateShares(target, { net: sale.netMills, personOf: (userId) => people.get(userId)?.personId ?? null });
  if (refused !== null) throw new BadRequestError(`The shares are not valid: ${refused}`, { reason: refused });
  const personOf = personKeyOf(people);
  const checked = moveCheck({ current, target, personOf, giver: personOf(input.mover.userId) });
  if (!checked.ok) {
    throw new ConflictError(checked.reason === "not_giver"
      ? "Отдать можно только свою долю: ваша доля не уменьшается"
      : "Отдать можно только свою долю и только одному коллеге: чужие доли не меняются", { reason: checked.reason });
  }
  const recipientShares = target.filter((one) => personOf(one.userId) === checked.recipient);
  const recipientUserId = recipientShares[0]?.userId;
  if (recipientUserId === undefined) throw new ConflictError("A move names the colleague it gives to", { reason: "not_own_share" });
  // The colleague: of the sale's page, handing shifts in by the board (the share lands in their shift), not left.
  const recipient = people.get(recipientUserId);
  const colleagues = await listHandinColleagues(db, { pageIds: [sale.pageId], exceptUserIds: input.mover.userIds });
  if (!colleagues.some((one) => one.userId === recipientUserId) || recipient?.submitsShiftSince == null || recipient.state === "left") {
    throw new BadRequestError("Отдать можно коллеге этой страницы, который сдаёт смену в системе", { reason: "recipient_unknown" });
  }
  return { sale, active, delta: checked.delta, recipientUserId, idempotent: false };
}

/**
 * A move of line 1 (`mover` gives a part of their own share): planned, then written through the decisions' own path in
 * the settlements' turn — planned again there (the decision named, the shares, the strict rule), never on a paid day.
 */
export async function applyMove(
  app: MovesApp,
  input: {
    transactionId: number; expectedDecisionId: number | null; target: readonly Share[]; mover: Mover;
    /** The caller's own checks in the turn (the agent's door: the question it answers); it throws to refuse. */
    also?: (txDb: Database, info?: { idempotent?: boolean }) => Promise<{ answers?: number | null }>;
  },
  now: Date,
): Promise<{ decisionId: number | null; idempotent: boolean; versions: Array<{ shiftId: number; version: number }> }> {
  const plan = await planMove(app.db, input);
  if (plan.idempotent) {
    // The very move already stands (a press twice, a concurrent twin): the caller's own write still happens, in its turn.
    if (input.also !== undefined) {
      await app.db.transaction(async (tx) => {
        const txDb = tx as unknown as Database;
        await lockSaleSettlements(txDb);
        await input.also!(txDb, { idempotent: true });
      });
    }
    return { decisionId: plan.active?.id ?? null, idempotent: true, versions: [] };
  }
  const target = [...input.target].sort((a, b) => a.userId - b.userId);
  const words: MoveWords = { fromUserId: input.mover.userId, toUserId: plan.recipientUserId, percent: plan.delta };
  const applied = await applySaleDecision(app, {
    transactionId: input.transactionId,
    insert: {
      kind: "split", shares: target, pot: null, outcome: "said", note: null, decidedByUserId: null, decidedAt: now,
      saidBy: input.mover.name, source: "agent", ledgerDecisionId: null, ledgerRef: { move: words }, saidAt: now,
      sourceLink: input.mover.said?.sourceLink ?? null, agentKeyId: input.mover.said?.agentKeyId ?? null,
      saidByTelegramId: input.mover.said?.telegramSenderId ?? null,
      line: 1, movedByUserId: input.mover.userId, replacesDecisionId: input.expectedDecisionId,
    },
    first: async (txDb) => {
      const again = await planMove(txDb, { ...input, refresh: { now } });
      if (again.idempotent || again.recipientUserId !== plan.recipientUserId || again.delta !== plan.delta) {
        throw new ConflictError("The sale has changed: read it again", { reason: "stale" });
      }
      return (await input.also?.(txDb)) ?? {};
    },
    madeFor: (decisionId) => ({ kind: "decision", decisionId: decisionId ?? 0, transactionId: input.transactionId, outcome: "said" }),
    by: input.mover.by,
    paidPolicy: "refuse",
  }, plan.sale, now);
  return { decisionId: applied.decisionId, idempotent: false, versions: applied.versions.map((one) => ({ shiftId: one.shiftId, version: one.version })) };
}

// ── Its undo ─────────────────────────────────────────────────────────────────

/**
 * Who may undo a move now, and how: `author` — its author («Отменить»), while the colleague's share still waits for
 * their shift (no delivery of theirs applied or declined); `recipient` — the colleague it came to («Не моя»). Both only
 * while no dispute of the sale waits. Null — they may not (why: `reason`).
 */
async function undoRefusal(
  db: Database,
  input: { decision: SaleDecisionRow; userIds: readonly number[]; as: "author" | "recipient" },
): Promise<string | null> {
  const { decision } = input;
  if (decision.state !== "active" || decision.line !== 1 || decision.transactionId === null) return "not_move";
  const words = moveWordsOf(decision);
  const people = await listHandinPeopleOfUsers(db, [decision.movedByUserId ?? 0, words?.toUserId ?? 0, ...input.userIds]);
  const loginsOf = (userId: number | null) => (userId === null ? [] : people.get(userId)?.userIds ?? [userId]);
  if (input.as === "author" && (decision.movedByUserId === null || !input.userIds.some((id) => loginsOf(decision.movedByUserId).includes(id)))) return "not_author";
  if (input.as === "recipient" && (words === null || !input.userIds.some((id) => loginsOf(words.toUserId).includes(id)))) return "not_recipient";
  if ((await listSaleClaims(db, { transactionIds: [decision.transactionId], states: ["asked", "owner"] })).length > 0) return "disputed";
  if (input.as === "author") {
    const gainer = words === null ? [] : loginsOf(words.toUserId);
    const deliveries = await listSaleDeliveries(db, { decisionIds: [decision.id] });
    if (deliveries.some((row) => (gainer.length === 0 || gainer.includes(row.recipient)) && !loginsOf(decision.movedByUserId).includes(row.recipient) && row.state !== "pending")) {
      return "delivered";
    }
  }
  return null;
}

const UNDO_WORDS: Record<string, string> = {
  not_move: "Эту долю передавали не чаттеры: отменить нельзя",
  not_author: "Отменить передачу может только тот, кто отдал",
  not_recipient: "Эта продажа пришла не вам",
  disputed: "По этой продаже идёт спор: до решения она не меняется",
  delivered: "Продажа уже в отчёте коллеги: отменить нельзя, остаётся «Спор»",
};

/**
 * A move undone, in the settlements' turn, never on a paid day: over a decision it replaced, that decision is written
 * again as it was — its shares, its line (Gengar's verdict stays his), what it replaced (a chain A → B → C goes back one
 * step), and the questions it closed (its sides, the one it gave nothing too, may still appeal it) — else the move is
 * cancelled and the sale is the rule's again. Nobody else is asked: the owner is not troubled.
 */
export async function undoMove(
  app: MovesApp,
  input: {
    decisionId: number; userIds: readonly number[]; as: "author" | "recipient"; by: SettleBy; note: string;
    /** The caller's own write in the same turn (a late card accepted with it); it throws to refuse. */
    also?: (txDb: Database, info?: { idempotent?: boolean }) => Promise<void>;
  },
  now: Date,
): Promise<void> {
  const check = async (decision: SaleDecisionRow | null, db: Database): Promise<SaleDecisionRow> => {
    if (decision === null) throw new NotFoundError("No such move");
    // The move the person saw was replaced meanwhile: the newer one stays.
    if (decision.state !== "active") throw new ConflictError("Передача уже изменилась: отменить её нельзя", { reason: "stale" });
    const why = await undoRefusal(db, { decision, userIds: input.userIds, as: input.as });
    if (why !== null) throw new ConflictError(UNDO_WORDS[why] ?? why, { reason: why });
    return decision;
  };
  const decision = await check((await listSaleDecisions(app.db, { ids: [input.decisionId] }))[0] ?? null, app.db);
  if (decision.replacesDecisionId === null) {
    await cancelSaleDecisionApplied(app, {
      decisionId: decision.id, note: input.note, by: input.by, check, paidPolicy: "refuse", ...(input.also === undefined ? {} : { also: input.also }),
    }, now);
    return;
  }
  const replaced = (await listSaleDecisions(app.db, { ids: [decision.replacesDecisionId] }))[0];
  if (replaced === undefined || replaced.transactionId !== decision.transactionId) throw new ConflictError("The decision it replaced is gone", { reason: "stale" });
  const sale = (await listHandinSalesByIds(app.db, [decision.transactionId!]))[0];
  await applySaleDecision(app, {
    transactionId: decision.transactionId!,
    insert: {
      // The decision as it was: a verdict restored is never announced again. Its shares come anew now (`decidedAt`): the
      // deliveries it makes land from now and wait their own week before they are stuck.
      kind: replaced.kind, shares: replaced.shares, pot: replaced.pot, outcome: replaced.outcome, note: replaced.note, decidedByUserId: replaced.decidedByUserId,
      decidedAt: now, announcedAt: replaced.announcedAt, saidBy: replaced.saidBy, source: replaced.source, ledgerDecisionId: null, ledgerRef: replaced.ledgerRef, saidAt: replaced.saidAt,
      sourceLink: replaced.sourceLink, agentKeyId: replaced.agentKeyId, saidByTelegramId: replaced.saidByTelegramId,
      line: replaced.line, movedByUserId: replaced.movedByUserId, replacesDecisionId: replaced.replacesDecisionId,
    },
    first: async (txDb) => {
      const active = (await listActiveSaleDecisions(txDb, [decision.transactionId!])).get(decision.transactionId!);
      if (active?.id !== decision.id) throw new ConflictError("The sale has changed: read it again", { reason: "stale" });
      await check(active, txDb);
      await input.also?.(txDb);
      return {};
    },
    // The questions the decision closed are the copy's: the same decision to its people.
    after: async (txDb, decisionId) => {
      await relinkClosedSaleClaims(txDb, { fromDecisionId: replaced.id, toDecisionId: decisionId, at: now });
    },
    madeFor: (decisionId) => ({ kind: "decision", decisionId: decisionId ?? 0, transactionId: decision.transactionId!, outcome: "said" }),
    by: input.by,
    paidPolicy: "refuse",
    // What it replaced stood: written again as it was, never refused by a check of its shares; the giver's line the move
    // settled at $0 takes its share back (asked of the ledger first).
    restoring: true,
  }, sale, now);
}

/** The active line-1 move of a sale that came to one of `userIds` (the move's colleague) and waits for them; null — none. */
export async function receivedMoveOf(db: Database, input: { transactionId: number; userIds: readonly number[] }): Promise<SaleDecisionRow | null> {
  const active = (await listActiveSaleDecisions(db, [input.transactionId])).get(input.transactionId);
  if (active === undefined || active.line !== 1) return null;
  const words = moveWordsOf(active);
  if (words === null) return null;
  const people = await listHandinPeopleOfUsers(db, [words.toUserId]);
  const logins = people.get(words.toUserId)?.userIds ?? [words.toUserId];
  return input.userIds.some((id) => logins.includes(id)) ? active : null;
}

// ── The board's doors ────────────────────────────────────────────────────────

/** The person's name for the record. */
async function nameOf(db: Database, userId: number, fallback: string | null): Promise<string> {
  return fallback ?? (await listHandinNames(db, [userId])).get(userId) ?? `#${userId}`;
}

/**
 * `shiftReportMove`: a move of one's own share (`shares`), or a word on one line of a counted report (`word`: «Не моя»,
 * «В общак»). The fresh board.
 */
export async function moveShiftReportSale(
  app: MovesApp,
  actor: HandinPersonActor,
  input: { shiftId: number; body: ShiftReportMoveBody },
  now: Date = new Date(),
): Promise<ShiftReportResponse> {
  const board = await boardFor(app, actor, input.shiftId, "move");
  await applyBoardMove(app, actor, board, input.body, now);
  await runSaleClaims(app, now).catch((error: unknown) => warn(app, error, "the claims pass after a move"));
  await runReportDeadlines(app, now, { shiftId: board.subject.shift.id });
  return readSubject(app, actor, board.subject, now, { withPost: true });
}

/**
 * A move or a word of the board (`shiftReportMove`'s body) on the person's own board, read by `boardFor`; `also` — the
 * caller's own write in the very turn of the move (a late card of Gengar accepted with it), so neither stands alone.
 */
export async function applyBoardMove(
  app: MovesApp,
  actor: HandinPersonActor,
  board: Board,
  body: ShiftReportMoveBody,
  now: Date,
  also?: (txDb: Database, info?: { idempotent?: boolean }) => Promise<void>,
): Promise<void> {
  const { subject, handin, phase } = board;
  const by = personSettleBy({ door: actor.door, userId: actor.userId });
  if (body.shares !== undefined) {
    await applyMove(app, {
      transactionId: body.transactionId, expectedDecisionId: body.expectedDecisionId, target: body.shares,
      mover: { userIds: subject.userIds, userId: subject.shift.userId, name: await nameOf(app.db, subject.shift.userId, subject.person?.displayName ?? null), by },
      // The phase again in the move's turn (`boardFor` read it before; review 2026-12, R09): never a give once «Сдать
      // смену» closed the draft into the check meanwhile. Then the caller's own write.
      also: async (txDb: Database, info?: { idempotent?: boolean }) => {
        const locked = await lockedBoard(txDb, subject, actor, "move");
        // The very move standing already changed the line itself: a press twice is no other line.
        if (body.expectedLineHash !== undefined && info?.idempotent !== true) {
          const line = phaseOf(locked) === "counted" ? await countedLineOf(txDb, subject.shift.id, body.transactionId)
            : await draftLineOf(txDb, { subject, catalog: board.catalog, handin: locked, transactionId: body.transactionId, now });
          requireLineSeen(subject.shift.id, body.expectedLineHash, line);
        }
        await also?.(txDb, info);
        return {};
      },
    }, now);
    return;
  }
  if (phase !== "counted" || handin === null) {
    throw new ConflictError("«Не моя» и «В общак» в черновике ставятся в строке", { reason: "use_line" });
  }
  await wordOnCounted(app, actor, { shiftId: subject.shift.id, userIds: subject.userIds, personCode: subject.person?.code ?? null, by }, {
    transactionId: body.transactionId, word: body.word!, expectedDecisionId: body.expectedDecisionId, expectedLineHash: body.expectedLineHash,
  }, now, also);
}

/**
 * «Не моя» / «В общак» on one line of a counted report (no «Правка» any more): on a share a colleague's move gave the
 * person, «Не моя» undoes that move (`undoMove`, the colleague's own way back); on the person's share by the rule, a
 * quiet version of the report with that one line said so (their own word: never a reminder of their post), the mark
 * with it (the pot's offer reads it, the owner decides). Never on a paid day, never over a decision or a dispute.
 */
async function wordOnCounted(
  app: MovesApp,
  actor: HandinPersonActor,
  report: { shiftId: number; userIds: readonly number[]; personCode: string | null; by: SettleBy },
  input: { transactionId: number; word: "not_mine" | "pot"; expectedDecisionId: number | null; expectedLineHash: string | undefined },
  now: Date,
  also?: (txDb: Database, info?: { idempotent?: boolean }) => Promise<void>,
): Promise<void> {
  const { db } = app;
  const active = (await listActiveSaleDecisions(db, [input.transactionId])).get(input.transactionId);
  const received = active !== undefined && input.word === "not_mine" ? await receivedMoveOf(db, { transactionId: input.transactionId, userIds: report.userIds }) : null;
  // A sale this report holds no line of and no share came to the person from: the same 404 as none.
  if (received === null && (await countedLineOf(db, report.shiftId, input.transactionId)) === undefined) throw new NotFoundError("This sale is not on your report");
  if ((active?.id ?? null) !== input.expectedDecisionId) throw new ConflictError("The sale has changed: read it again", { reason: "stale" });
  if (active !== undefined) {
    if (received === null) {
      throw new ConflictError("Эта продажа решена: «Отдать…» или «Спор»", { reason: "decided" });
    }
    // The move undone is the one the person saw (`expectedDecisionId`), never one made since.
    if (received.id !== input.expectedDecisionId) throw new ConflictError("The sale has changed: read it again", { reason: "stale" });
    await undoMove(app, {
      decisionId: received.id, userIds: report.userIds, as: "recipient", by: report.by, note: "Не моя: передачу отклонил тот, кому отдали",
      // The shift read again in the settlements' turn (the ledger was asked meanwhile): gone since, nothing is written.
      also: async (txDb: Database, info?: { idempotent?: boolean }) => {
        await requireShiftStays(txDb, report.shiftId);
        requireLineSeen(report.shiftId, input.expectedLineHash, await countedLineOf(txDb, report.shiftId, input.transactionId));
        await also?.(txDb, info);
      },
    }, now);
    return;
  }
  // The person's own report's day, asked before any lock: a paid day is never changed by a word.
  const before = await findHandinByShift(db, report.shiftId);
  if (before === null || before.state !== "submitted") throw new ConflictError("Nothing counted yet", { reason: "phase" });
  // A ledger that cannot say is a refusal too (503 `ledger_unavailable`): a word never lands in a day that may be paid.
  const dayPaid = await ledgerDayPaid(app, { personCode: report.personCode, reportDate: before.reportDate }, { strict: true });
  refusePaidDays(new Map([[report.shiftId, dayPaid]]));
  const sale = (await listHandinSalesByIds(db, [input.transactionId]))[0];
  await db.transaction(async (tx) => {
    const txDb = tx as unknown as Database;
    await lockSaleSettlements(txDb);
    // The shift read again in the turn (the ledger was asked meanwhile): gone since, no word lands in its report.
    await requireShiftStays(txDb, report.shiftId);
    const handin = await findHandinByShift(txDb, report.shiftId, { lock: true });
    if (handin === null || handin.state !== "submitted" || handin.phase !== "counted" && handin.phase !== "draft") {
      throw new ConflictError("The report changed: read it again", { reason: "stale" });
    }
    if ((await listActiveSaleDecisions(txDb, [input.transactionId])).has(input.transactionId)) throw new ConflictError("The sale has changed: read it again", { reason: "stale" });
    if ((await listSaleClaims(txDb, { transactionIds: [input.transactionId], states: ["asked", "owner"] })).length > 0) {
      throw new ConflictError("По этой продаже идёт спор: до решения она не меняется", { reason: "disputed" });
    }
    const current = (await listCurrentHandinVersions(txDb, [handin.id])).get(handin.id);
    const line = current?.lines.find((one) => one.transactionId === input.transactionId);
    requireLineSeen(report.shiftId, input.expectedLineHash, line);
    if (current === undefined || line === undefined || line.amountMills <= 0 || line.disputed || line.settled !== undefined || line.group !== "mine") {
      throw new ConflictError("«Не моя» и «В общак» ставятся только на свою продажу по правилу", { reason: "not_own_line" });
    }
    // The caller's own write, in this turn, before the word is (it reads the line as it stood).
    await also?.(txDb);
    const next = lineWithWord(line, { statement: input.word });
    const lines = current.lines.map((one) => (one.transactionId === input.transactionId ? next : one));
    const sums = reportSums(lines, current.pages.map((page) => page.pageLabel), current.offPlatform);
    const who = writer(actor);
    const version = await insertHandinVersion(txDb, {
      handin, door: actor.door, actorUserId: actor.userId, agentKeyId: null, telegramMessageRef: null, telegramSenderId: null,
      totalMills: sums.totalMills, pages: sums.pages, lines, offPlatform: current.offPlatform, comment: current.comment,
      modelComments: current.modelComments, dayPaid, ruleVersion: SALE_RULE.version, reportDate: handin.reportDate, at: now,
    });
    const mark = (await listHandinMarks(txDb, handin.id)).find((one) => one.transactionId === input.transactionId);
    await setHandinMark(txDb, {
      handinId: handin.id, transactionId: input.transactionId, statement: input.word, shareWithUserId: null, toUserId: null, note: mark?.note ?? line.note,
      byUserId: who.byUserId, byAgentKeyId: who.byAgentKeyId, at: now,
    });
    await insertHandinEvent(txDb, {
      handinId: handin.id, event: "shift_report.line_word", door: who.door, actorUserId: who.byUserId, agentKeyId: null, onBehalfOfUserId: null,
      changes: { version: version.version, transactionId: input.transactionId, word: input.word }, at: now,
    });
  });
  await refreshHomeOf(app, sale?.occurredAt ?? null, now);
  // «В общак»: the owner's matter of the pot opens now, not at the next pass.
  if (input.word === "pot") await syncCheckMatters(app, now).catch((error: unknown) => warn(app, error, "the pot's matter after «В общак»"));
}

/** The line the person's board showed (`lineHashes` of the report's row) against the one there is, in the settlements' turn. */
const requireLineSeen = (shiftId: number, expected: string | undefined, line: HandinVersionLine | undefined) =>
  requireSeen(shiftId, expected, line === undefined ? null : lineHashOf(line), "line_changed");

/** The line of the sale the draft of this shift has now. */
async function draftLineOf(db: Database, input: Pick<Board, "subject" | "catalog" | "handin"> & { transactionId: number; now: Date }): Promise<HandinVersionLine | undefined> {
  const marks = input.handin === null ? [] : await listHandinMarks(db, input.handin.id);
  return draftLines(await draftFacts(db, input.subject, input.handin, input.catalog, input.now, marks), marks).find((one) => one.transactionId === input.transactionId);
}

/** The line of the sale this shift's report holds now (its current version's, a «Рядом» at $0 too). */
async function countedLineOf(db: Database, shiftId: number, transactionId: number): Promise<HandinVersionLine | undefined> {
  const handin = await findHandinByShift(db, shiftId);
  if (handin === null) return undefined;
  return (await listCurrentHandinVersions(db, [handin.id])).get(handin.id)?.lines.find((line) => line.transactionId === transactionId);
}

/**
 * Whether a sale is the person's to say a word of from this board: a line of this shift's report, a share of theirs now,
 * or the move they made. Anything else is the same 404 as a sale that does not exist.
 */
async function saleSeenBy(db: Database, input: { shiftId: number; userIds: readonly number[]; transactionId: number }): Promise<boolean> {
  if ((await countedLineOf(db, input.shiftId, input.transactionId)) !== undefined) return true;
  const sale = (await listHandinSalesByIds(db, [input.transactionId]))[0];
  if (sale === undefined) return false;
  const active = (await listActiveSaleDecisions(db, [input.transactionId])).get(input.transactionId);
  if (active?.movedByUserId != null && input.userIds.includes(active.movedByUserId)) return true;
  return (currentSharesOf(sale, active) ?? []).some((share) => input.userIds.includes(share.userId));
}

/**
 * `shiftReportMoveWithdraw`: the author's «Отменить» of their move — the one the board showed (`expectedDecisionId`;
 * another since is 409 `stale`, the newer move stays). Someone else's move is the same 404 as none. The fresh board.
 */
export async function withdrawShiftReportMove(
  app: MovesApp,
  actor: HandinPersonActor,
  input: { shiftId: number; transactionId: number; expectedDecisionId?: number | null },
  now: Date = new Date(),
): Promise<ShiftReportResponse> {
  const { subject } = await boardFor(app, actor, input.shiftId, "move");
  const active = (await listActiveSaleDecisions(app.db, [input.transactionId])).get(input.transactionId);
  if (active === undefined || active.line !== 1 || active.movedByUserId === null || !subject.userIds.includes(active.movedByUserId)) {
    throw new NotFoundError("No move of this sale to take back");
  }
  if (input.expectedDecisionId != null && active.id !== input.expectedDecisionId) throw new ConflictError("The sale has changed: read it again", { reason: "stale" });
  await undoMove(app, {
    decisionId: active.id, userIds: subject.userIds, as: "author", by: personSettleBy({ door: actor.door, userId: actor.userId }),
    note: "Отменил тот, кто отдал",
    // The phase again in the report's turn (`boardFor` read it before): never once «Сдать смену» closed the draft.
    also: async (txDb) => { await lockedBoard(txDb, subject, actor, "move"); },
  }, now);
  await runSaleClaims(app, now).catch((error: unknown) => warn(app, error, "the claims pass after «Отменить»"));
  await runReportDeadlines(app, now, { shiftId: subject.shift.id });
  return readSubject(app, actor, subject, now, { withPost: true });
}

/**
 * `shiftReportDispute`: «Спор» on a sale of the person's report (`openSaleDispute`): to Gengar's line or to the decider.
 * The fresh board.
 */
export async function disputeShiftReportSale(
  app: MovesApp,
  actor: HandinPersonActor,
  input: { shiftId: number; transactionId: number; note: string | null },
  now: Date = new Date(),
): Promise<ShiftReportResponse> {
  const { subject } = await boardFor(app, actor, input.shiftId, "move");
  const { db } = app;
  const seen = { shiftId: subject.shift.id, userIds: subject.userIds, transactionId: input.transactionId };
  // A sale the person has nothing to do with on this board: the same 404 as none, before the ledger is ever asked.
  if (!(await saleSeenBy(db, seen))) throw new NotFoundError("This sale is not on your report");
  const own = await findHandinByShift(db, subject.shift.id);
  // The person's own day, asked strictly (`withPaidGuard`): a ledger that cannot say refuses, never routes a paid day's
  // dispute to Gengar or the lead.
  const ownPaid = own?.state === "submitted"
    ? (await withPaidGuard(app, [{ shiftId: subject.shift.id, userId: subject.shift.userId, reportDate: own.reportDate }])).get(subject.shift.id) ?? null
    : null;
  await openSaleDispute(app, {
    transactionId: input.transactionId, claimantUserId: subject.shift.userId, userIds: subject.userIds, note: input.note,
    seen: (txDb) => saleSeenBy(txDb, seen), ownPaid, by: personSettleBy({ door: actor.door, userId: actor.userId }),
  }, now);
  await runReportDeadlines(app, now, { shiftId: subject.shift.id });
  return readSubject(app, actor, subject, now, { withPost: true });
}

/**
 * «Спор» on a sale (the board's `shiftReportDispute`, the agent's `agentSaleDisputeOpen`): a claim of the board (origin
 * `move`: no report of the claimant, the other side the one the sale stands with), state `owner`. A dispute of two
 * chatters of the board waits for Gengar first (`arbiterUntilFor`, `arbiter_until`: the decider does not see it until
 * then); anything else is the decider's at once, a paid day's the owner's (`paid`). Nothing moves until the decision (the
 * rule's marks wait for nobody, the reports stay as they are); the ledger hears of it by the claims' trigger and holds
 * both sides' payouts. With no decision on the sale there is nothing for that trigger to tell: every handed-in report
 * that counts the sale says it is disputed instead (`disputedReportsWithin`, a quiet version by `by`), which the ledger
 * holds on. One open dispute a sale: a second press is the same one. A sale whose dispute the decider closed «По
 * правилу» is final (409 `owner_decision`). `seen` — the caller's check that the sale is the claimant's to dispute, again
 * in the turn; `ownPaid` — the ledger's word on the claimant's own report's day (asked strictly); `sourceLink`,
 * `agentKeyId` — the message and the key of a «Спор» «со слов».
 */
export async function openSaleDispute(
  app: MovesApp,
  input: {
    transactionId: number; claimantUserId: number; userIds: readonly number[]; note: string | null;
    seen: (txDb: Database) => Promise<boolean>; ownPaid: boolean | null; by: SettleBy; sourceLink?: string | null; agentKeyId?: number | null;
  },
  now: Date = new Date(),
): Promise<{ claimId: number | null; arbiterUntil: Date | null }> {
  const { db } = app;
  const note = input.note === null || input.note.trim() === "" ? null : input.note.trim();
  // A paid day of a report the sale really counts in (never a «Рядом» at $0 of someone's paid day): the owner decides.
  // Asked strictly (`withPaidGuard`): a ledger that cannot say refuses, never sends a paid day's dispute elsewhere.
  const paid = await withPaidGuard(app, (await listCurrentReportsOfSales(db, [input.transactionId]))
    .filter((report) => report.lines.some((line) => line.transactionId === input.transactionId && countsOrDisputes(line))));
  const dayPaid = input.ownPaid === true || [...paid.values()].some((one) => one === true);
  let homeless: Date | null = null;
  const opened = await db.transaction(async (tx) => {
    const txDb = tx as unknown as Database;
    await lockSaleSettlements(txDb);
    // The setting as it is in the turn: a dispute goes to Gengar only by what stands now.
    const minutes = await saleArbiterMinutesNow({ db: txDb, config: app.config });
    const sale = (await listHandinSalesByIds(txDb, [input.transactionId]))[0];
    if (sale === undefined) throw new NotFoundError("No such sale");
    // Again under the lock: a line of this report, a share of the person's, the move they made; never a page alone.
    if (!(await input.seen(txDb))) throw new NotFoundError("This sale is not on your report");
    // A report that counts the sale and appeared since the ledger was asked: its day is not known — read it again.
    await refuseUnaskedReports(txDb, input.transactionId, paid);
    if (sale.home === null) homeless = sale.occurredAt;
    const active = (await listActiveSaleDecisions(txDb, [input.transactionId])).get(input.transactionId);
    const shares = currentSharesOf(sale, active) ?? [];
    // The owner's word, or «По правилу» of the decider (their final word as a decision of theirs is), whatever decision
    // is active: no new dispute of the sale (review 2026-12, e).
    if (await saleFinalized(txDb, input.transactionId, active ?? null)) {
      throw new ConflictError("Эту продажу решил владелец: решение окончательное", { reason: "owner_decision" });
    }
    if (active?.line === 2) throw new ConflictError("Это решение Генгара: можно отдать свою долю или нажать «Не согласен»", { reason: "verdict" });
    // One «Спор» of a sale: the sale already waits for the decider — the same press again changes nothing, but the
    // reports that count it hold it (a version made since without the hold: review 2026-12, b). Another claim of the sale
    // gone to the decider is no «Спор»: this one is written too, and holds the reports (review 2026-12, 8). A question
    // still asked of someone is no dispute either: this one is the decider's at once (never Gengar's while a question of
    // the sale stands open off his line).
    const open = await listSaleClaims(txDb, { transactionIds: [input.transactionId], states: ["asked", "owner"] });
    const already = open.find((one) => one.origin === "move");
    if (already !== undefined) {
      await holdDisputedWithin(txDb, { transactionId: input.transactionId, claimId: already.id, by: input.by, paid, now });
      return { claimId: already.id, arbiterUntil: already.arbiterUntil };
    }
    const asked = open.some((one) => one.state === "asked");
    // The other side: the move's other person (its author, or the one it came to), else whoever else holds the sale.
    const words = active === undefined ? null : moveWordsOf(active);
    const mine = (userId: number) => input.userIds.includes(userId);
    const other = words !== null
      ? mine(words.toUserId) ? active!.movedByUserId : words.toUserId
      : shares.find((one) => !mine(one.userId))?.userId ?? null;
    const side = other !== null && mine(other) ? null : other;
    const claim = {
      transactionId: input.transactionId, kind: "claim" as const, origin: "move" as const, answer: null,
      escalatedWhy: dayPaid ? "paid" as const : "disagree" as const, claimantUserId: input.claimantUserId, sideUserId: side,
    };
    // Gengar's line only when every other open claim of the sale is his too (`arbiterUntilFor` reads them).
    const arbiterUntil = asked ? null : await arbiterUntilFor(txDb, { minutes, claim, dayPaid, now });
    const inserted = await insertSaleClaim(txDb, {
      ...claim, pageId: sale.pageId, claimantHandinId: null, claimantVersion: null, statement: null, shareWithUserId: null, claimantNote: note,
      claimedAt: now, sideShiftId: null, state: "owner", escalatedAt: now, arbiterUntil,
      sourceLink: input.sourceLink ?? null, askedByAgentKeyId: input.agentKeyId ?? null,
    }, now);
    if (inserted === null) throw new ConflictError("The sale has changed: read it again", { reason: "stale" });
    // No decision stands: the claims' trigger tells the ledger nothing, so the reports that count the sale hold it — a
    // line waiting for the decider at $0 (another's «Не согласен») counts nothing and stays as it is.
    await holdDisputedWithin(txDb, { transactionId: input.transactionId, claimId: inserted.id, by: input.by, paid, now });
    return { claimId: inserted.id, arbiterUntil };
  });
  // A home computed in the turn (`arbiterUntilFor`) kept its pots for after the commit.
  if (homeless !== null) await refreshHomeOf(app, homeless, now);
  await runSaleClaims(app, now).catch((error: unknown) => warn(app, error, "the claims pass after «Спор»"));
  return opened;
}

/**
 * `shiftReportAppeal`: «Не согласен: владельцу» on Gengar's decision of a sale (`appealSaleVerdict`), by either of its
 * sides (the one it gave nothing too); a paid day is 409 `day_paid`. The fresh board.
 */
export async function appealShiftReportSale(
  app: MovesApp,
  actor: HandinPersonActor,
  input: { shiftId: number; transactionId: number; expectedDecisionId?: number | undefined; note: string | null },
  now: Date = new Date(),
): Promise<ShiftReportResponse> {
  const { subject } = await boardFor(app, actor, input.shiftId, "move");
  const seen = { shiftId: subject.shift.id, userIds: subject.userIds, transactionId: input.transactionId };
  await appealSaleVerdict(app, {
    transactionId: input.transactionId, userIds: subject.userIds, expectedDecisionId: input.expectedDecisionId, note: input.note,
    // A sale the person has nothing to do with on this board: the same 404 as none, whatever stands on it.
    seen: (txDb) => saleSeenBy(txDb, seen), notSide: () => new NotFoundError("This sale is not on your report"),
  }, now);
  await runReportDeadlines(app, now, { shiftId: subject.shift.id });
  return readSubject(app, actor, subject, now, { withPost: true });
}

function warn(app: Pick<AppContext, "logger">, error: unknown, what: string) {
  app.logger.warn({ err: error instanceof Error ? error.message : String(error) }, `sale moves: ${what} failed; the next pass will`);
}
