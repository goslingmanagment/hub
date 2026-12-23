import { customOrderCode, type CustomGiverKind, type CustomOrderCheckKind } from "@agency_hub_core/contracts";
import {
  listCustomOrdersInStates,
  listOnShiftUsersByPage,
  type CustomOrderRow,
  type MatterOpenInput,
  type MatterOwner,
} from "@agency_hub_core/db";

import type { AppContext } from "../../bootstrap.ts";
import { reconcileKindMatters } from "../matters.ts";
import { ensureQueueCreated, type QueueCreationClient } from "../sync-queue.ts";
import { applyCustomStep, burnsOfRow, factsOfRow, urgencyOfRow } from "./index.ts";
import { dottedDay } from "./rules.ts";
import { customLeaderContext } from "./index.ts";
import { customMoveOf, giverOf, leaderOwner, phaseLeader } from "./leaders.ts";
import { testPageIds } from "../sandbox/realm.ts";
import { clearAnsweredAsks, setDefaultDeadlines, settleCustomDeliveries } from "./deliveries.ts";
import { findingMatters, openFindingsForMatters, writeCustomFindings } from "./findings.ts";

/**
 * Заказ кастома, the checks (ecosystem plan §6; one writer per kind — this
 * pass, Hub's server): every five minutes it settles the exact «given» and the sent mark from the orders' code-named
 * files (deliveries.ts), gives an order with no deadline its default one (customs facts spec, C2), writes the findings
 * of a custom with no order (findings.ts), makes the matters what the orders say, and closes those whose cause is gone.
 *
 *   custom.not_at_model      the forwarding timer (C3): money linked or the owner's word, not at the model for 24 h
 *                            → the check's leader (Workboard: the team lead, else the customs lead, else the owner)
 *   custom.not_at_model_owner  the same 48 h: one line for the owner with the count
 *   custom.checked_not_at_model  the model refused it 12 h ago and nobody moved it since → the shooting's leader
 *                            (ContentOps: the content manager, else the customs lead, else the owner)
 *   custom.overdue           the board's «Горит» (`customOrderBurnsOf`, one rule): not shot and more than a full day past
 *                            the deadline → the shooting's leader;
 *   custom.overdue_owner     the same day one line for the owner, with the count
 *   custom.shot_not_given    «Горит» too: shot and nothing sent for 12 h while giving it is the move (`customMoveOf`: not
 *                            while an issue or a payment in conflict is the owner's) → its giver (leaders.ts `giverOf`):
 *                            the order's taker (a living login working on its page): watch the video whole and give it;
 *                            with none, the check's leader: name the taker. Whoever is on shift may give it too and is not
 *                            obliged to. Never on hold, never «отправлен, фан не открыл»
 *   custom.finding           a custom with no order (findings.ts) open a day → the check's leader of its page
 *   custom.paid_conflict     a sale that paid the order was taken back (a chargeback or a refund, 0454) and the owner said
 *                            nothing of the payment → the owner, whatever the amount, open orders and given ones alike
 *                            (never a test page's: the owner's role is the live agency's). It closes when the order is
 *                            settled (cancelled, the sale unpaid, the owner's word on the payment) or the reversal is voided
 *
 * Without a lead the lead's matters are the team leads' role's. The pass also closes an order 72 hours after it was
 * marked given with no revision (from the mark, not the message's time: a delivery found late keeps a full window for
 * undo and the fan's complaint): the system never closes an order that was not given. Database only.
 */

export const CUSTOM_CHECKS_QUEUE = "custom-orders.checks";
const HOUR_MS = 3_600_000;
/** The model refused and nobody moved the order since (another model, a cancel) this long → the lead. */
const REFUSED_HOURS = 12;
/** Given and no revision this long → closed by itself. */
export const AUTO_CLOSE_HOURS = 72;

interface Finding {
  key: string;
  title: string;
  object: { type: string; id: string } | null;
  pageIds: number[];
  owner: MatterOwner;
  /** The evidence carries money: the matter is the owner's alone. Absent — none. */
  money?: boolean;
  evidence: Record<string, unknown>;
  link: string;
}

const orderObject = (order: CustomOrderRow) => ({ type: "custom_order", id: String(order.id) });
const orderLink = (order: CustomOrderRow) => `/workboard/customs/${customOrderCode(order.id)}`;
const pageOf = (order: CustomOrderRow) => order.pageLabel ?? "страница не подтверждена";

/** Who leads customs of a page's orders: one owner for all, or by the page (its model's customs lead, then team lead). */
export type LeadOf = MatterOwner | ((pageId: number | null) => MatterOwner);
const leadFn = (lead: LeadOf) => (typeof lead === "function" ? lead : () => lead);
/** Who leads a phase of a page's order (leaders.ts, the one rule); absent — `lead` for every phase. */
export type PhaseLeadOf = (pageId: number | null, phase: "check" | "shoot") => MatterOwner;
/** Whose move an order is (leaders.ts `customMoveOf`, the board's one rule): a shot order's names its giver; null — nobody's. */
export type MoveOf = (order: CustomOrderRow, facts: ReturnType<typeof factsOfRow>) => { what: string; giver?: CustomGiverKind } | null;
/** Who gives a shot order (leaders.ts `giverOf`): the taker, else the check's leader — as a matter's owner. */
export type GiverOf = (order: CustomOrderRow) => { owner: MatterOwner; kind: CustomGiverKind };

/** The states «просрочен» is the shooting's matter in: not shot yet. */
const OVERDUE_STATES: readonly CustomOrderRow["state"][] = ["recorded", "paid", "checked", "at_model", "partly", "revision"];

/** The findings of every order kind from the orders, pure: the rules above. */
export function orderFindings(input: {
  orders: readonly CustomOrderRow[];
  now: Date;
  /** Who leads customs: one owner, or by the page's model (`customsLeadOwner`, per model since 0415). */
  lead: LeadOf;
  /** Who gives a shot order (`giverOf`); absent — its taker as stored, else the check's leader. */
  giverOf?: GiverOf;
  /** The test pages (sandbox/realm.ts): their orders get their own matters (the test team's), never the owner's count. */
  testPageIds?: ReadonlySet<number>;
  /** Who leads each phase (leaders.ts); absent — `lead` for every phase. */
  phaseLead?: PhaseLeadOf;
  /** Whose move each order is; absent — every burning shot order is the giver's. */
  moveOf?: MoveOf;
}): Record<"custom.not_at_model" | "custom.not_at_model_owner" | "custom.checked_not_at_model" | "custom.overdue" | "custom.overdue_owner" | "custom.shot_not_given", Finding[]> {
  const { now } = input;
  const leadOf = leadFn(input.lead);
  const phaseOf = input.phaseLead ?? ((pageId: number | null) => leadOf(pageId));
  const giverOf: GiverOf = input.giverOf ?? ((order) => (order.acceptedByUserId !== null
    ? { owner: { userId: order.acceptedByUserId }, kind: "taker" }
    : { owner: phaseOf(order.pageId, "check"), kind: "lead" }));
  const out = {
    "custom.not_at_model": [] as Finding[],
    "custom.not_at_model_owner": [] as Finding[],
    "custom.checked_not_at_model": [] as Finding[],
    "custom.overdue": [] as Finding[],
    "custom.overdue_owner": [] as Finding[],
    "custom.shot_not_given": [] as Finding[],
  };
  const overdue: CustomOrderRow[] = [];
  const unforwarded: CustomOrderRow[] = [];
  for (const order of input.orders) {
    const code = customOrderCode(order.id);
    const pageIds = order.pageId === null ? [] : [order.pageId];
    const since = now.getTime() - order.stateAt.getTime();
    const test = order.pageId !== null && input.testPageIds?.has(order.pageId) === true;
    // The board's own timer (one reading, `customForwardTimerOf`), amber from a day after the money; and what the order
    // burns by (`customOrderBurnsOf`), which «просрочен» and «отдайте фану» follow.
    const facts = factsOfRow(order);
    const timer = urgencyOfRow(order, facts, now).timer;
    const burns = new Set(burnsOfRow(order, facts, now).map((burn) => burn.kind));
    const overdueNow = OVERDUE_STATES.includes(order.state) && burns.has("overdue");
    const giveNow = burns.has("shot_unsent") && (input.moveOf === undefined || input.moveOf(order, facts)?.giver !== undefined);
    // An order on hold waits on purpose: its refusal is no matter while it does (as it never burns).
    const refusedLong = order.state === "refused" && order.holdReason === null && since >= REFUSED_HOURS * HOUR_MS;
    if (timer !== null) {
      out["custom.not_at_model"].push({
        key: `custom.not_at_model:${code}`,
        title: `Кастом ${code} ${facts.paid.value === "yes" ? "оплачен" : "частично оплачен"} и сутки не у модели: ${pageOf(order)}`,
        object: orderObject(order), pageIds, owner: phaseOf(order.pageId, "check"), evidence: { code, state: order.state, since: timer.since }, link: orderLink(order),
      });
      if (timer.level === "red" && !test) unforwarded.push(order);
    }
    if (refusedLong) {
      out["custom.checked_not_at_model"].push({
        key: `custom.checked_not_at_model:${code}`, title: `Кастом ${code}: отказ модели, решите, что дальше: ${pageOf(order)}`,
        object: orderObject(order), pageIds, owner: phaseOf(order.pageId, "shoot"), evidence: { code, state: order.state, since: order.stateAt.toISOString() }, link: orderLink(order),
      });
    }
    if (overdueNow) {
      if (order.pageId === null || input.testPageIds?.has(order.pageId) !== true) overdue.push(order);
      out["custom.overdue"].push({
        key: `custom.overdue:${code}`, title: `Кастом ${code} просрочен: срок был ${dottedDay(order.deadlineOn!)}, ${pageOf(order)}`,
        object: orderObject(order), pageIds, owner: phaseOf(order.pageId, "shoot"), evidence: { code, deadlineOn: order.deadlineOn, state: order.state }, link: orderLink(order),
      });
    }
    if (giveNow) {
      // The taker answers for it; with none, the check's leader names who took it (or gives it themselves).
      const giver = giverOf(order);
      const title = giver.kind === "taker"
        ? `Кастом ${code} снят: посмотрите ролик целиком и отдайте фану, ${pageOf(order)}`
        : `Кастом ${code} снят, не указано, кто принял: укажите принявшего или посмотрите ролик целиком и отдайте фану, ${pageOf(order)}`;
      out["custom.shot_not_given"].push({
        key: `custom.shot_not_given:${code}`, title, object: orderObject(order), pageIds, owner: giver.owner,
        evidence: { code, shotAt: order.stateAt.toISOString(), giver: giver.kind }, link: orderLink(order),
      });
    }
  }
  if (overdue.length > 0) {
    const codes = overdue.map((order) => customOrderCode(order.id));
    out["custom.overdue_owner"].push({
      key: "custom.overdue_owner:all",
      title: `Кастомы просрочены: ${overdue.length}`,
      object: null,
      pageIds: [],
      owner: { role: "owner" },
      evidence: { count: overdue.length, codes: codes.slice(0, 50) },
      link: "/workboard/customs",
    });
  }
  // C3: the paid cards two days not at the model, of the live agency, in one line for the owner.
  if (unforwarded.length > 0) {
    out["custom.not_at_model_owner"].push({
      key: "custom.not_at_model_owner:all",
      title: `Кастомы оплачены и двое суток не у модели: ${unforwarded.length}`,
      object: null,
      pageIds: [],
      owner: { role: "owner" },
      evidence: { count: unforwarded.length, codes: unforwarded.map((order) => customOrderCode(order.id)).slice(0, 50) },
      link: "/workboard/customs",
    });
  }
  return out;
}

/** The states an order's taken-back payment is the owner's matter in: open, and given (not closed, not cancelled). */
export const PAID_CONFLICT_STATES: readonly CustomOrderRow["state"][] = [
  "recorded", "paid", "checked", "at_model", "partly", "shot", "revision", "refused", "given",
];

/**
 * A custom's payment taken back with no word of the owner's, pure: one matter per order, the owner's, money (the paid
 * sum is in its evidence). A test page's order opens none: the owner's role waits on the live agency alone.
 */
export function paidConflictFindings(input: { orders: readonly CustomOrderRow[]; testPageIds?: ReadonlySet<number> }): Finding[] {
  const out: Finding[] = [];
  const seen = new Set<number>();
  for (const order of input.orders) {
    if (seen.has(order.id)) continue;
    seen.add(order.id);
    if (!PAID_CONFLICT_STATES.includes(order.state)) continue;
    if (!order.paymentReversed || order.paidWord !== null) continue;
    if (order.pageId !== null && input.testPageIds?.has(order.pageId) === true) continue;
    const code = customOrderCode(order.id);
    out.push({
      key: `custom.paid_conflict:${code}`,
      title: `Кастом ${code}: оплату забрали (чарджбэк или возврат), решите, что с заказом: ${pageOf(order)}`,
      object: orderObject(order),
      pageIds: order.pageId === null ? [] : [order.pageId],
      owner: { role: "owner" },
      money: true,
      evidence: { code, state: order.state, paidGrossMills: order.paidGrossMills, paidNetMills: order.paidNetMills, payments: order.payments },
      link: orderLink(order),
    });
  }
  return out;
}

/** Makes the server's matters of `kind` what the findings say: open or update them, close the rest (cause gone). */
async function reconcile(app: Pick<AppContext, "db" | "logger">, kind: CustomOrderCheckKind, findings: readonly Finding[], now: Date) {
  return reconcileKindMatters(app, {
    kinds: [kind],
    inputs: findings.map((finding): MatterOpenInput => ({
      key: finding.key, kind, source: "server", title: finding.title.slice(0, 300), object: finding.object, pageIds: finding.pageIds,
      owner: finding.owner, money: finding.money ?? false, evidence: finding.evidence, link: finding.link,
    })),
    closeAs: "server",
    onOpenError: (error, key) => app.logger.error({ err: error, kind, key }, "custom checks: a matter could not be opened"),
    onCloseError: (error, key) => app.logger.error({ err: error, kind, key }, "custom checks: a matter could not be closed"),
  }, now);
}

export interface CustomChecksTally {
  opened: number;
  closed: number;
  autoClosed: number;
  /** Orders given by their files, sent marks changed, purchases linked, default deadlines set, the fan's asks answered, findings written. */
  given: number;
  sent: number;
  payments: number;
  deadlines: number;
  answered: number;
  findings: number;
}

const OPEN_STATES: readonly CustomOrderRow["state"][] = ["recorded", "paid", "checked", "at_model", "partly", "shot", "revision", "refused"];

/** One pass of the checks; a kind whose read fails is logged and left as it was. */
export async function runCustomOrderChecks(app: Pick<AppContext, "db" | "logger">, now: Date = new Date()): Promise<CustomChecksTally> {
  const tally: CustomChecksTally = { opened: 0, closed: 0, autoClosed: 0, given: 0, sent: 0, payments: 0, deadlines: 0, answered: 0, findings: 0 };
  const add = (done: { opened: number; closed: number }) => {
    tally.opened += done.opened;
    tally.closed += done.closed;
  };
  const [leaders, onShift] = await Promise.all([customLeaderContext(app), listOnShiftUsersByPage(app.db, now)]);
  // Who leads each phase of a page's order: the one rule (leaders.ts); the chat side's findings are the check's.
  const phaseLead: PhaseLeadOf = (pageId, phase) => leaderOwner(phaseLeader(leaders.facts, pageId, phase, leaders.fallback));
  const lead = (pageId: number | null) => phaseLead(pageId, "check");
  // Who gives a shot order: the one rule (leaders.ts `giverOf`), no right gating it.
  const giverOfOrder: GiverOf = (order) => {
    const giver = giverOf(leaders.facts, order, leaders.fallback);
    return { owner: leaderOwner(giver.who), kind: giver.kind };
  };

  // Marked given and quiet for three days: closed by itself (a revision moves it out of «given» first). From the mark
  // (`state_at`), not the message's own time: a delivery found late or backfilled keeps a full window. Only a
  // payment in conflict blocks automatic closure. The same check runs under the order lock in applyCustomStep.
  for (const order of await listCustomOrdersInStates(app.db, ["given"])) {
    if (factsOfRow(order).paid.value === "conflict") continue;
    if (now.getTime() - order.stateAt.getTime() >= AUTO_CLOSE_HOURS * HOUR_MS) {
      try {
        const step = { action: "close" as const, auto: { hours: AUTO_CLOSE_HOURS } };
        if (await applyCustomStep(app, { orderId: order.id, step, actor: { door: "system" }, viewer: null, now })) tally.autoClosed += 1;
      } catch (error) {
        app.logger.error({ err: error, orderId: order.id }, "custom checks: a given order could not be closed");
      }
    }
  }

  // The exact «given» and the sent mark from the orders' files, then the default deadline of the orders with none and
  // the fan's asks the page answered.
  const live = await listCustomOrdersInStates(app.db, OPEN_STATES);
  const delivered = await settleCustomDeliveries(app, live, now);
  tally.given = delivered.given;
  tally.sent = delivered.sent;
  tally.payments = delivered.payments;
  const settled = await listCustomOrdersInStates(app.db, OPEN_STATES);
  tally.deadlines = await setDefaultDeadlines(app, settled, now);
  tally.answered = await clearAnsweredAsks(app, settled, now);

  const orders = await listCustomOrdersInStates(app.db, OPEN_STATES);
  const tests = await testPageIds(app);
  // Whose move, by the board's one rule: «отдайте фану» only while giving it is the move.
  const moveOf: MoveOf = (order, facts) => customMoveOf(
    leaders.facts, order, { paid: facts.paid.value, given: facts.given.value }, order.pageLabel === null ? [] : onShift.get(order.pageLabel) ?? [], leaders.fallback,
  );
  const findings = orderFindings({ orders, now, lead, phaseLead, giverOf: giverOfOrder, testPageIds: tests, moveOf });
  for (const kind of Object.keys(findings) as Array<keyof typeof findings>) add(await reconcile(app, kind, findings[kind], now));
  // A payment taken back: the open orders and, read apart (they are no open order for any other check), the given ones.
  try {
    const given = await listCustomOrdersInStates(app.db, ["given"]);
    add(await reconcile(app, "custom.paid_conflict", paidConflictFindings({ orders: [...orders, ...given], testPageIds: tests }), now));
  } catch (error) {
    app.logger.error({ err: error }, "custom checks: the taken-back payments could not be read");
  }

  // A custom with no order: a finding (findings.ts), and its matter once it is open a day.
  try {
    tally.findings = (await writeCustomFindings(app, { now })).written;
  } catch (error) {
    app.logger.error({ err: error }, "custom checks: the findings could not be written");
  }
  add(await reconcile(app, "custom.finding", findingMatters({ findings: await openFindingsForMatters(app, now), now, leadOf: lead }), now));
  return tally;
}

export async function ensureCustomChecksQueue(boss: QueueCreationClient, createdQueues?: Set<string>) {
  await ensureQueueCreated(boss, CUSTOM_CHECKS_QUEUE, { policy: "exclusive" }, createdQueues);
}

export async function ensureCustomChecksSchedule(boss: QueueCreationClient) {
  if (!boss.schedule) return;
  await boss.schedule(CUSTOM_CHECKS_QUEUE, "*/5 * * * *", null, { tz: "UTC" });
}
