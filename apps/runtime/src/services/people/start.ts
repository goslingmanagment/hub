// «Начало» (ecosystem plan 2026-11-12, §5 «Новый чаттер», package J): a new
// chatter's way from the invitation to the first shift, derived live from what
// Hub already holds — nothing is ticked by hand and nothing here is stored but
// the one thing the person writes, where their payouts go. The same reading
// serves the person (Workboard «Начало»), the owner's card («Ввод: 3 из 5») and
// the pass that opens the owner's matters (start-tick.ts); the rule itself is start-rules.ts.
//
// Where payouts go is money-adjacent: read here only for the person's own
// session and for the owner's card; nothing else of the registry carries it.
// A narrow session of the person (from the extension, no password) is told
// only whether it is written (`ownPayoutDetailsView`).

import type {
  AccountPayoutDetailsBody,
  AccountPayoutDetailsResponse,
  AccountStartResponse,
  OwnPayoutDetails,
  PayoutDetails,
  PersonStart,
} from "@agency_hub_core/contracts";
import {
  findPersonIdOfLogin,
  findPersonRowById,
  listPersonPayoutDetails,
  listPersonRightRows,
  upsertPersonPayoutDetails,
  type PersonPayoutDetailsRow,
  type PersonRow,
} from "@agency_hub_core/db";

import type { AppContext } from "../../bootstrap.ts";
import { recordAudit, withAuditTransaction, type AuditContext, type HumanAuthPrincipal } from "../auth.ts";
import { ConflictError } from "../errors.ts";
import { EMPTY_FACTS, loadStartFacts, personStart } from "./start-rules.ts";

type Db = AppContext["db"];

export function payoutDetailsView(row: PersonPayoutDetailsRow | null): PayoutDetails {
  return row === null ? null : { text: row.details, updatedAt: row.updatedAt.toISOString() };
}

/** Whether this session is not told what is written: the extension's narrow one, the owner's «Глазами чаттера». */
export const payoutTextMasked = (principal: Pick<HumanAuthPrincipal, "narrowDeviceTokenId" | "previewOwnerId">): boolean =>
  principal.narrowDeviceTokenId !== undefined || principal.previewOwnerId !== undefined;

/**
 * The same for the person's own session. A narrow session (opened from the extension, no password) never touches
 * where a person is paid: it is told that it is written and when, and the text stays here — whoever sits at the
 * person's unlocked computer does not read a card or wallet number off «Начало».
 */
export function ownPayoutDetailsView(row: PersonPayoutDetailsRow | null, principal: Pick<HumanAuthPrincipal, "narrowDeviceTokenId" | "previewOwnerId">): OwnPayoutDetails {
  const view = payoutDetailsView(row);
  return view === null || !payoutTextMasked(principal) ? view : { text: null, updatedAt: view.updatedAt };
}

/** For the owner's card: the way and where payouts go, of one person. */
export async function readStartForOwner(db: Db, row: PersonRow, now: Date): Promise<{ start: PersonStart | null; payoutDetails: PayoutDetails }> {
  const facts = (await loadStartFacts(db, [row])).get(row.id) ?? EMPTY_FACTS;
  const [payout] = await listPersonPayoutDetails(db, [row.id]);
  return { start: personStart(row, facts, now), payoutDetails: payoutDetailsView(payout ?? null) };
}

/** `accountStart`: the session's own person — never anyone else's. */
export async function readAccountStart(app: Pick<AppContext, "db">, principal: HumanAuthPrincipal, now = new Date()): Promise<AccountStartResponse> {
  const db = app.db;
  const personId = await findPersonIdOfLogin(db, principal.user.id);
  const row = personId === null ? null : await findPersonRowById(db, personId);
  if (row === null) {
    return { person: null, username: principal.user.username, start: null, payoutDetails: null, submitsShift: false, serverNow: now.toISOString() };
  }
  const facts = (await loadStartFacts(db, [row])).get(row.id) ?? EMPTY_FACTS;
  const rights = await listPersonRightRows(db, [row.id]);
  const [payout] = await listPersonPayoutDetails(db, [row.id]);
  return {
    person: { code: row.code, displayName: row.displayName },
    username: principal.user.username,
    start: personStart(row, facts, now),
    payoutDetails: ownPayoutDetailsView(payout ?? null, principal),
    // «Сдаёт смену в системе» (package F): off — the text says today's way, Генгар and «Отчётность».
    submitsShift: rights.some((right) => right.right === "submits_shift"),
    serverNow: now.toISOString(),
  };
}

/** `accountPayoutDetailsSet`: the person writes their own; the audit never carries the text. */
export async function setOwnPayoutDetails(
  app: Pick<AppContext, "db">,
  principal: HumanAuthPrincipal,
  body: AccountPayoutDetailsBody,
  audit: AuditContext,
): Promise<AccountPayoutDetailsResponse> {
  return withAuditTransaction(app, async (db) => {
    const personId = await findPersonIdOfLogin(db, principal.user.id);
    if (personId === null) throw new ConflictError("This login is nobody's in the people registry", { reason: "no_person" });
    const text = body.text.trim();
    const details = text === "" ? null : text;
    const { before } = await upsertPersonPayoutDetails(db, { personId, details, byUserId: principal.user.id });
    await recordAudit({ db }, {
      ...audit,
      eventType: "person.payout_details_set",
      metadata: { personId, cleared: details === null, changed: before !== details },
    });
    const [row] = await listPersonPayoutDetails(db, [personId]);
    return { payoutDetails: payoutDetailsView(row ?? null) };
  });
}
