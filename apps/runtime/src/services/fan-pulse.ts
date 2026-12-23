import type { FanPulseHistory, FanPulseList, FanPulsePage } from "@agency_hub_core/contracts";
import { listPulsePages, pulseAccounts, pulseConversation, pulseTalks, type PulsePage } from "@agency_hub_core/db";
import { millsToNumber, SPENDER_TIERS, spenderTierOf } from "@agency_hub_core/shared";
import type { AppContext } from "../bootstrap.ts";
import type { AuthPrincipal } from "./auth.ts";
import { NotFoundError } from "./errors.ts";
import { calibratePulse, peerWeekBounds } from "./fan-pulse-calibration.ts";
import { pulseRow } from "./fan-pulse-rules.ts";
import { reactivationAccess } from "./fan-sources.ts";

function describe({ model, pageLabel, platform, account }: PulsePage): FanPulsePage {
  return { model, pageLabel, platform, account };
}

export async function pulsePages(app: AppContext, principal: AuthPrincipal) {
  const { scope } = await reactivationAccess(app, principal);
  return { pages: (await listPulsePages(app.db, scope)).map(describe) };
}

/** No binding-only grants and no browser-supplied scope. Do this before taking an analytics slot. */
export async function pulsePageFor(app: AppContext, principal: AuthPrincipal, label: string) {
  const { scope, user } = await reactivationAccess(app, principal);
  const pages = await listPulsePages(app.db, scope);
  const page = pages.find((candidate) => candidate.pageLabel === label);
  if (!page) throw new NotFoundError("No such page");
  return { page, user, related: pages.map((p) => p.id) };
}

export async function pulseList(app: AppContext, page: PulsePage, user: number, related: number[]): Promise<FanPulseList> {
  // A reply, payment or task completion arriving mid-read must not appear on just one side of the decision.
  const { now, accounts, eligible, talks } = await app.db.transaction(async (tx) => {
    const now = Date.now();
    const accounts = await pulseAccounts(tx, page.id, user, related, peerWeekBounds(now));
    const eligible = accounts.filter((a) => !a.service && !a.award && millsToNumber(a.gross) > 0);
    const conversations = eligible.flatMap((a) => a.conversation && !a.legacy ? [a.conversation] : []);
    const talks = new Map((await pulseTalks(tx, page.id, conversations, user)).map((row) => [row.conversation, row]));
    return { now, accounts, eligible, talks };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
  const live = accounts.filter((a) => !a.legacy);
  const rows = eligible.map((a) => pulseRow(a, a.conversation ? talks.get(a.conversation) : undefined, now));
  const tiers = SPENDER_TIERS.map(({ name }) => {
    const total = live.filter((a) => spenderTierOf(millsToNumber(a.gross)) === name).length;
    const available = rows.filter((r) => r.account === "seen" && spenderTierOf(r.grossMills) === name).length;
    return { total, unavailable: total - available };
  });
  return {
    page: describe(page), asOf: new Date(now).toISOString(),
    total: live[0]?.total ?? 0, loaded: live.length, legacy: eligible.filter((a) => a.legacy).length,
    service: live.filter((a) => a.service).length, awards: live.filter((a) => !a.service && a.award).length,
    zero: live.filter((a) => !a.service && !a.award && millsToNumber(a.gross) <= 0).length,
    legacyTotal: accounts.find((a) => a.legacy)?.total ?? 0, rows, tiers, calibration: calibratePulse(eligible, talks, now),
  };
}

export async function pulseHistory(app: AppContext, page: PulsePage, member: number, before?: string): Promise<FanPulseHistory> {
  const result = await pulseConversation(app.db, page.id, member, before);
  if (!result) throw new NotFoundError("No such conversation");
  return {
    member, before: result.before, asOf: new Date().toISOString(),
    messages: result.rows.map(({ id, at, kind, sender, text, media, price }) => ({
      id, kind, sender, text, media, at: new Date(at).toISOString(), priceMills: price === null ? null : millsToNumber(price),
    })),
  };
}
