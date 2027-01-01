import type { WbPageDoc } from "../kinds/page.ts";
import type { WbPulseFan } from "../kinds/pulse.ts";
import type { WbPulsePageDoc, WbPulseStanding } from "../kinds/pulsePage.ts";
import type { WbRowSource } from "../rows.ts";
import { pulseAccessAt, pulsePriority } from "../rules/pulse.ts";
import type { WireRow } from "../types.ts";

/** What the reads of «Пульс» share: a page as they name it, its figures, its fans in their places. */

export interface WbPulsePage { model: string; pageLabel: string; account: string; platform: "fansly" | "onlyfans"; avatar?: string | undefined }

export function pulsePageOf({ label, username, platform, model, avatar }: WbPageDoc): WbPulsePage {
  return { model: model.name, pageLabel: label, account: username ?? label, platform: platform === "onlyfans" ? "onlyfans" : "fansly", ...(avatar !== undefined && { avatar }) };
}

/** The page by its label and its «Пульс»; null — there is none, or it is not this reader's. */
export function pulseBoardOf(rows: WbRowSource, pageLabel: string): { page: WireRow<"page">; board: WbPulsePageDoc; revision: number } | null {
  const page = rows.of("page").find((row) => row.x.label === pageLabel);
  const board = page === undefined ? null : rows.one("pulsePage", page.i);
  return page === undefined || board === null ? null : { page, board: board.x, revision: board.r };
}

/** The standing the answers open with; `everyone` — with the people of the list too. */
export function pulseStandingOf({ total, loaded, legacy, service, awards, zero, legacyTotal, tiers }: WbPulseStanding) {
  return { total, loaded, legacy, service, awards, zero, legacyTotal, tiers };
}
export const pulseEveryoneOf = ({ fans, chats, visibleChats }: WbPulseStanding) => ({ fans, chats, visibleChats });

const compare = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

/** A fan as the lists have them at `at`: what the clock and their presence add to the row. */
function fanOf({ x: { score, last, reading: _reading, contact, otherContact, ...fan } }: WireRow<"pulse">, rank: number | null, seen: Readonly<Record<string, string>>, at: number): WbPulseFan {
  const seenAt = seen[fan.member] ?? null;
  const access = pulseAccessAt(fan.access, seenAt, at);
  return {
    ...fan, ...(last && { lastKind: last.kind }), ...(contact && { contact }), ...(otherContact && { otherContact }),
    rank, seenAt, access, priority: pulsePriority({ score, ...fan, contact, otherContact, access }, seenAt, at),
  };
}

/** The few the page's figures name, by their keys: the same fans in the same places as in the whole list. */
export function pulseNamedOf(rows: WbRowSource, page: WireRow<"page">, named: readonly [member: number, rank: number][], at: number): WbPulseFan[] {
  if (named.length === 0) return [];
  const seen = rows.one("presence", page.i)?.x ?? {};
  const ranks = new Map(named);
  return rows.of("pulse", { roster: true, keys: named.map(([member]) => `${page.i}:${member}`) }).map((row) => fanOf(row, ranks.get(row.x.member) ?? null, seen, at))
    .sort((left, right) => (left.rank ?? 0) - (right.rank ?? 0));
}

/** The page's fans as the list has them at `at`: the active ones by what they spent, then the legacy ones. */
export function pulseFansOf(rows: WbRowSource, page: WireRow<"page">, board: WbPulsePageDoc, at: number): WbPulseFan[] {
  const seen = rows.one("presence", page.i)?.x ?? {};
  const fans = [...rows.of("pulse", { roster: true, pages: [Number(page.i)] })]
    .sort((left, right) => right.x.grossMills - left.x.grossMills || compare(left.x.ref, right.x.ref) || left.x.member - right.x.member);
  const placed = (legacy: boolean, skipped: readonly number[]) => {
    const taken = new Set(skipped);
    let place = 0;
    return fans.filter((row) => (row.x.account === "legacy") === legacy).map((row) => {
      do place += 1; while (taken.has(place));
      return fanOf(row, legacy ? null : place, seen, at);
    });
  };
  return [...placed(false, board.skipped.active), ...placed(true, board.skipped.legacy)];
}
