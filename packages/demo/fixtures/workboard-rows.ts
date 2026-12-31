import type { KernelOperationResponse, WorkboardSnapshot } from "@agency_hub_core/contracts";
import {
  journalOfSale, journalOfShift, packViewer, parseWbNeed, salesCardLogins, unpackViewer, WB_KIND_LANES, wbBuild, WbRowSet, wbNeedText, type WbBuilder, type WbCursor, type WbEvent, type WbHealth, type WbKindName, type WbNeed, type WbRowsState, type WbSaleDoc, type WbShiftQualityDoc,
  type WireChange, type WireRow,
} from "@agency_hub_core/shared";

import { demoPageAvatar } from "../avatars.ts";
import { demoError, type DemoHandlers, type DemoReply, type DemoRequest } from "../core.ts";
import { DEMO_CHATTERS, DEMO_MODELS, DEMO_PAGES } from "../world.ts";
import { fansRows } from "./rows-fans.ts";
import { homeRows } from "./rows-home.ts";
import { moneyRows } from "./rows-money.ts";
import { boardRows, reportRows } from "./rows-report.ts";
import { shiftsRows } from "./rows-shifts.ts";
import { teamRows } from "./rows-team.ts";
import { readerOf, waitingRows } from "./rows-waiting.ts";
import { answerOf, pageIdOf, type DemoRows } from "./rows.ts";
import { shellHandlers } from "./shell.ts";
import { teamViewerPages } from "./team-world.ts";
import { todayHandlers } from "./today.ts";
import { workboardLiveHandlers } from "./workboard-live.ts";

/**
 * The rows Workboard is made of: the page comes with its snapshot, `rows` and the stream answer, and a write is in the rows by
 * the time it is answered. The cookie `hub-demo-rows`, beside any role and scenario, says what is the matter with them:
 * `checking`, `behind`, `ledger` — what the header says of the data's age; `part` — the page comes with its frame alone, and
 * the rest is asked for.
 */

const EPOCH = "demo";
const meOf = (request: DemoRequest) => answerOf(shellHandlers, "me", request)!;

/** Every kind the demo has rows of; of the others Hub says «absent». */
const KINDS: DemoRows = {
  page: (request) => {
    const mine = new Set(meOf(request).user.assignedPages.map(({ id }) => id));
    return DEMO_PAGES.filter(({ id }) => mine.has(id)).map((page) => {
      const order = DEMO_MODELS.findIndex(({ slug }) => slug === page.modelSlug);
      const avatar = demoPageAvatar(page.label);
      return {
        i: String(page.id), p: page.id,
        x: {
          label: page.label, platform: page.platform, username: page.username, displayName: page.displayName,
          model: { id: DEMO_MODELS[order]!.id, slug: page.modelSlug, name: page.modelName, order },
          ...(avatar !== undefined && { avatar }),
        },
      };
    });
  },
  ...waitingRows,
  ...fansRows,
  ...shiftsRows,
  ...teamRows,
  ...reportRows,
  ...moneyRows,
  ...homeRows,
};
/** What ChatGoose's frame is given (`scope=narrow`; the runtime's workboard/depths.ts). */
const NARROW: readonly WbKindName[] = ["page", "sourceHealth", "customBoard", "custom", "finding", "reportCard", "report", "ledgerPay", "ledgerReport"];
const heardBy = ({ query }: DemoRequest, kind: WbKindName) => query.scope !== "narrow" || NARROW.includes(kind);
/** What the page always comes with (Hub's snapshot of a screen without rows of its own). */
const FRAME: readonly WbKindName[] = ["page", "person", "sourceHealth"];

// ── the rows, changing in memory ─────────────────────────────────────────────

let revision = 1;
const cursorNow = (): WbCursor => `c:${revision}.w:${revision}`;
/** The revision a row last changed at, by kind and key; none — it has not. */
const changedAt = new Map<string, number>();
const nameOf = ({ k, i }: Pick<WireRow, "k" | "i">) => `${k}:${i}`;

function rowsOf(request: DemoRequest, kinds = Object.keys(KINDS) as WbKindName[]): WireRow[] {
  return kinds.flatMap((k) => KINDS[k]!(request).map((row) => ({ ...row, k, r: changedAt.get(nameOf({ k, i: row.i })) ?? 1 }) as WireRow));
}

/**
 * An answer of Hub's made of the rows by the builder of the screens, for this reader: the two cannot say different things.
 * `rows` it reads must not be made of that very answer.
 */
export function builtOf<Query, Answer>(builder: WbBuilder<Query, Answer>, request: DemoRequest, query: Query): Answer {
  const set = new WbRowSet();
  const loaded = new Set<WbKindName>();
  const built = wbBuild(builder, {
    read: (kind, where) => {
      if (!loaded.has(kind)) set.load([{ kind }], KINDS[kind] === undefined ? [] : rowsOf(request, [kind]));
      loaded.add(kind);
      return set.read(kind, where);
    },
  }, query, unpackViewer(viewerOf(request)), request.now);
  if (!built.ok) throw new Error(`demo: ${builder.operation} lacks rows`);
  return built.value;
}

interface Listener {
  request: DemoRequest;
  tell: (event: WbEvent) => void;
  /** The boards of «Отчёт» as this tab was last told of them, by shift: their checks are answered by the clock, not by a write. */
  boards: Map<string, string>;
}

/** The open streams: whose, and how they are told. */
const listeners = new Set<Listener>();

/** The stream of one tab, after its first events; the answer ends it. */
export function workboardListen(request: DemoRequest, tell: (event: WbEvent) => void): () => void {
  const listener = { request, tell, boards: new Map(boardRows(request).map(({ i, x }) => [i, JSON.stringify(x)])) };
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Every tab hears of a change, of its own rows or not: the cursor is one for all. */
function tellAll(frames: readonly { listener: Listener; changes: WireChange[] }[], now: Date): void {
  if (frames.every(({ changes }) => changes.length === 0)) return;
  const prev = cursorNow();
  revision += 1;
  for (const { listener, changes } of frames) {
    for (const change of changes) {
      changedAt.set(nameOf(change), revision);
      if (change.k === "report" && listener.boards.has(change.i) && "x" in change) listener.boards.set(change.i, JSON.stringify(change.x));
    }
    listener.tell({ t: "rows", prev, cursor: cursorNow(), changes: changes.filter(({ k }) => heardBy(listener.request, k)), at: now.toISOString() });
  }
}

/** What the clock has changed on the boards since: Hub's and Gengar's answers to a hand-in (the plugin's timer). */
export function workboardPlay(now: Date): void {
  tellAll([...listeners].map((listener) => ({
    listener,
    changes: boardRows({ ...listener.request, now }).filter(({ i, x }) => listener.boards.get(i) !== JSON.stringify(x)).map((row) => ({ ...row, k: "report", r: revision + 1 }) as WireChange),
  })), now);
}

/**
 * A write of the demo's world: every open tab is told which of its rows are others for it, and the answer says from which
 * cursor on they are, as Hub does.
 */
export function workboardWrite<Answer>(request: DemoRequest, write: () => Answer): { answer: Answer; cursor: WbCursor } {
  // As text: the fixtures change what they keep in place.
  const look = () => new Map([...listeners].map((listener) =>
    [listener, new Map(rowsOf({ ...listener.request, now: request.now }).map((row) => [nameOf(row), { row, said: JSON.stringify(row.x) }]))]));
  const before = look();
  const answer = write();
  const frames = [...look()].map(([listener, rows]) => {
    const old = before.get(listener)!;
    const changes: WireChange[] = [
      ...[...rows].flatMap(([name, { row, said }]) => (old.get(name)?.said === said ? [] : [{ ...row, r: revision + 1 }])),
      ...[...old].flatMap(([name, { row: { k, i } }]) => (rows.has(name) ? [] : [{ k, i, r: revision + 1, del: 1 as const }])),
    ];
    return { listener, changes };
  });
  tellAll(frames, request.now);
  return { answer, cursor: cursorNow() };
}

// ── what Hub answers ─────────────────────────────────────────────────────────

function viewerOf(request: DemoRequest) {
  const { user, teams } = meOf(request);
  const owner = user.role === "owner";
  const assigned = new Set(user.assignedPages.map(({ id }) => id));
  const labels = teamViewerPages(request);
  const pages = owner || labels === null ? null : new Set(labels.map(pageIdOf));
  const ledModels = new Set(DEMO_MODELS.filter(({ id }) => teams?.lead.includes(id)).map(({ slug }) => slug));
  // The demo's team lead decides on every page of theirs (matters.ts); a chatter who leads, on those of the led models.
  const led = user.role === "team_lead" ? assigned : new Set(DEMO_PAGES.filter(({ modelSlug }) => ledModels.has(modelSlug)).map(({ id }) => id));
  const models = new Set(user.assignedPages.map(({ modelSlug }) => modelSlug));
  const teamPages = new Set(owner ? [] : DEMO_PAGES.filter(({ modelSlug }) => models.has(modelSlug)).map(({ id }) => id));
  return packViewer({
    userId: user.id, role: user.role, ownLogins: new Set([user.id]), personId: readerOf(request)?.id ?? null, owner, pages, assignedPages: owner ? null : assigned,
    // A chatter who leads the customs sees every page's (wb-customs.ts).
    chatPages: pages, customsPages: request.cookie?.("hub-demo-customs-as") === "lead" ? null : pages, reportUsers: new Set([user.id]), ledPages: led, cardLogins: new Set(), sourceBindings: owner ? null : new Set(),
    teamPages, teamLogins: new Set(DEMO_CHATTERS.filter((chatter) => chatter.pages.some((label) => teamPages.has(pageIdOf(label)))).map(({ id }) => id)), relatedPages: new Map(),
  });
}

function healthOf({ rows, now }: DemoRequest): WbHealth {
  const asOf = new Date(now.getTime() - 25 * 60_000).toISOString();
  return {
    unverified: rows === "checking" ? (Object.keys(KINDS) as WbKindName[]).map((kind) => ({ kind, asOf })) : [], rebuilding: [],
    ledger: rows === "ledger" ? { ok: false, asOf } : { ok: true, asOf: null },
  };
}

/** The rows as this reader has them at this moment, for any number of cuts: a cut costs a hundredth of making them. */
function rowsAt(request: DemoRequest): (needs: readonly WbNeed[], journal: boolean, path: string) => WbRowsState {
  const have = new WbRowSet();
  have.load((Object.keys(KINDS) as WbKindName[]).map((kind) => ({ kind })), rowsOf(request));
  const viewer = viewerOf(request);
  const reader = unpackViewer(viewer);
  return (needs, journal, path) => {
    const found = needs.map((need) => ({ need, rows: have.read(need.kind, need) }));
    const rows = new Map(found.flatMap((part) => part.rows ?? []).map((row) => [nameOf(row), row]));
    const details = new Set(needs.flatMap((need) => need.kind === "shiftQuality" ? need.keys ?? [] : []));
    const all = [...rows.values()];
    const selected = salesCardLogins(path, all);
    const visible = all.map((row): WireRow =>
      journal && row.k === "sale" ? { ...row, x: journalOfSale(row.x as WbSaleDoc) }
        : journal && row.k === "shiftQuality" && row.u !== undefined && !reader.ownLogins.has(row.u) && !selected.has(row.u) && !details.has(row.i)
          ? { ...row, x: journalOfShift(row.x as WbShiftQualityDoc, row.u, reader) } : row);
    return {
      schema: 1, build: "demo", cut: "demo", epoch: EPOCH, cursor: cursorNow(), now: request.now.toISOString(), viewer, rights: request.role,
      rows: visible, sets: found.filter((part) => part.rows !== null).map(({ need }) => need),
      absent: found.filter((part) => part.rows === null).map(({ need }) => need), health: healthOf(request),
    };
  };
}

const EVERYTHING = (Object.keys(WB_KIND_LANES) as WbKindName[]).map((kind): WbNeed => ({ kind }));

/** What the page comes with. */
export function workboardSnapshot(request: DemoRequest, path = ""): WorkboardSnapshot {
  const nav = answerOf(workboardLiveHandlers, "workboardNav", request)!;
  const kinds = request.rows === "part" ? FRAME : Object.keys(KINDS) as WbKindName[];
  const home = request.role !== "owner" ? { home: answerOf(todayHandlers, "accountHomePreferences", request)! } : {};
  return { v: 1, me: meOf(request), nav, ...home, ...rowsAt(request)(kinds.map((kind) => ({ kind })), true, path) };
}

/** Hub's word that it is here, every few seconds (the plugin's timer). */
export function workboardBeat(request: DemoRequest): WbEvent {
  const behind = request.rows === "behind" ? 6_000 : 0;
  return { t: "beat", cursor: cursorNow(), now: request.now.toISOString(), dirtyMs: { chat: behind, work: behind } };
}

/** The answers of `workboardRows` to one reader at one moment, however many it asks for: its rows are made once. */
export function workboardRowsAt(request: DemoRequest) {
  let made: ReturnType<typeof rowsAt> | undefined;
  return (query: DemoRequest["query"], path = ""): KernelOperationResponse<"workboardRows"> | DemoReply => {
    const cut = (needs: readonly WbNeed[]) => (made ??= rowsAt(request))(needs, query.journal === "1", path);
    // These rows follow the clock and the cookies without another revision: none kept from a visit before is to be gone on from.
    if (query.since !== undefined) return { ...cut([]), more: null, changes: null };
    const asked = [query.need ?? []].flat().map((text) => parseWbNeed(text));
    if (asked.includes(null)) return demoError(400, "Bad Request", "Not a part of the rows");
    const needs = query.scope === "narrow" ? NARROW.map((kind): WbNeed => ({ kind })) : query.tier === "1" ? EVERYTHING : asked as WbNeed[];
    return { ...cut([...new Map(needs.map((need) => [wbNeedText(need), need])).values()]), more: null };
  };
}

export const workboardRowsHandlers: DemoHandlers = {
  workboardRows: (request) => workboardRowsAt(request)(request.query),
  // The plugin makes a stream of it: these, the beat again and again, and what the writes change.
  workboardStream: (request) => ({
    events: [{ t: "hello", epoch: EPOCH, cursor: cursorNow(), build: "demo", schema: 1, now: request.now.toISOString(), health: healthOf(request) }, workboardBeat(request)],
  }),
};
