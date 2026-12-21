import {
  OWNER_AGENT_OPERATION_SCHEMAS,
  OWNER_AGENT_REASON_HEADER,
  OWNER_AGENT_REASON_MAX,
  type OWNER_SALE_DISPUTE_OUTCOMES,
  type AdminPersonResponse,
  type OwnerAgentOperation,
  type OwnerAgentPerson,
  type OwnerAgentResult,
} from "@agency_hub_core/contracts";
import {
  findPersonRowByCode,
  findPotByCode,
  findTeamQuestion,
  listActiveSaleDecisions,
  listHandinNames,
  listHandinPeopleOfUsers,
  listHandinSalesByIds,
  listLoginsByPersonCode,
  listPotCatalogModelsAndPages,
  listSaleClaims,
  listSaleDecisions,
  listSaleDeliveries,
  listTestPageIds,
  type Database,
  type SaleClaimRow,
  type SaleDecisionKind,
} from "@agency_hub_core/db";
import { moscowDayOfMs } from "@agency_hub_core/shared";
import type { z } from "zod";

import type { AppContext } from "../bootstrap.ts";
import { principalOfLogin, recordAudit, type AuditContext, type HumanAuthPrincipal, type OwnerAgentPrincipal, type OperatorContext } from "./auth.ts";
import { customFindingsAs, customOrdersBoardAs } from "./custom-orders/board.ts";
import { actOnCustomFindingAs } from "./custom-orders/findings.ts";
import { actOnCustomOrderAs, customOrderAs, type CustomActor } from "./custom-orders/index.ts";
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError, UnauthorizedError } from "./errors.ts";
import { approveLearnPage, readLearnPage, readLearnPages } from "./learn-pages.ts";
import { closeMatterAsOwner, commentMatterAsOwner, readMattersList } from "./matters.ts";
import { acknowledgePaymentReversalAs } from "./payment-reversal-matters.ts";
import { readPersonForOwner, updatePerson } from "./people/index.ts";
import {
  closePot,
  createPot,
  postPotDistribution,
  previewPotDistribution,
  readPotDetail,
  readPotsList,
  recheckPotDecisionTarget,
  reversePotDistribution,
  updatePotService,
  validatePotDecisionTarget,
} from "./pots.ts";
import { decideReversalsAs } from "./reversal-deductions.ts";
import {
  answerPotOfferWithin,
  applySaleDecision,
  cancelSaleDecisionApplied,
  closePotOfferMatter,
  decideSaleDispute,
  linkUnlinkedDecision,
  ownerAgentSettleBy,
  ownerLandInReport,
  potOfferOf,
  readSaleDispute,
  readSaleDisputeOfClaim,
  readUnlinkedDecisions,
} from "./sale-claims.ts";
import { closeSaleQuestionAsOwner, markSaleDecisionTaken, saleDecisionWire, saleDecisionWires } from "./sale-decisions-door.ts";
import { readStoredShiftReport, readStoredShiftReportVersions, readStoredShiftReports } from "./shift-handins.ts";
import { answerQuestion, readTeamSwaps, revokeSwap } from "./team-questions.ts";

/**
 * The owner's agent door (payouts plan 2026-11-24, §1.8, H9): the owner's own agent acting AS the owner, on the
 * owner's word, with a reason on every call. Its key (`act:owner`, 0442) is issued by the server's CLI alone, names the
 * live owner it acts as, and reaches one route, `POST /api/v1/owner-agent/call` (`ownerAgentCall`); every other route
 * refuses it by its kind (auth.ts `OwnerAgentPrincipal`).
 *
 * THIS TABLE is every operation of the door, AND NOTHING ELSE: an operation that is not here is refused (403, deny by
 * default), and `OWNER_AGENT_NEVER` names what is never to be here (tests/owner-agent-door.test.ts: the two never
 * meet). Each row runs the owner's own service with `principalOfLogin(owner)` as the principal and the operator (the
 * key, its name, the owner, the reason) beside it: the history it writes names the key and the owner it acts for
 * (`ownerAgentSettleBy`), the audit names both. A read is a projection of what is stored: no check, no phase moved, no
 * take settled, nothing written but the call's own audit row.
 *
 * Every call, in this order (`callOwnerAgent`): (1) the key is an `act:owner` key of an active owner of the live realm
 * (auth.ts, the route's kind); (2) the reason (`x-hub-owner-reason`, 1 to 500 characters) — else 400 before anything;
 * (3) the operation is on the table — else 403; (4) the call is audited (`owner_agent.call`: op, key, reason) — a
 * failed audit fails the call before it runs; (5) nothing of `OWNER_AGENT_NEVER` anywhere in the arguments — else 403;
 * (6) the arguments by the operation's strict schema — else 400; (7) it runs.
 *
 * Adding a row: its arguments and answer in packages/contracts/src/owner-agent.ts (`OWNER_AGENT_OPERATION_SCHEMAS`), the
 * row here with the console operation it does the same as, its call in tests/owner-agent-door*.integration.test.ts, and
 * its words in docs/agent-doors.md. Part 2 (H10): customs (the board's steps of no money; a finding's answers that pay
 * no order), matters (read; an agent's closed by its writer, any commented), «Обучение» (read, approve), swaps (read,
 * approve, revoke), decisions carried over from the ledger tied to their sale.
 */

/** Who acts and why: the key, its name, the owner it acts as, the owner's reason. Passed beside the owner's principal. */
export interface OwnerAgentOperator extends OperatorContext {
  keyName: string;
}

type Args<K extends OwnerAgentOperation> = z.output<(typeof OWNER_AGENT_OPERATION_SCHEMAS)[K]["args"]>;
type OwnerSaleDisputeOutcome = (typeof OWNER_SALE_DISPUTE_OUTCOMES)[number];
type OwnerApp = AppContext;

interface OwnerAgentRow<K extends OwnerAgentOperation> {
  /** The console's operation (a route key of `routeSchemas`) this one does the same as: what the NEVER test reads. */
  console: string;
  /** One line for `hub owner ops`. */
  summary: string;
  run(app: OwnerApp, owner: HumanAuthPrincipal, operator: OwnerAgentOperator, args: Args<K>, now: Date): Promise<OwnerAgentResult<K>>;
}

/**
 * What the door never has (§1.8 «Чего у двери нет», H9 «Никогда»): no console operation of these families and no field
 * of these in an operation's arguments. Keys, passwords, sessions, devices, invitations; erasure and deletion, the page
 * browser, sends and broadcasts; pay terms, where people are paid, transfers, prices, discounts; configs, prompts, the
 * pace, the master switches; signing for a chatter, the test wall; people's rights, logins, role, the owner's Telegram;
 * a person's proposals (their stored change may carry any of it); a custom's payment, its undoing, the owner's word on
 * it, its cancel (which gives its sales back) and its price.
 *
 * `fields` and `steps` are also read off every call's arguments, at any depth, before the operation's own schema
 * (`ownerAgentNeverIn`, H10): a key named so — written in any case, with or without `_` — or a step (`action`) named so is
 * 403 with nothing run but the call's audit row, whatever the operation.
 */
export const OWNER_AGENT_NEVER = {
  operations: [
    /agentKey/i, /password/i, /session/i, /device/i, /invite/i, /accountLink/i, /signin/i, /sso/i,
    /erasure/i, /erase/i, /delete/i, /remove/i, /pageBrowser/i, /send/i, /outreach/i, /massMessage/i, /peopleMessage/i,
    /payTerm/i, /payout/i, /accountPay/i, /price/i, /discount/i, /transfer/i, /ledger/i,
    /config/i, /prompt/i, /persona/i, /pace/i, /switch/i,
    /sandbox/i, /submit/i, /confirm/i, /proposal/i, /rights/i,
  ],
  fields: [
    "rights", "logins", "agentKeys", "role", "telegram", "payTerms", "payoutDetails", "invite", "password",
    "priceMills", "price", "payment", "unpay", "paidWord", "paid_word", "leadModelSlugs", "capabilities", "proposal", "proposals",
  ],
  /** The steps (`action`) of no operation of the door: a custom's payment, its undoing, the owner's word on it, its cancel. */
  steps: ["payment", "unpay", "paid_word", "cancel"],
} as const;

/** Whether a name (an operation of the door, or the console operation it maps to) is of what the door never has. */
export function ownerAgentNever(name: string): boolean {
  return OWNER_AGENT_NEVER.operations.some((pattern) => pattern.test(name));
}

/** A name as `OWNER_AGENT_NEVER` compares it: lower case, letters and digits alone (`paid_word` is `paidWord`). */
const neverName = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, "");
const NEVER_FIELDS: ReadonlySet<string> = new Set(OWNER_AGENT_NEVER.fields.map(neverName));
const NEVER_STEPS: ReadonlySet<string> = new Set(OWNER_AGENT_NEVER.steps.map(neverName));
/** Deeper than any operation's arguments: what nests further is refused as it is. */
const NEVER_DEPTH = 12;

/**
 * The first thing of `OWNER_AGENT_NEVER` in a call's arguments, at any depth: a key of its `fields`, or a step (`action`)
 * of its `steps`; null — none. Arguments nested deeper than any operation's are named as such.
 */
export function ownerAgentNeverIn(args: unknown, depth = 0): string | null {
  if (args === null || typeof args !== "object") return null;
  if (depth > NEVER_DEPTH) return "(nested too deep)";
  if (Array.isArray(args)) {
    for (const item of args) {
      const found = ownerAgentNeverIn(item, depth + 1);
      if (found !== null) return found;
    }
    return null;
  }
  for (const [key, value] of Object.entries(args)) {
    if (NEVER_FIELDS.has(neverName(key))) return key;
    if (neverName(key) === "action" && typeof value === "string" && NEVER_STEPS.has(neverName(value))) return `action: ${value}`;
    const found = ownerAgentNeverIn(value, depth + 1);
    if (found !== null) return found;
  }
  return null;
}

const notFound = () => new NotFoundError("Not found");

async function livePageCheck(db: Database): Promise<(pageId: number | null) => boolean> {
  const test = new Set(await listTestPageIds(db));
  return (pageId) => pageId === null || !test.has(pageId);
}

/** A sale of the live agency, or 404 (one of the test realm answers as one that does not exist). */
async function liveSale(app: OwnerApp, transactionId: number) {
  const sale = (await listHandinSalesByIds(app.db, [transactionId]))[0];
  const live = await livePageCheck(app.db);
  if (sale === undefined || !live(sale.pageId)) throw notFound();
  return sale;
}

/** The door's decision kinds in Hub's words, and the shares checked as the ledger kept them. */
function decisionOf(kind: Args<"sale.decide">["kind"], shares: ReadonlyArray<{ person: string; percent: number }>): SaleDecisionKind {
  const refuse = (message: string) => new BadRequestError(message, { reason: "bad_decision" });
  if (kind === "exclude") {
    if (shares.length > 0) throw refuse("«Не считается никому» has no shares");
    return "nobody";
  }
  if (kind === "pot") {
    if (shares.length > 0) throw refuse("A pot's decision has no shares: the pot shares it");
    return "pot";
  }
  if (new Set(shares.map((share) => share.person)).size !== shares.length) throw refuse("A person is in the shares twice");
  if (shares.reduce((sum, share) => sum + share.percent, 0) !== 100) throw refuse("The shares make 100%");
  if (kind === "owner" && shares.length !== 1) throw refuse("owner: one share of 100%");
  if (kind === "split" && shares.length < 2) throw refuse("split: two shares or more; a sale of one person is owner");
  return "split";
}

/**
 * The people the shares name: each a live person with a login — by the login of theirs among `prefer` (a dispute's
 * sides: a person of two logins is a side by one of them), else their first.
 */
async function shareLogins(db: Database, shares: ReadonlyArray<{ person: string; percent: number }>, prefer: readonly number[] = []) {
  const logins = await listLoginsByPersonCode(db, shares.map((share) => share.person));
  const unknown: string[] = [];
  for (const share of shares) {
    const row = await findPersonRowByCode(db, share.person);
    if (row === null || row.isTest || (logins.get(share.person) ?? []).length === 0) unknown.push(share.person);
  }
  if (unknown.length > 0) throw new BadRequestError(`No person with the code: ${unknown.join(", ")}`, { reason: "person_unknown" });
  return shares.map((share) => {
    const own = logins.get(share.person)!;
    return { userId: own.find((userId) => prefer.includes(userId)) ?? own[0]!, percent: share.percent };
  });
}

/**
 * A claim of the live agency, or 404: by the realm's own conditions on the claim (its page, and every login it names —
 * one of no page and no sale is the owner's review, and a test person's is not), its sale's too.
 */
async function liveClaim(app: OwnerApp, claimId: number) {
  const claim = (await listSaleClaims(app.db, { ids: [claimId], realm: "live" }))[0];
  if (claim === undefined) throw notFound();
  if (claim.transactionId !== null) await liveSale(app, claim.transactionId);
  return claim;
}

/** How the door names the people of a sale: a person's code, `#<login id>` for a login no person holds. */
async function personNamer(db: Database, userIds: readonly number[]) {
  const people = await listHandinPeopleOfUsers(db, [...new Set(userIds)]);
  return (userId: number) => people.get(userId)?.code ?? `#${userId}`;
}

/** The claims of a sale as the door shows them, oldest first, their people by code (or the login's name). */
async function claimItemsOf(db: Database, claims: readonly SaleClaimRow[]) {
  const userIds = claims.flatMap((claim) => [claim.claimantUserId, claim.sideUserId]).filter((id): id is number => id !== null);
  const people = await listHandinPeopleOfUsers(db, userIds);
  const names = await listHandinNames(db, userIds);
  const who = (userId: number | null) => (userId === null ? null : people.get(userId)?.code ?? names.get(userId) ?? `#${userId}`);
  return claims.map((claim) => ({
    id: claim.id,
    kind: claim.kind,
    state: claim.state,
    claimant: who(claim.claimantUserId),
    side: who(claim.sideUserId),
    statement: claim.statement,
    question: claim.question,
    claimedAt: claim.claimedAt.toISOString(),
    decisionId: claim.decisionId,
    closedAt: claim.closedAt?.toISOString() ?? null,
  }));
}

/** The holder's open «в общак» on a sale as the door shows it; null — none. */
async function potOfferItem(db: Database, transactionId: number) {
  const offer = await potOfferOf(db, transactionId);
  if (offer === null) return null;
  const person = await personNamer(db, [offer.userId]);
  const names = await listHandinNames(db, [offer.userId]);
  return { person: person(offer.userId), name: names.get(offer.userId) ?? `#${offer.userId}`, note: offer.note };
}

/** The window of a sale's dispute (or of a question that names no sale) as Workboard reads it, for the door. */
async function disputeWindowOf(app: OwnerApp, owner: HumanAuthPrincipal, claim: SaleClaimRow | null, transactionId: number | null, now: Date) {
  return transactionId !== null ? readSaleDispute(app, owner, transactionId, now) : readSaleDisputeOfClaim(app, owner, claim!.id, now);
}

/** A person as the door reads them: a white list, field by field (never pay terms, payout details, keys, proposals). */
function ownerAgentPersonOf(detail: AdminPersonResponse): OwnerAgentPerson {
  const { person } = detail;
  return {
    code: person.code,
    displayName: person.displayName,
    kind: person.kind,
    role: person.role,
    state: person.state,
    leftOn: person.leftOn,
    telegram: person.telegram,
    logins: person.logins,
    workingPages: person.workingPages,
    schedule: person.schedule,
    pageSchedules: person.pageSchedules,
    scheduleSlots: detail.scheduleSlots,
    leaves: detail.leaves,
    rights: person.rights,
    onboarding: person.onboarding,
    note: person.note,
    start: detail.start,
    updatedAt: person.updatedAt,
  };
}

const auditOf = (operator: OwnerAgentOperator): AuditContext => ({
  source: "owner_agent", actorUserId: operator.onBehalfOfUserId, actorAgentKeyId: operator.agentKeyId,
});

/** How an object's history (`object_events`) names a write of the door: the key, the owner on whose behalf, door api. */
const actorOf = (operator: OwnerAgentOperator): CustomActor & { door: "api" } => ({
  door: "api", agentKeyId: operator.agentKeyId, onBehalfOfUserId: operator.onBehalfOfUserId,
});

/** A swap question of the live realm, or 404; a question of another kind is not a swap's operation (409). */
async function swapQuestion(app: OwnerApp, questionId: number) {
  const row = await findTeamQuestion(app.db, questionId);
  const live = await livePageCheck(app.db);
  if (row === null || !live(row.pageId)) throw new NotFoundError("No such question");
  if (row.kind !== "swap" || row.swap === null) throw new ConflictError("The question is not a swap's", { reason: "not_swap" });
  return row;
}

/** A pot of the live realm by its code, or 404 (a test pot answers as one that does not exist). */
async function livePotByCode(db: Database, code: string) {
  const pot = await findPotByCode(db, code);
  if (pot === null || pot.isTest) throw new NotFoundError("Общак не найден");
  return pot;
}

/** Resolves a live model slug and its page labels to numeric ids (404 on unknown model, 400 on page not in model). */
async function resolveLiveModelPages(db: Database, modelSlug: string, pageLabels: readonly string[]) {
  const catalog = await listPotCatalogModelsAndPages(db, "live");
  const model = catalog.find((item) => item.modelSlug === modelSlug);
  if (model === undefined) throw new NotFoundError(`Модель «${modelSlug}» не найдена`);
  const pageByLabel = new Map(model.pages.map((page) => [page.label, page.id]));
  const pageIds: number[] = [];
  for (const label of pageLabels) {
    const id = pageByLabel.get(label);
    if (id === undefined) {
      throw new BadRequestError(`Страница «${label}» не принадлежит модели «${modelSlug}»`, { reason: "page_not_in_model" });
    }
    if (!pageIds.includes(id)) pageIds.push(id);
  }
  return { modelId: model.modelId, pageIds };
}

export const OWNER_AGENT_OPERATIONS: { [K in OwnerAgentOperation]: OwnerAgentRow<K> } = {
  // ── Отчёты смен: what is stored, read as it is ──
  "shiftReport.list": {
    console: "shiftReportsList",
    summary: "A person's shifts of a window (at most 62 Moscow days) with their stored reports: state, version, total.",
    run: (app, _owner, _operator, args) => readStoredShiftReports(app, args),
  },
  "shiftReport.show": {
    console: "shiftReport",
    summary: "A shift's stored report whole: the newest version, or the one named; never a draft, nothing recomputed.",
    run: (app, _owner, _operator, args) => readStoredShiftReport(app, args),
  },
  "shiftReport.versions": {
    console: "shiftReport",
    summary: "A shift's stored versions, newest first: who handed each in, its total, why the system made it.",
    run: (app, _owner, _operator, args) => readStoredShiftReportVersions(app, args),
  },

  // ── Продажа ──
  "sale.show": {
    console: "saleDispute",
    summary: "A sale: whose it is by the rule, every decision and every claim or question about it, an open dispute or not.",
    run: async (app, _owner, _operator, args) => {
      const sale = await liveSale(app, args.transactionId);
      const claims = (await listSaleClaims(app.db, { transactionIds: [sale.transactionId] })).reverse();
      const userIds = (sale.home?.shares ?? []).map((share) => share.userId);
      const people = await listHandinPeopleOfUsers(app.db, userIds);
      const names = await listHandinNames(app.db, userIds);
      const who = (userId: number) => people.get(userId)?.code ?? names.get(userId) ?? `#${userId}`;
      const potOffer = await potOfferItem(app.db, sale.transactionId);
      return {
        sale: {
          transactionId: sale.transactionId,
          pageLabel: sale.pageLabel,
          platform: sale.platform,
          kind: sale.kind,
          occurredAt: sale.occurredAt.toISOString(),
          netMills: sale.netMills,
          fan: sale.fan,
          home: sale.home === null ? null : {
            home: sale.home.home,
            reason: sale.home.reason,
            pot: sale.home.pot,
            shares: sale.home.shares.map((share) => ({ person: who(share.userId), mills: share.mills })),
          },
        },
        decisions: await saleDecisionWires(app, sale.transactionId),
        claims: await claimItemsOf(app.db, claims),
        potOffer,
        openDispute: potOffer !== null || claims.some((claim) => claim.state === "owner" || claim.state === "asked"),
      };
    },
  },
  "sale.decide": {
    console: "saleDisputeDecide",
    summary: "Decide whose a known sale is (owner, split, exclude, pot) as the owner, with why. A sale with an open dispute or"
      + " offer of the pot: answer it by sale.dispute, or decide over it with overDispute (else 409). A sale with an active"
      + " decision: name it in supersedes.",
    run: async (app, _owner, operator, args, now) => {
      const sale = await liveSale(app, args.transactionId);
      const kind = decisionOf(args.kind, args.shares);
      const shares = kind === "split" ? await shareLogins(app.db, args.shares) : [];
      const transactionId = sale.transactionId;
      const by = ownerAgentSettleBy(operator);
      // What it may decide: read in the decision's own transaction, in the settlements' turn — and once before the
      // ledger is asked, so a refusal costs no call.
      const refusals = async (db: Database) => {
        if (!args.overDispute) {
          const open = await listSaleClaims(db, { transactionIds: [transactionId], states: ["owner", "asked"] });
          if (open.length > 0) {
            throw new ConflictError("У продажи открытый спор: прочитайте его (hub owner sale dispute-show) и решите кнопкой окна"
              + " (hub owner sale dispute) или решением владельца поверх спора (hub owner sale decide … --over-dispute)", { reason: "open_dispute" });
          }
          if (await potOfferOf(db, transactionId) !== null) {
            throw new ConflictError("Продажу держатель отдал в общак и она ждёт владельца: ответьте (hub owner sale dispute --outcome"
              + " pot|return|nobody) или решите поверх (hub owner sale decide … --over-dispute)", { reason: "pot_offer_open" });
          }
        }
        const active = (await listActiveSaleDecisions(db, [transactionId])).get(transactionId) ?? null;
        if (active !== null && args.supersedes !== active.id) {
          throw new ConflictError(`The sale has an active decision ${active.id}: name it in supersedes`, { reason: "decision_exists" });
        }
        if (active === null && args.supersedes !== undefined) {
          throw new ConflictError("The decision it replaces is not active", { reason: "not_active" });
        }
      };
      await refusals(app.db);
      // A pot's: the agents' door's own check (sale-decisions-door.ts), before any transaction — before `pots_from` it
      // asks the ledger for the pot's slug. A Workboard pot that covers the sale's page and day, else 409 `pot_not_covered`.
      const potInput = { pageId: sale.pageId, pageLabel: sale.pageLabel, day: moscowDayOfMs(sale.occurredAt.getTime()), isTest: false };
      const target = kind !== "pot" ? null : await validatePotDecisionTarget(app, {
        ...potInput,
        requestedPot: args.pot ?? null,
        fallbackHomePot: sale.home?.pot ?? null,
        fallbackReason: sale.home?.reason ?? null,
      });
      let answeredOffer = false;
      const applied = await applySaleDecision(app, {
        transactionId,
        insert: {
          kind, shares, pot: target?.potCode ?? null, outcome: "said", note: args.note, decidedByUserId: operator.onBehalfOfUserId, decidedAt: now,
          saidBy: null, source: "agent", ledgerDecisionId: null, ledgerRef: null, agentKeyId: operator.agentKeyId,
          // The owner's own word through his agent: line 3 (the sale game).
          line: 3,
        },
        first: async (txDb) => {
          await refusals(txDb);
          if (target !== null) await recheckPotDecisionTarget(txDb, potInput, target);
          // Over an open offer of the pot: the holder's word follows the decision. The sale's open claims and questions
          // are decided with it by the write itself; its own active decision is superseded by the write too.
          if (args.overDispute) answeredOffer = await answerPotOfferWithin(txDb, { transactionId, kind, by, at: now });
          return {};
        },
        madeFor: (decisionId) => ({ kind: "decision", decisionId: decisionId ?? 0, transactionId, outcome: "said" }),
        by,
      }, sale, now);
      if (answeredOffer) await closePotOfferMatter(app, transactionId, now);
      const decision = applied.decisionId === null ? null : await saleDecisionWire(app, applied.decisionId);
      if (decision === null) throw new ConflictError("The decision was not written", { reason: "not_written" });
      return { decision, versions: applied.versions.map((one) => ({ shiftId: one.shiftId, version: one.version })) };
    },
  },
  "sale.dispute.show": {
    console: "saleDispute",
    summary: "An open dispute of a sale (or one claim's, or a question of no sale) as Workboard's window reads it: the sides by"
      + " person, what each said and counts, the answers sale.dispute takes now, an offer of the pot, the active decision, the reports.",
    run: async (app, owner, _operator, args, now) => {
      const claim = args.claimId === undefined ? null : await liveClaim(app, args.claimId);
      const transactionId = claim === null ? (await liveSale(app, args.transactionId!)).transactionId : claim.transactionId;
      const window = await disputeWindowOf(app, owner, claim, transactionId, now);
      const person = await personNamer(app.db, [
        ...window.parties.map((party) => party.userId),
        ...(window.home?.shares.map((share) => share.userId) ?? []),
        ...window.reports.map((report) => report.userId),
        ...(window.potOffer == null ? [] : [window.potOffer.userId]),
      ]);
      // People by person: a person of two logins is one side, given once, and never split between their own logins.
      const outcomes = new Map<string, { outcome: OwnerSaleDisputeOutcome; label: string; shares: Array<{ person: string; percent: number }>; gives: Array<{ person: string; mills: number }> }>();
      for (const one of window.outcomes) {
        if (one.outcome === "first" || one.outcome === "second" || one.outcome === "half") continue;
        const people = one.shares.map((share) => person(share.userId));
        if (new Set(people).size !== people.length) continue;
        const key = `${one.outcome}:${[...people].sort().join("+")}`;
        if (outcomes.has(key)) continue;
        const gives = new Map<string, number>();
        for (const give of one.gives) gives.set(person(give.userId), (gives.get(person(give.userId)) ?? 0) + give.mills);
        outcomes.set(key, {
          outcome: one.outcome, label: one.label,
          shares: one.shares.map((share) => ({ person: person(share.userId), percent: share.percent })),
          gives: [...gives].map(([who, mills]) => ({ person: who, mills })),
        });
      }
      const claims = transactionId !== null
        ? (await listSaleClaims(app.db, { transactionIds: [transactionId] })).reverse()
        : [claim!];
      const active = transactionId === null ? undefined : (await listActiveSaleDecisions(app.db, [transactionId])).get(transactionId);
      return {
        sale: window.sale,
        home: window.home === null ? null : { ...window.home, shares: window.home.shares.map((share) => ({ person: person(share.userId), name: share.name, mills: share.mills })) },
        sides: [...new Set(window.parties.map((party) => person(party.userId)))],
        parties: window.parties.map(({ role: _role, ...party }) => ({ ...party, person: person(party.userId) })),
        claims: await claimItemsOf(app.db, claims),
        cards: window.cards,
        facts: window.facts,
        outcomes: [...outcomes.values()],
        potOffer: window.potOffer == null ? null : { person: person(window.potOffer.userId), name: window.potOffer.name, note: window.potOffer.note },
        decision: active === undefined ? null : await saleDecisionWire(app, active.id),
        reports: window.reports.map((report) => ({ person: person(report.userId), name: report.name, shiftId: report.shiftId, reportDate: report.reportDate })),
      };
    },
  },
  "sale.dispute": {
    console: "saleDisputeDecide",
    summary: "Decide an open dispute of a sale (or one claim's, or a question carried over from the ledger) as Workboard's"
      + " dispute window does: give or split by the people of its sides named, nobody, rule, pot, dismiss, return; with why.",
    run: async (app, owner, operator, args, now) => {
      // A claim of a sale: its sale's dispute, decided while that claim is open (`ofClaim`); a question of no sale, by itself.
      const claim = args.claimId === undefined ? null : await liveClaim(app, args.claimId);
      const transactionId = claim === null ? (await liveSale(app, args.transactionId!)).transactionId : claim.transactionId;
      const named = transactionId === null ? { claimId: claim!.id } : { transactionId, ...(claim === null ? {} : { ofClaim: claim.id }) };
      // The window as Workboard reads it before a press: its sides are what the press names (`seenSides`), and the
      // people the shares name are sides by their login among them. Compared by person: a person of two logins is one.
      const window = await disputeWindowOf(app, owner, claim, transactionId, now);
      const sides = window.parties.map((party) => party.userId);
      const person = await personNamer(app.db, sides);
      const current = [...new Set(sides.map(person))].sort();
      if (args.sides !== undefined) {
        const seen = [...new Set(args.sides)].sort();
        if (seen.length !== current.length || seen.some((code, index) => code !== current[index])) {
          throw new ConflictError(`The dispute's sides changed: now ${current.join(", ") || "none"}; read it again`, { reason: "sides_changed" });
        }
      }
      // The window's buttons: give — one side whole, split — two sides in halves. Anyone else or other shares is the
      // owner's decision over the dispute (sale.decide with overDispute), never a press that names them.
      if (args.outcome === "give" && (args.shares.length !== 1 || args.shares[0]!.percent !== 100)) {
        throw new BadRequestError("give names one side whole (--share <code>); other shares: sale.decide --over-dispute", { reason: "bad_decision" });
      }
      if (args.outcome === "split" && (args.shares.length !== 2 || args.shares.some((share) => share.percent !== 50) || args.shares[0]!.person === args.shares[1]!.person)) {
        throw new BadRequestError("split names two sides in halves (--share <a>:50 --share <b>:50); other shares: sale.decide --over-dispute", { reason: "bad_decision" });
      }
      const strangers = args.shares.map((share) => share.person).filter((code) => !current.includes(code));
      if (strangers.length > 0) {
        throw new ConflictError(`Not a side of the dispute: ${strangers.join(", ")} (its sides: ${current.join(", ") || "none"}). To give the sale`
          + " to anyone else: sale.decide --over-dispute", { reason: "not_a_side" });
      }
      const shares = args.shares.length === 0 ? undefined : await shareLogins(app.db, args.shares, sides);
      // An answer that writes a decision names the active one (none: null); «rule» and «dismiss» write none: checked only when named.
      const supersedes = args.supersedes ?? (args.outcome === "rule" || args.outcome === "dismiss" ? undefined : null);
      const decided = await decideSaleDispute(app, owner, {
        ...named, outcome: args.outcome, note: args.note, shares, seenSides: sides, pot: args.pot, supersedes,
      }, now, operator);
      const decision = decided.decisionId === null ? null : await saleDecisionWire(app, decided.decisionId);
      return { decided: decided.decided, decision, versions: decided.versions };
    },
  },
  "sale.applied": {
    console: "agentSaleDecisionApplied",
    summary: "Record the report date for one recipient of an active decision.",
    run: async (app, _owner, operator, args, now) => {
      const { decision, versions } = await markSaleDecisionTaken(app, { owner: true, operator }, args, now);
      return { decision, versions };
    },
  },
  "sale.cancel": {
    console: "saleDisputeDecide",
    summary: "Cancel an active decision, with why: the reports it settled get a new version with what rules now.",
    run: async (app, _owner, operator, args, now) => {
      const live = await livePageCheck(app.db);
      const cancelled = await cancelSaleDecisionApplied(app, {
        decisionId: args.decisionId,
        note: args.note,
        check: async (decision) => {
          if (decision === null || !live(decision.pageId)) throw notFound();
          // Gengar's verdict is never cancelled: its dispute, the move it replaced and an appeal against it would stand on
          // nothing (review 2026-12, B-6). The owner decides over it.
          if (decision.line === 2) {
            throw new ConflictError(`Решение ${decision.id}: решение Генгара не отменяется. Решите поверх него (hub owner sale decide …`
              + ` --supersedes ${decision.id}, при открытой апелляции: hub owner sale dispute)`, { reason: "verdict" });
          }
          return decision;
        },
        by: ownerAgentSettleBy(operator),
      }, now);
      const decision = await saleDecisionWire(app, args.decisionId);
      if (decision === null) throw notFound();
      return { decision, versions: cancelled.versions.map((one) => ({ shiftId: one.shiftId, version: one.version })) };
    },
  },
  "sale.close": {
    console: "saleDisputeDecide",
    summary: "Close an open sale question without a decision, with why (once: a closed one is 409).",
    run: (app, _owner, operator, args, now) => closeSaleQuestionAsOwner(app, args, operator, now),
  },
  "sale.land": {
    console: "saleDeliveryLand",
    summary: "Land a share that waits (handed to the owner, its person left, or it waited over a week; a fresh one of a working"
      + " person 409 not_waiting) in the person's real handed-in report of the sale's model: the one named, else their latest."
      + " Never a report made up for it (409 no_report); a paid day opens «после выплаты».",
    run: async (app, owner, operator, args, now) => {
      const decision = (await listSaleDecisions(app.db, { ids: [args.decisionId] }))[0];
      const live = await livePageCheck(app.db);
      if (decision === undefined || !live(decision.pageId)) throw notFound();
      // The person by code: their login the waiting share names.
      const waiting = (await listSaleDeliveries(app.db, { decisionIds: [decision.id], pendingOnly: true })).map((row) => row.recipient);
      const userId = ((await listLoginsByPersonCode(app.db, [args.person])).get(args.person) ?? []).find((login) => waiting.includes(login));
      if (userId === undefined) throw new NotFoundError("No share of this person waits for a report");
      const landed = await ownerLandInReport(app, owner, { decisionId: decision.id, userId, shiftId: args.shiftId }, now, operator);
      return { landed: landed.landed, shiftId: landed.shiftId, version: landed.version };
    },
  },

  // ── Человек ──
  "people.show": {
    console: "adminPerson",
    summary: "A person: who, logins, pages, schedule, rights, onboarding, the owner's note. Never pay terms or payout details.",
    run: async (app, owner, _operator, args, now) => ({ person: ownerAgentPersonOf(await readPersonForOwner(app, args.code, now, owner)) }),
  },
  "people.edit": {
    console: "adminPersonUpdate",
    summary: "Edit a person's profile. Only the owner can edit an owner or change a content manager's access.",
    run: async (app, owner, operator, args, now) => {
      const { code, ...fields } = args;
      const detail = await updatePerson(app, code, fields, auditOf(operator), now, owner);
      return { person: ownerAgentPersonOf(detail) };
    },
  },

  // ── Кастомы: the board as the owner reads it; its steps of no money ──
  "custom.board": {
    console: "customOrdersBoard",
    summary: "«Кастомы» as the owner's board shows it (one page's with pageLabel): the live orders, findings, what changed by itself.",
    run: (app, owner, _operator, args, now) => customOrdersBoardAs(app, owner, args, now),
  },
  "custom.show": {
    console: "customOrder",
    summary: "An order whole by its code (K-…): its card, messages, payments, history, the steps the owner may take.",
    run: (app, owner, _operator, args, now) => customOrderAs(app, owner, args.code, now),
  },
  "custom.step": {
    console: "customOrderAct",
    summary: "One step of an order as the owner on the board, none of money (no payment, unpay, paid_word, cancel or price):"
      + " an edit is the card's changed fields without «Оплата».",
    run: (app, owner, operator, args, now) => actOnCustomOrderAs(app, owner, {
      code: args.code,
      step: args.step.action === "edit" ? { action: "edit", patch: args.step.card } : args.step,
      actor: actorOf(operator),
    }, now),
  },
  "customFinding.list": {
    console: "customFindingsList",
    summary: "«Найдено без заказа»: the open findings, and the ones an agent dismissed in two weeks (a person may bring one back).",
    run: (app, owner, _operator, _args, now) => customFindingsAs(app, owner, now),
  },
  "customFinding.answer": {
    console: "customFindingAct",
    summary: "Answer a finding: dismiss, reopen, record or link one of no sale. A sale's finding recorded or linked pays the"
      + " order: 409 finding_pays, the owner does it on the board.",
    run: (app, owner, operator, args, now) => actOnCustomFindingAs(app, {
      person: owner, findingId: String(args.findingId), body: args.step, now, actor: actorOf(operator), noPayment: true,
    }),
  },

  // ── Дела ──
  "matter.list": {
    console: "mattersList",
    summary: "The owner's matters by state, kind or page (every one: his and the others'), with whether each kind is known.",
    run: (app, owner, _operator, args, now) => readMattersList(app, owner, args, now),
  },
  "matter.close": {
    console: "agentMatterClose",
    summary: "Close a matter an agent opened, by its key (resolved, withdrawn, cause_gone). Any other closes through its"
      + " kind's own step: 409 matter_kind_service, naming it.",
    run: (app, _owner, operator, args, now) => closeMatterAsOwner(app, args, actorOf(operator), now),
  },
  "matter.comment": {
    console: "agentMatterComment",
    summary: "Comment a matter by its key, in its history (any kind's).",
    run: (app, _owner, operator, args, now) => commentMatterAsOwner(app, args, actorOf(operator), now),
  },

  // ── «Обучение» ──
  "learn.list": {
    console: "learnPages",
    summary: "The pages of «Обучение», each with whether the team reads it (approved).",
    run: (app, owner, _operator, _args, now) => readLearnPages(app, owner, now),
  },
  "learn.show": {
    console: "learnPage",
    summary: "A page of «Обучение» with its text.",
    run: (app, owner, _operator, args, now) => readLearnPage(app, owner, args.slug, now),
  },
  "learn.approve": {
    console: "learnPageApprove",
    summary: "Approve a page for the team (approved: true), or take the approval back (false).",
    run: (app, owner, operator, args, now) => approveLearnPage(app, owner, args.slug, args.approved, now, auditOf(operator)),
  },

  // ── Подмены ──
  "swap.list": {
    console: "teamSwaps",
    summary: "The approved swaps of the next 14 days (and today): who covers whom, when, on which pages.",
    run: (app, owner, _operator, _args, now) => readTeamSwaps(app, owner, now),
  },
  "swap.approve": {
    console: "teamQuestionAnswer",
    summary: "«Можно» to a swap question, with a line: the day's lines of the schedule are written. Once its hours began: 409.",
    run: async (app, owner, operator, args, now) => {
      await swapQuestion(app, args.questionId);
      return answerQuestion(app, owner, args.questionId, { answer: "yes", ...(args.text === undefined ? {} : { text: args.text }) }, now, { audit: auditOf(operator) });
    },
  },
  "swap.revoke": {
    console: "teamSwapRevoke",
    summary: "Take an approved swap back before its day: its lines are marked taken back.",
    run: async (app, owner, operator, args, now) => {
      await swapQuestion(app, args.questionId);
      return revokeSwap(app, owner, args.questionId, now, { audit: auditOf(operator) });
    },
  },

  // ── Решения из ledger ──
  "decision.unlinked": {
    console: "saleDecisionsUnlinked",
    summary: "Decisions carried over from the ledger that name no sale yet, each with the sales it may be.",
    run: (app, owner, _operator, _args, now) => readUnlinkedDecisions(app, owner, now),
  },
  "decision.link": {
    console: "saleDecisionLink",
    summary: "Tie a decision carried over from the ledger to its sale: it rules the sale from now, the reports follow.",
    run: (app, owner, operator, args, now) => linkUnlinkedDecision(app, owner, args, now, ownerAgentSettleBy(operator)),
  },

  // ── Общаки в Workboard (H11) ──
  "pot.list": {
    console: "potsList",
    summary: "Workboard pots with live base balances, unrouted pot sales, and live models/people catalog (no ledger call).",
    run: async (app, owner, _operator, _args, now) => {
      const { legacyArchive: _ignored, ...rest } = await readPotsList(app, owner, { now, includeLegacyArchive: false });
      return rest;
    },
  },
  "pot.show": {
    console: "potDetail",
    summary: "One pot by its code: eligible sales with remaining base, active participants, and distributions.",
    run: async (app, owner, _operator, args, now) => {
      const pot = await livePotByCode(app.db, args.code);
      return readPotDetail(app, owner, pot.id, now);
    },
  },
  "pot.create": {
    console: "potCreate",
    summary: "Create a Workboard pot (page pot or event pot) for a live model and its pages.",
    run: async (app, owner, operator, args, now) => {
      const { modelId, pageIds } = await resolveLiveModelPages(app.db, args.modelSlug, args.pageLabels);
      const { modelSlug: _modelSlug, pageLabels: _pageLabels, ...rest } = args;
      return createPot(app, owner, { ...rest, modelId, pageIds }, now, operator);
    },
  },
  "pot.update": {
    console: "potUpdate",
    summary: "Update an open Workboard pot (name, pages, intake reasons, dates, participants, formula, autoPost).",
    run: async (app, owner, operator, args, now) => {
      const pot = await livePotByCode(app.db, args.code);
      const pageIds = args.pageLabels === undefined
        ? undefined
        : (await resolveLiveModelPages(app.db, pot.modelSlug, args.pageLabels)).pageIds;
      const { code: _code, pageLabels: _pageLabels, ...rest } = args;
      return updatePotService(app, owner, pot.id, { ...rest, ...(pageIds === undefined ? {} : { pageIds }) }, now, operator);
    },
  },
  "pot.preview": {
    console: "potDistributionPreview",
    summary: "Pure preview of a pot distribution in base mills (writes nothing).",
    run: async (app, owner, _operator, args, now) => {
      const pot = await livePotByCode(app.db, args.code);
      const { code: _code, ...rest } = args;
      return previewPotDistribution(app, owner, pot.id, rest, now);
    },
  },
  "pot.post": {
    console: "potDistributionPost",
    summary: "Post an immutable Workboard pot distribution in base mills (emits K2 posted).",
    run: async (app, owner, operator, args, now) => {
      const pot = await livePotByCode(app.db, args.code);
      const { code: _code, ...rest } = args;
      return postPotDistribution(app, owner, pot.id, rest, now, operator);
    },
  },
  "pot.reverse": {
    console: "potDistributionReverse",
    summary: "Reverse a posted Workboard pot distribution once with a reason (restores remaining base and emits K2 reversed).",
    run: async (app, owner, operator, args, now) => {
      return reversePotDistribution(app, owner, args.distributionId, { reason: args.reason }, now, operator);
    },
  },
  "pot.close": {
    console: "potClose",
    summary: "Close an open Workboard pot (historical posted distributions stay intact).",
    run: async (app, owner, operator, args, now) => {
      const pot = await livePotByCode(app.db, args.code);
      return closePot(app, owner, pot.id, now, operator);
    },
  },

  // ── Чарджбэки и возвраты (0454, 0456) ──
  "chargeback.ack": {
    console: "paymentReversalAck",
    summary: "«Проверено» on a chargeback or a refund by its event number: the event says who and when, its «Ждут вас»"
      + " matter (chargeback.review) is resolved, the review's pass never opens it again.",
    run: (app, owner, operator, args, now) => acknowledgePaymentReversalAs(app, owner, {
      id: args.eventId, byUserId: operator.onBehalfOfUserId, actor: actorOf(operator), now,
    }),
  },
  "chargeback.decide": {
    console: "reversalDeductionsDecide",
    summary: "Record or change owner chargeback deduction decisions (deduct or agency) for in-scope reversals. Database only; never calls Ledger.",
    run: async (app, owner, operator, args, now) => {
      const { ledgerSynced: _ledgerSynced, ...rest } = await decideReversalsAs(app, owner, args, {
        actor: actorOf(operator),
        operator,
        now,
        pingLedger: false,
      });
      return rest;
    },
  },
};

/** The reason as the header carries it: percent-encoded UTF-8, 1 to 500 characters after trimming; else 400. */
export function ownerReasonOf(header: unknown): string {
  const refuse = (why: string) => new BadRequestError(`${OWNER_AGENT_REASON_HEADER}: ${why}`, { reason: "owner_reason" });
  const raw = Array.isArray(header) ? header[0] : header;
  if (typeof raw !== "string") throw refuse("required: why the owner asks for this, in a line (no fan's name)");
  let text: string;
  try {
    text = decodeURIComponent(raw);
  } catch {
    throw refuse("not percent-encoded UTF-8");
  }
  const normalized = text.replace(/[\r\n\t]+/gu, " ");
  if (/[\p{Cc}\p{Cf}]/u.test(normalized)) throw refuse("control and format characters are not allowed");
  const reason = normalized.trim();
  if (reason.length === 0) throw refuse("required: why the owner asks for this, in a line (no fan's name)");
  if ([...reason].length > OWNER_AGENT_REASON_MAX) throw refuse(`at most ${OWNER_AGENT_REASON_MAX} characters`);
  return reason;
}

function rowOf(op: string): OwnerAgentRow<OwnerAgentOperation> | null {
  if (!Object.hasOwn(OWNER_AGENT_OPERATIONS, op) || ownerAgentNever(op)) return null;
  return OWNER_AGENT_OPERATIONS[op as OwnerAgentOperation] as unknown as OwnerAgentRow<OwnerAgentOperation>;
}

/** One call of the door, in the order its header names. */
export async function callOwnerAgent(
  app: OwnerApp,
  principal: OwnerAgentPrincipal,
  input: { reasonHeader: unknown; op: string; args: unknown },
  now: Date = new Date(),
): Promise<{ op: string; result: unknown; serverNow: string }> {
  // (2) The reason, before anything else.
  const reason = ownerReasonOf(input.reasonHeader);
  // (3) The operation: on the table, or refused.
  const row = rowOf(input.op);
  if (row === null) throw new ForbiddenError("Not an operation of the owner's agent door");
  const op = input.op as OwnerAgentOperation;
  const operator: OwnerAgentOperator = { agentKeyId: principal.agentKeyId, keyName: principal.keyName, onBehalfOfUserId: principal.ownerUserId, reason };
  // (4) The audit, before the operation runs: a call that cannot be recorded does not happen.
  await recordAudit(app, {
    ...auditOf(operator),
    eventType: "owner_agent.call",
    targetUserId: null,
    metadata: { op, keyName: operator.keyName, reason },
  });
  // (5) What the door never takes, at any depth of the arguments (a right, a price, a payment step): 403, nothing run.
  const never = ownerAgentNeverIn(input.args);
  if (never !== null) throw new ForbiddenError(`${op}: «${never}» is never the owner's agent door's`);
  // (6) The arguments, by the operation's own strict schema.
  const schemas = OWNER_AGENT_OPERATION_SCHEMAS[op];
  const parsed = schemas.args.safeParse(input.args ?? {});
  if (!parsed.success) {
    const issues = parsed.error.issues.slice(0, 5).map((issue) => `${issue.path.map(String).join(".") || "args"}: ${issue.message}`);
    throw new BadRequestError(`${op}: ${issues.join("; ")}`, { reason: "owner_agent_args" });
  }
  // (7) As the owner: the same principal a session of his would be, re-read now.
  const owner = await principalOfLogin(app, principal.ownerUserId);
  if (owner === null || owner.user.role !== "owner" || owner.sandbox?.test === true) {
    throw new UnauthorizedError("The owner this key acts as is not an active owner", { reason: null });
  }
  const result = await row.run(app, owner, operator, parsed.data as never, now);
  return { op, result: schemas.result.parse(result), serverNow: now.toISOString() };
}
