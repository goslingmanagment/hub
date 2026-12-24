import { FAN_PULSE_QUEUES, PULSE_STANDING, SPENDER_TIERS, spenderTierOf, type WbPulseContacts, type WbPulsePageDoc } from "@agency_hub_core/shared";
import { sql } from "drizzle-orm";

import { pulsePausesBeside, pulsePaymentTests, sumPulseShares, type PulsePause } from "../../services/fan-pulse-calibration.ts";
import { DAY, midnightOf } from "../../services/fan-pulse-metrics.ts";
import { contactReport } from "../../services/fan-pulse-report.ts";
import type { WbKind } from "../kind.ts";
import { forReader, type PulseReaders } from "../pulse-readers.ts";
import type { PulseTally } from "./pulse.ts";

interface PulsePageStored extends Omit<WbPulsePageDoc, "counts" | "calibration" | "contacts"> {
  /** How many are in each queue for whoever none of `apart` is about. */
  counts: number[];
  /** The fans whose queues are the reader's own. */
  apart: PulseReaders<number>[];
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
    const pages = await db.execute<{ id: string; tallies: PulseTally[] }>(sql`
      select p.id, coalesce(jsonb_agg(r.doc -> 'tally') filter (where r.key is not null), '[]') as tallies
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
    for (const queues of apart) add(all, forReader(queues, pageId!, viewer));
    const open = viewer.relatedPages.get(pageId!);
    const beside = (weeks: PulseTally["peerWeeks"]) => weeks.reduce((mask, [page, active]) => (open?.has(page) ? mask | active : mask), 0);
    return {
      ...figures,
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

function figuresOf(tallies: readonly PulseTally[], calibratedAt: number): PulsePageStored {
  // The order of the list (`pulseMembers`, `pulseFansOf`).
  const ordered = [...tallies].sort((left, right) => right.gross - left.gross || (left.ref < right.ref ? -1 : 1));
  const standing = (legacy: boolean) => ordered.filter((one) => one.legacy === legacy);
  const place = (one: PulseTally) => !one.service && !one.award && one.gross > 0;
  const skipped = (list: PulseTally[]) => list.flatMap((one, i) => (place(one) ? [] : [i + 1]));
  const [active, legacy] = [standing(false), standing(true)];
  const [loaded, gone] = [active.slice(0, PULSE_STANDING), legacy.slice(0, PULSE_STANDING)];
  const fans = [...loaded, ...gone].filter(place);

  const counts = FAN_PULSE_QUEUES.map(() => 0);
  const own = (queues: PulseReaders<number>) => queues.own.length > 0 || queues.beside !== null;
  for (const { queues } of fans) if (!own(queues)) add(counts, queues.base);
  const shared = fans.flatMap(({ share, peerWeeks }) => (share === null ? [] : [{ share, peerWeeks }]));
  return {
    total: active.length, loaded: loaded.length, legacy: gone.filter(place).length, legacyTotal: legacy.length,
    service: loaded.filter((one) => one.service).length, awards: loaded.filter((one) => !one.service && one.award).length,
    zero: loaded.filter((one) => !one.service && !one.award && one.gross <= 0).length,
    tiers: SPENDER_TIERS.map(({ name }) => {
      const tier = loaded.filter((one) => spenderTierOf(one.gross) === name);
      const total = tier.length;
      return { total, unavailable: total - tier.filter((one) => place(one) && one.seen).length };
    }),
    fans: fans.length, chats: fans.filter((one) => one.chat).length, visibleChats: fans.filter((one) => one.seen && one.chat).length,
    skipped: { active: skipped(loaded), legacy: skipped(gone) },
    counts, apart: fans.flatMap(({ queues }) => (own(queues) ? [queues] : [])),
    calibration: sumPulseShares(shared.map((one) => one.share), calibratedAt),
    pauses: shared.flatMap(({ share, peerWeeks }) => (share.pauses.length === 0 ? [] : [{ pauses: share.pauses, peerWeeks }])),
  };
}
