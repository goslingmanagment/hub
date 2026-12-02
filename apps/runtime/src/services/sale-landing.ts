import {
  bindSaleDelivery,
  ensureHandin,
  listHandinPeopleOfUsers,
  listRecipientOpenShifts,
  listSaleDeliveries,
  listTestPageIds,
  listVisiblePages,
  type Database,
  type RecipientOpenShift,
  type SaleDecisionRow,
} from "@agency_hub_core/db";

/**
 * Where a share that came to a person lands (the sale game, rule 3): never into a closed report — into the person's
 * shift going when the share came, else their next one, on a page of the sale's model (their own page first), and it is
 * paid by that shift's report date. ONE rule for every writer: a decision followed (`followDecision`), the draft that
 * reads a pending delivery (shift-report-draft.ts), and the shift rows' sync that opens or moves a shift
 * (`landPendingDeliveries`).
 *
 * The anchor is the moment the share came (`decidedAt`), never the sale's own moment: a draft of an old shift the person
 * never handed in never takes a share that came after it ended.
 */

/** What the rule reads of a shift (`listRecipientOpenShifts`: a board shift whose report is still a draft). */
export type LandingShift = Pick<RecipientOpenShift, "shiftId" | "state" | "startedAt" | "pages">;

/** A page's model by its label, from the pages' catalog (shift-report-draft.ts `pageModelOf`: the page itself when it has none). */
export const modelOfCatalog = (catalog: { info: ReadonlyMap<string, { modelSlug: string }> }) =>
  (pageLabel: string): string => catalog.info.get(pageLabel)?.modelSlug ?? pageLabel;

/** The pages of both realms as the landing reads them: a page's model by its label, a page's label by its id. In turn. */
export async function landingPagesOf(db: Database): Promise<{ modelOf: (pageLabel: string) => string; pageLabelOf: (pageId: number) => string | null }> {
  const pages = [...await listVisiblePages(db), ...await listVisiblePages(db, await listTestPageIds(db))];
  const models = new Map(pages.map((page) => [page.label, page.modelSlug ?? page.label]));
  const labels = new Map(pages.map((page) => [page.id, page.label]));
  return { modelOf: (pageLabel) => models.get(pageLabel) ?? pageLabel, pageLabelOf: (pageId) => labels.get(pageId) ?? null };
}

/**
 * The shift a share lands in, of the person's open shifts; null — none takes it now (it waits, pending, for the next).
 * A shift takes it when it is going and began by `at`, or began at `at` or later; and only when it holds a page of the
 * sale's model (`modelOf`: a page's model, the page itself when it has none). Of those: the going one first, then the
 * earliest, then one holding the sale's own page, then the lowest id. Pure.
 */
export function landingShiftOf<S extends LandingShift>(
  openShifts: readonly S[],
  input: { at: Date; pageLabel: string; modelOf: (pageLabel: string) => string },
): S | null {
  const at = input.at.getTime();
  const model = input.modelOf(input.pageLabel);
  const candidates = openShifts.filter((shift) => {
    const started = shift.startedAt.getTime();
    const inTime = (shift.state === "going" && started <= at) || started >= at;
    return inTime && shift.pages.some((label) => input.modelOf(label) === model);
  });
  const rank = (shift: S) => [
    shift.state === "going" ? 0 : 1,
    shift.startedAt.getTime(),
    shift.pages.includes(input.pageLabel) ? 0 : 1,
    shift.shiftId,
  ];
  candidates.sort((a, b) => {
    const left = rank(a);
    const right = rank(b);
    for (let index = 0; index < left.length; index += 1) if (left[index] !== right[index]) return left[index]! - right[index]!;
    return 0;
  });
  return candidates[0] ?? null;
}

/**
 * The pending deliveries of the people of `userIds` (every login of theirs) bound where the landing rule says now, in
 * the caller's transaction, the settlements' turn taken: a bound one whose shift no longer holds a page of its sale's
 * model is unbound; an unbound one (`shift_id` null, or its shift handed in, merged or dropped) is bound to the shift it
 * lands in, if any. `onlyShiftIds` — the shifts just opened or moved: only a delivery bound to one of them is checked
 * again (absent — every bound one of the people). The feed hears of every move by the deliveries' trigger (0452).
 * Returns how many moved.
 */
export async function landPendingDeliveries(
  txDb: Database,
  input: { userIds: readonly number[]; modelOf: (pageLabel: string) => string; onlyShiftIds?: readonly number[]; pageLabelOf: (pageId: number) => string | null },
): Promise<number> {
  if (input.userIds.length === 0) return 0;
  const named = await listHandinPeopleOfUsers(txDb, input.userIds);
  const logins = [...new Set(input.userIds.flatMap((userId) => named.get(userId)?.userIds ?? [userId]))];
  // Every login of theirs, by login: a delivery may name any of them.
  const people = await listHandinPeopleOfUsers(txDb, logins);
  const pending = await listSaleDeliveries(txDb, { userIds: logins, pendingOnly: true, linkedOnly: true });
  if (pending.length === 0) return 0;
  const openShifts = await listRecipientOpenShifts(txDb, { userIds: logins });
  const only = input.onlyShiftIds === undefined ? null : new Set(input.onlyShiftIds);
  let moved = 0;
  for (const delivery of pending) {
    const pageLabel = delivery.decision.pageId === null ? null : input.pageLabelOf(delivery.decision.pageId);
    if (pageLabel === null) continue;
    // The recipient's own logins (a person's every login: a share is the person's).
    const recipientLogins = people.get(delivery.recipient)?.userIds ?? [delivery.recipient];
    const ownShifts = openShifts.filter((shift) => recipientLogins.includes(shift.userId));
    if (delivery.shiftId !== null) {
      if (only !== null && !only.has(delivery.shiftId)) continue;
      const bound = ownShifts.find((shift) => shift.shiftId === delivery.shiftId);
      // Bound to a shift that still takes its model (or one the rule does not list: checking, confirm — the hand-in
      // decides there): it stays.
      if (bound === undefined || bound.pages.some((label) => input.modelOf(label) === input.modelOf(pageLabel))) continue;
    }
    const target = landingShiftOf(ownShifts, { at: delivery.decision.decidedAt, pageLabel, modelOf: input.modelOf });
    const shiftId = target?.shiftId ?? null;
    if (shiftId === delivery.shiftId) continue;
    if (await bindSaleDelivery(txDb, { decisionId: delivery.decision.id, recipientUserId: delivery.recipient, shiftId })) moved += 1;
    if (target !== null) {
      await ensureHandin(txDb, {
        shiftId: target.shiftId, userId: target.userId, personId: people.get(target.userId)?.personId ?? people.get(delivery.recipient)?.personId ?? null,
        reportDate: target.reportDate,
      });
    }
  }
  return moved;
}

/**
 * Where each person who holds a sale in an open draft now keeps it, by login (every login of theirs): their pending
 * share of the decision standing (bound, else where this rule lands it), else — the rule's — the open shift of theirs
 * the share names (`homeShares`), or the one that held the sale's page at its moment. Read in the caller's transaction
 * before a new decision replaces what stands (`keepHoldersInDraft`).
 */
export async function draftHoldersOf(
  txDb: Database,
  input: {
    active: Pick<SaleDecisionRow, "id" | "decidedAt"> | undefined;
    homeShares: ReadonlyArray<{ userId: number; shiftId: number | null }>;
    pageLabel: string;
    occurredAt: Date;
    modelOf: (pageLabel: string) => string;
  },
): Promise<Map<number, number>> {
  const held = new Map<number, number>();
  const pending = input.active === undefined ? [] : await listSaleDeliveries(txDb, { decisionIds: [input.active.id], pendingOnly: true });
  const holders = input.active === undefined ? input.homeShares.map((share) => share.userId) : pending.map((delivery) => delivery.recipient);
  if (holders.length === 0) return held;
  const people = await listHandinPeopleOfUsers(txDb, holders);
  const loginsOf = (userId: number) => people.get(userId)?.userIds ?? [userId];
  const open = await listRecipientOpenShifts(txDb, { userIds: [...new Set(holders.flatMap(loginsOf))] });
  const keep = (userId: number, shiftId: number | null) => {
    if (shiftId === null || !open.some((shift) => shift.shiftId === shiftId)) return;
    for (const login of loginsOf(userId)) held.set(login, shiftId);
  };
  if (input.active === undefined) {
    const at = input.occurredAt.getTime();
    for (const share of input.homeShares) {
      const own = open.filter((shift) => loginsOf(share.userId).includes(shift.userId));
      const holding = share.shiftId !== null ? own.find((shift) => shift.shiftId === share.shiftId)
        : own.find((shift) => shift.pages.includes(input.pageLabel) && shift.startedAt.getTime() <= at && (shift.state === "going" || at <= shift.endedAt.getTime()));
      keep(share.userId, holding?.shiftId ?? null);
    }
    return held;
  }
  for (const delivery of pending) {
    const own = open.filter((shift) => loginsOf(delivery.recipient).includes(shift.userId));
    keep(delivery.recipient, delivery.shiftId ?? landingShiftOf(own, { at: input.active.decidedAt, pageLabel: input.pageLabel, modelOf: input.modelOf })?.shiftId ?? null);
  }
  return held;
}

/**
 * A new decision's share of a person whose open draft held the sale (`draftHoldersOf`, read before it) stays in that
 * draft: what they keep is no share that came, so it is bound to that shift — never dropped from the draft of a closed
 * shift not handed in to wait for their next one (a 70/30 give keeps the giver's 70 where it was). In the caller's
 * transaction, after the decision's deliveries are scheduled.
 */
export async function keepHoldersInDraft(txDb: Database, input: { decisionId: number; held: ReadonlyMap<number, number> }): Promise<void> {
  if (input.held.size === 0) return;
  for (const delivery of await listSaleDeliveries(txDb, { decisionIds: [input.decisionId], pendingOnly: true })) {
    const shiftId = input.held.get(delivery.recipient);
    if (shiftId !== undefined) await bindSaleDelivery(txDb, { decisionId: input.decisionId, recipientUserId: delivery.recipient, shiftId });
  }
}
