import type { SaleDisputeResponse } from "@agency_hub_core/contracts";

/**
 * The owner's dispute window's rules, pure: whether the case is settled (no presses then), and what the owner's own split
 * says while it is typed. Disputes.tsx draws them.
 */

export type Outcome = SaleDisputeResponse["outcomes"][number];

/**
 * Settled: a decision stands and no question of it waits. A dispute or an appeal over a chatters' move or Gengar's verdict
 * keeps the case open (that decision is what is disputed), and so does a sale given to the pot with no claim and no word yet.
 */
export function disputeSettled(data: Pick<SaleDisputeResponse, "decision" | "claims">): boolean {
  return data.decision !== null && !data.claims.some((claim) => claim.state === "asked" || claim.state === "owner");
}

/** What the owner's own split says: the first side's whole percent, or why not (the ready answer's own label for 0 and 100). */
export function splitOf(data: SaleDisputeResponse, input: { editedUserId: number; raw: string }): { first: number | null; error: string | null } {
  const [a, b] = data.parties;
  const text = input.raw.trim();
  if (text === "" || a === undefined || b === undefined) return { first: null, error: null };
  if (!/^\d+$/.test(text) || Number(text) > 100) return { first: null, error: "Введите целое число от 1 до 99" };
  const typed = Number(text);
  const other = input.editedUserId === a.userId ? b.userId : a.userId;
  if (typed === 0 || typed === 100) {
    const whole = typed === 100 ? input.editedUserId : other;
    const ready = data.outcomes.find((one) => one.outcome === "give" && one.shares[0]?.userId === whole);
    return { first: null, error: `${typed}% это готовый ответ выше${ready === undefined ? "" : `: «${ready.label}»`}` };
  }
  const first = input.editedUserId === a.userId ? typed : 100 - typed;
  const gives = splitPreview(data.sale?.netMills ?? 0, [{ userId: a.userId, percent: first }, { userId: b.userId, percent: 100 - first }]);
  // Hub refuses a share of $0 (`shares_zero_mills`): said before the press.
  if ((data.sale?.netMills ?? 0) !== 0 && gives.some((give) => give.mills === 0)) return { first: null, error: "Сумма слишком мала: такая доля выйдет в $0.00" };
  return { first, error: null };
}

/** What each side's percent comes to, for the live preview: the largest remainder, as Hub splits a decision (Hub's own split counts). */
export function splitPreview(net: number, shares: ReadonlyArray<{ userId: number; percent: number }>): Array<{ userId: number; mills: number }> {
  const size = Math.abs(net);
  const sign = net < 0 ? -1 : 1;
  const parts = shares.map((share) => ({ userId: share.userId, base: Math.floor((size * share.percent) / 100), rest: (size * share.percent) % 100 }));
  let left = size - parts.reduce((sum, part) => sum + part.base, 0);
  for (const part of [...parts].sort((a, b) => b.rest - a.rest || a.userId - b.userId)) {
    if (left <= 0) break;
    part.base += 1;
    left -= 1;
  }
  return parts.map((part) => ({ userId: part.userId, mills: sign * part.base }));
}

