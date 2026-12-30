import { FAN_PULSE_QUEUES, SPENDER_TIERS, spenderTierOf, WB_NEED_KEYS_MAX, WB_PULSE_NAMED, type WbPulseContacts, type WbPulsePageDoc } from "@agency_hub_core/shared";
import { sql } from "drizzle-orm";

import { pulsePausesBeside, pulsePaymentTests, sumPulseShares, type PulsePause } from "../../services/fan-pulse-calibration.ts";
import { DAY, midnightOf } from "../../services/fan-pulse-metrics.ts";
import { contactReport } from "../../services/fan-pulse-report.ts";
import type { WbKind } from "../kind.ts";
import { forReader, type PulseReaders } from "../pulse-readers.ts";
import type { PulseTally } from "./pulse.ts";

const NAMED = WB_PULSE_NAMED.map((queue) => ({ queue, at: FAN_PULSE_QUEUES.indexOf(queue) }));
const mask = NAMED.reduce((bits, { at }) => bits | (1 << at), 0);
type Place = [member: number, rank: number];
type Placed = PulseTally & { member: number };

interface PulsePageStored extends Omit<WbPulsePageDoc, "named" | "counts" | "calibration" | "contacts"> {
  /** How many are in each queue for whoever none of `apart` is about. */
  counts: number[];
  /** The fans whose queues are the reader's own. */
  apart: (PulseReaders<number> & { place?: Place })[];
  calibration: Omit<NonNullable<WbPulsePageDoc["calibration"]>, "paymentTests">;
  /** What the payment tests are made of, a list a fan, with the weeks each was active on another page: it counts for whoever has that page open. */
  pauses: { pauses: PulsePause[]; peerWeeks: PulseTally["peerWeeks"] }[];
}

/**
 * The figures of a page's «Пульс», a row a page: how many are in each queue, the standings, and how the rule would have done
 * on the page's own past. Added up of what each fan's row left for it (`PulseTally`), so a message costs one fan's
 * computation and a sum.
 */
export const pulsePageKind: WbKind<PulsePageStored, { contacts: WbPulseContacts } | null> = {
  kind: "pulsePage",
  lane: "chat",
  stage: 3,
  schema: 4,
  inputs: [
    { rows: "pulse", keysOf: async (changes) => [...new Set(changes.map((change) => change.key.split(":")[0]!))] },
    { table: "pages", keysOf: async (marks) => marks.map((mark) => String(mark.rowId)) },
  ],
  async compute(db, keys, now) {
    const midnight = midnightOf(now.getTime());
    const pages = await db.execute<{ id: string; tallies: Placed[] }>(sql`
      select p.id, coalesce(jsonb_agg((r.doc -> 'tally') || jsonb_build_object('member', split_part(r.key, ':', 2)::bigint)) filter (where r.key is not null), '[]') as tallies
        from pages p left join wb_rows r on r.kind = 'pulse' and r.page_id = p.id and not r.deleted
       where p.status = 'active' and p.deleted_at is null and p.platform in ('fansly', 'onlyfans') and p.id = any(${sql.param([...keys])}::bigint[]) group by p.id`);
    return pages.rows.map(({ id, tallies }) => ({
      key: String(id), pageId: Number(id), userId: null, day: null, doc: figuresOf(tallies, midnight), ownerDoc: contactsOf(tallies, midnight),
      audience: { chatPages: [Number(id)] }, dueAt: new Date(midnight + DAY),
    }));
  },
  async allKeys(db) {
    const result = await db.execute<{ key: string }>(sql`
      select id::text as key from pages where status = 'active' and deleted_at is null and platform in ('fansly', 'onlyfans')`);
    return result.rows.map((row) => row.key);
  },
  forViewer({ doc: { counts, apart, calibration, pauses, ...figures }, ownerDoc, pageId }, viewer): WbPulsePageDoc {
    const all = [...counts];
    const short = NAMED.map(({ queue, at }) => ({ queue, at, people: [] as Place[] }));
    for (const queues of apart) {
      const bits = forReader(queues, pageId!, viewer);
      add(all, bits);
      if (queues.place) for (const { at, people } of short) if (bits & (1 << at)) people.push(queues.place);
    }
    const open = viewer.relatedPages.get(pageId!);
    const beside = (weeks: PulseTally["peerWeeks"]) => weeks.reduce((mask, [page, active]) => (open?.has(page) ? mask | active : mask), 0);
    return {
      ...figures,
      // Only a complete queue of at most one group of keys. An empty array confirms an empty queue.
      named: Object.fromEntries(short.flatMap(({ queue, at, people }) =>
        people.length === all[at] && people.length <= WB_NEED_KEYS_MAX ? [[queue, people]] : [])),
      counts: Object.fromEntries(FAN_PULSE_QUEUES.map((queue, i) => [queue, all[i]!])) as WbPulsePageDoc["counts"],
      calibration: { ...calibration, paymentTests: pulsePaymentTests(pauses.map((fan) => pulsePausesBeside(fan.pauses, beside(fan.peerWeeks)))) },
      ...ownerDoc,
    };
  },
};

function add(counts: number[], queues: number): void {
  for (let i = 0; i < counts.length; i += 1) if (queues & (1 << i)) counts[i]! += 1;
}

/** Null — some fan's row was computed before their words were counted. */
function contactsOf(tallies: readonly Partial<Pick<PulseTally, "contacts">>[], at: number) {
  const known = tallies.map((one) => one.contacts);
  return known.includes(undefined) ? null : { contacts: contactReport(known.flatMap((tries) => (tries == null ? [] : [tries])), at) };
}

function figuresOf(tallies: readonly Placed[], calibratedAt: number): PulsePageStored {
  // The order of the list (`pulseMembers`, `pulseFansOf`).
  const ordered = [...tallies].sort((left, right) => right.gross - left.gross || (left.ref < right.ref ? -1 : left.ref > right.ref ? 1 : left.member - right.member));
  const standing = (legacy: boolean) => ordered.filter((one) => one.legacy === legacy);
  const place = (one: PulseTally) => !one.service && !one.award && one.gross > 0;
  const skipped = (list: PulseTally[]) => list.flatMap((one, i) => (place(one) ? [] : [i + 1]));
  const [active, legacy] = [standing(false), standing(true)];
  // Count every eligible fan before any queue is paginated, including the lowest spenders.
  const fans = ordered.filter(place);

  const counts = FAN_PULSE_QUEUES.map(() => 0);
  const own = (queues: PulseReaders<number>) => queues.own.length > 0 || queues.beside !== null;
  const named = ({ base, own }: Pick<PulseReaders<number>, "base" | "own">) => (base & mask) || own.some(({ value }) => value & mask);
  // Keep the address inside apart, never among the fields spread into the public figures. The reader's
  // own mask decides both the count and membership. The active standing includes the skipped accounts.
  const apart: PulsePageStored["apart"] = [];
  for (const [i, fan] of active.entries()) {
    if (!place(fan)) continue;
    const { queues, member } = fan;
    if (named(queues) || queues.beside?.answers.some(named)) apart.push({ ...queues, place: [member, i + 1] });
    else if (own(queues)) apart.push(queues);
    else add(counts, queues.base);
  }
  for (const fan of legacy) {
    if (!place(fan)) continue;
    if (own(fan.queues)) apart.push(fan.queues);
    else add(counts, fan.queues.base);
  }
  const shared = fans.flatMap(({ share, peerWeeks }) => (share === null ? [] : [{ share, peerWeeks }]));
  return {
    total: active.length, loaded: active.length, legacy: legacy.filter(place).length, legacyTotal: legacy.length,
    service: active.filter((one) => one.service).length, awards: active.filter((one) => !one.service && one.award).length,
    zero: active.filter((one) => !one.service && !one.award && one.gross <= 0).length,
    tiers: SPENDER_TIERS.map(({ name }) => {
      const tier = active.filter((one) => spenderTierOf(one.gross) === name);
      const total = tier.length;
      return { total, unavailable: total - tier.filter((one) => place(one) && one.seen).length };
    }),
    fans: fans.length, chats: fans.filter((one) => one.chat).length, visibleChats: fans.filter((one) => one.seen && one.chat).length,
    skipped: { active: skipped(active), legacy: skipped(legacy) },
    counts, apart,
    calibration: sumPulseShares(shared.map((one) => one.share), calibratedAt),
    pauses: shared.flatMap(({ share, peerWeeks }) => (share.pauses.length === 0 ? [] : [{ pauses: share.pauses, peerWeeks }])),
  };
}
