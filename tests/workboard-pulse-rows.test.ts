import { expect, it } from "vitest";
import { workboardRowsResponseSchema } from "@agency_hub_core/contracts";
import {
  FAN_PULSE_QUEUES, fanPulseListBuilder, fanPulsePreviewsBuilder, fanPulseAheadBuilder, unpackViewer, wbBuild, wbLostBetween, WbRowSet, type WbRowsAnswer, type WbViewer,
} from "@agency_hub_core/shared";
import { pulseKind } from "../apps/runtime/src/workboard/kinds/pulse.ts";
import { pulsePageKind } from "../apps/runtime/src/workboard/kinds/pulsePage.ts";
import type { WbMoment } from "../apps/runtime/src/workboard/moment.ts";
import { readPortion } from "../apps/runtime/src/workboard/portions.ts";
import { contactDesk } from "../apps/workboard/src/screens/fans/pulse/contact/data.ts";
import { workboardRowsAt } from "../packages/demo/fixtures/workboard-rows.ts";

const now = new Date("2026-12-24T09:00:00Z");
const load = (set: WbRowSet, { sets, rows }: WbRowsAnswer) => set.load(sets, rows);

it.each(["owner", "chatter"] as const)("never counts a partial page as whole for %s, even at the same revision", (role) => {
  const rowsAt = workboardRowsAt({ params: {}, query: {}, body: null, now, narrow: false, cookie: () => undefined, role });
  const read = (...need: string[]) => workboardRowsResponseSchema.parse(JSON.parse(JSON.stringify(rowsAt({ need }))));
  const base = read("page", "pulsePage", "presence", "custom");
  const viewer = unpackViewer(base.viewer);
  const original = new WbRowSet();
  load(original, base);
  load(original, read("pulse"));
  const { i, x: { label: pageLabel } } = original.read("page")!.find((page) =>
    original.read("pulse", { pages: [+page.i] })!.some(({ x }) => x.account === "seen" && x.reading))!;
  const board = original.read("pulsePage", { keys: [i] })![0]!;
  const need = { kind: "pulse" as const, pages: [+i] };
  const page = original.read("pulse", need)!;
  const selected = page.find(({ x }) => x.account === "seen" && x.reading)!;
  const fans = page.map((row) => ({ ...row, r: row.r + 1, x: { ...row.x, shift: row === selected, lane: "return" as const,
    reconnect: true, nextCheck: now.toISOString(), lastIn: null, lastOut: null, otherContact: null } }));
  const candidate = fans.find(({ i }) => i === selected.i)!;
  const members = [candidate.x.member];
  const shift = (set: WbRowSet, at = now) => wbBuild(fanPulseAheadBuilder, set, { pageLabel, queue: "shift" }, viewer, at);
  const lines = (set: WbRowSet) => wbBuild(fanPulsePreviewsBuilder, set, { pageLabel, members }, viewer, now);
  const desk = (set: WbRowSet) => wbBuild(contactDesk, set, { labels: [pageLabel] }, viewer, now);
  original.apply(fans);
  const full = wbBuild(fanPulseListBuilder, original, { pageLabel, queue: "shift" }, viewer, now);
  if (!full.ok || full.value?.rows.length !== 1) throw Error("expected one candidate");
  expect(!!full.value.calibration?.reach).toBe(role === "owner");
  const directory = (shiftPlaces: [number, number][]) => {
    const set = new WbRowSet();
    load(set, base);
    set.apply([{ ...board, r: board.r + 1, x: { ...board.x, named: { shift: shiftPlaces }, counts: { ...board.x.counts, shift: shiftPlaces.length } } }]);
    return set;
  };
  const set = directory([[candidate.x.member, full.value.rows[0]!.rank!]]);
  const byKey = { kind: "pulse" as const, keys: [candidate.i] };
  expect(shift(set)).toEqual({ ok: false, needs: [{ ...byKey, roster: true }] });
  set.load([byKey], [candidate]);
  expect(shift(set)).toMatchObject({ ok: true, value: { rows: full.value.rows } });
  const short = shift(set);
  expect(short.ok && short.value?.calibration?.reach).toBeUndefined();
  expect(lines(set)).toEqual(lines(original));
  expect(shift(set, new Date(now.getTime() - 1))).toMatchObject({ ok: true, value: null });
  expect(desk(set).ok).toBe(false);
  set.load([need], fans);
  set.load([byKey], [candidate]);
  expect(desk(set)).toEqual(desk(original));
  expect(shift(set)).toMatchObject({ ok: true, value: null });
  expect(wbBuild(fanPulseListBuilder, set, { pageLabel }, viewer, now)).toEqual(wbBuild(fanPulseListBuilder, original, { pageLabel }, viewer, now));

  // A complete roster is not a complete conversation view. Through protects deletions,
  // but must allow a full response to fill the missing reading at an unchanged revision.
  const roster = directory([]);
  const through = Math.max(...fans.map((row) => row.r));
  const list = { kind: "pulse" as const, through, seen: new Set(fans.map((row) => row.i)) };
  const brief = fans.map((row) => row.x.reading ? { ...row, x: { ...row.x, reading: null } } : row);
  expect(wbBuild(fanPulseListBuilder, roster, { pageLabel }, viewer, now)).toEqual({ ok: false, needs: [{ ...need, roster: true }] });
  roster.load([need], brief, list);
  expect(lines(roster)).toEqual(lines(original));
  expect(wbBuild(fanPulseListBuilder, roster, { pageLabel }, viewer, now)).toEqual(wbBuild(fanPulseListBuilder, original, { pageLabel }, viewer, now));
  expect(desk(roster).ok).toBe(false);
  roster.load([need], fans, list);
  roster.apply(brief);
  expect(desk(roster)).toEqual(desk(original));
  roster.apply([{ k: "pulse", i: candidate.i, r: through + 1, del: 1 }]);
  roster.load([need], fans, list);
  expect(roster.read("pulse", byKey)).toEqual([]);

  const empty = directory([]);
  expect(shift(empty)).toMatchObject({ ok: true, value: { rows: [] } });
  empty.apply([candidate]);
  expect(shift(empty)).toMatchObject({ ok: true, value: null });
  const ahead = directory([[candidate.x.member, 1]]);
  ahead.load([byKey], [{ ...candidate, r: 100 }]);
  expect(shift(ahead)).toMatchObject({ ok: true, value: null });
  expect(wbBuild(fanPulseAheadBuilder, ahead, { pageLabel, queue: "shift" }, viewer, now, "c:100.w:1"))
    .toMatchObject({ ok: true, value: { queue: "shift", rows: [{ member: candidate.x.member }] } });
  const removed = directory([[candidate.x.member, 1]]);
  removed.apply([{ k: "pulse", i: candidate.i, r: candidate.r + 1, del: 1 }]);
  removed.load([byKey], [candidate]);
  expect(shift(removed)).toMatchObject({ ok: true, value: null });
});

it("takes only this viewer's patch and waits for the last independent portion, even after a live deletion", async () => {
  const viewer: WbViewer = {
    userId: 7, role: "chatter", owner: false, personId: null, ownLogins: new Set([7]),
    pages: new Set([10, 12]), chatPages: new Set([10, 12]), assignedPages: new Set([10, 12]), customsPages: new Set(),
    reportUsers: new Set([7]), cardLogins: new Set(), ledPages: new Set(), sourceBindings: new Set(),
    teamPages: new Set(), teamLogins: new Set(), relatedPages: new Map([[10, new Set([10])]]),
  };
  const before = { ...viewer, relatedPages: new Map([[10, new Set([10, 12])]]) };
  expect(wbLostBetween(before, viewer)).toEqual([{ pages: [10] }]);
  const queues = { base: 0, own: [{ logins: [7], value: 1 << FAN_PULSE_QUEUES.indexOf("shift") }], beside: null };
  const tally = { legacy: false, gross: 900, queues, share: null, contacts: null, peerWeeks: [] };
  const tallies = [{ ...tally, member: 1, service: true, gross: 1000 }, { ...tally, member: 2 }];
  const db = { execute: async () => ({ rows: [{ id: "10", tallies }] }) };
  const [stored] = await pulsePageKind.compute(db as never, ["10"], now);
  const directory = { ...stored!, rev: 1 };
  expect(pulsePageKind.forViewer(directory, viewer)).toMatchObject({ counts: { shift: 1 }, named: { shift: [[2, 2]] } });
  expect(pulsePageKind.forViewer(directory, { ...viewer, userId: 8 })).toMatchObject({ counts: { shift: 0 }, named: { shift: [] } });
  const many = Array.from({ length: 61 }, (_, member) => ({ ...tally, member }));
  const large = { execute: async () => ({ rows: [{ id: "10", tallies: many }] }) };
  const [big] = await pulsePageKind.compute(large as never, ["10"], now);
  expect(pulsePageKind.forViewer({ ...big!, rev: 1 }, viewer)).not.toHaveProperty("named.shift");

  const moment = { kinds: new Map([["pulse", { schema: pulseKind.schema, filledFrom: "2026-01-01" }]]) } as unknown as WbMoment;
  const patch = {
    base: {}, own: [{ logins: [7], value: { author: "mine" } }, { logins: [8], value: { author: "private" } }],
    beside: { contacts: [12], busy: [], answers: [{ contact: 12, elsewhere: false, base: { author: "private" }, own: [] }] },
  };
  const doc = { fan: { metrics: {}, author: null }, patch };
  const rows = [1, 2, 3].map((id) => ({
    kind: "pulse", key: "10:" + id, rev: "1", page_id: "10", user_id: null, day: null, doc, owner_doc: null,
    audience: { chatPages: [id === 2 ? 11 : 10] },
  }));
  const read = (ask: Parameters<typeof readPortion>[3]) => {
    const tx = { execute: async () => ({ rows: rows.filter((row) => ask.after === null || row.key > ask.after) }) };
    return readPortion(tx as never, { viewer, only: null }, moment, ask, { bytes: 1_000_000, rows: 1 });
  };
  const set = new WbRowSet();
  const part = { pages: [10] };
  const first = await read({ needs: [{ kind: "pulse", ...part }], after: null });
  set.load(first.sets, first.rows);
  expect(set.read("pulse", part)).toBeNull();
  set.apply([{ k: "pulse", i: "10:1", r: 2, del: 1 }]);
  const last = await read(first.rest!);
  expect(last.rest).toBeNull();
  expect(JSON.stringify([...first.rows, ...last.rows])).not.toContain("private");
  set.load(last.sets, last.rows);
  expect(set.read("pulse", part)).toMatchObject([{ i: "10:3", x: { author: "mine" } }]);
});
