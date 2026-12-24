import type { KernelOperationResponse, WorkboardSnapshot } from "@agency_hub_core/contracts";
import {
  packViewer, parseWbNeed, WB_KIND_LANES, WbRowSet, wbNeedText, type WbEvent, type WbHealth, type WbKindName, type WbNeed, type WbRowsState, type WireRow,
} from "@agency_hub_core/shared";

import { demoError, isDemoReply, type DemoHandlers, type DemoReply, type DemoRequest } from "../core.ts";
import { DEMO_MODELS, DEMO_PAGES } from "../world.ts";
import { shellHandlers } from "./shell.ts";
import { workboardLiveHandlers } from "./workboard-live.ts";

/**
 * Workboard made of rows (`hub-demo-scenario=rows`): the page comes with its snapshot, `rows` and the stream answer. Any other
 * scenario is Hub with `workboardRows` off: 404, and the screens read as before. `rows-checking`, `rows-behind`,
 * `rows-ledger` — what the header says of the data's age.
 */

const EPOCH = "demo";
const CURSOR = "c:1.w:1";
const served = ({ scenario }: DemoRequest) => scenario === "rows" || scenario?.startsWith("rows-") === true;
const off = () => demoError(404, "Not Found", "Not found");

/** The part of an answer the rows are read from: the demo's other fixtures say who the person is and what is theirs. */
function answered<Answer>(answer: Answer | DemoReply | undefined): Answer {
  if (answer === undefined || isDemoReply(answer)) throw new Error("demo: a part of the rows has no answer");
  return answer;
}
const meOf = (request: DemoRequest) => answered(shellHandlers.me!(request));

/** Every kind the demo has rows of; of the others Hub says «absent», and the old read answers. */
const KINDS: { [Kind in WbKindName]?: (request: DemoRequest) => WireRow<Kind>[] } = {
  page: (request) => {
    const mine = new Set(meOf(request).user.assignedPages.map(({ id }) => id));
    return DEMO_PAGES.filter(({ id }) => mine.has(id)).map((page) => {
      const order = DEMO_MODELS.findIndex(({ slug }) => slug === page.modelSlug);
      return {
        k: "page", i: String(page.id), p: page.id, r: 1,
        x: {
          label: page.label, platform: page.platform, username: page.username, displayName: page.displayName,
          model: { id: DEMO_MODELS[order]!.id, slug: page.modelSlug, name: page.modelName, order },
        },
      };
    });
  },
};

function viewerOf(request: DemoRequest) {
  const { user } = meOf(request);
  const owner = user.role === "owner";
  const assigned = new Set(user.assignedPages.map(({ id }) => id));
  const pages = owner ? null : assigned;
  return packViewer({
    userId: user.id, role: user.role, ownLogins: new Set([user.id]), personId: null, owner, pages, assignedPages: assigned, chatPages: pages,
    customsPages: pages, reportUsers: new Set([user.id]), ledPages: user.role === "team_lead" ? assigned : new Set(), sourceBindings: owner ? null : new Set(),
    teamPages: new Set(), teamLogins: new Set(), relatedPages: new Map(),
  });
}

function healthOf({ scenario, now }: DemoRequest): WbHealth {
  const asOf = new Date(now.getTime() - 25 * 60_000).toISOString();
  return {
    unverified: scenario === "rows-checking" ? (Object.keys(KINDS) as WbKindName[]).map((kind) => ({ kind, asOf })) : [], rebuilding: [],
    ledger: scenario === "rows-ledger" ? { ok: false, asOf } : { ok: true, asOf: null },
  };
}

function stateOf(request: DemoRequest, needs: readonly WbNeed[]): WbRowsState {
  const have = new WbRowSet();
  for (const [kind, rows] of Object.entries(KINDS)) have.load([{ kind: kind as WbKindName }], rows(request));
  const found = needs.map((need) => ({ need, rows: have.read(need.kind, need) }));
  const rows = new Map(found.flatMap((part) => part.rows ?? []).map((row) => [`${row.k}:${row.i}`, row]));
  return {
    schema: 1, build: "demo", epoch: EPOCH, cursor: CURSOR, now: request.now.toISOString(), viewer: viewerOf(request), rights: request.role,
    rows: [...rows.values()], sets: found.filter((part) => part.rows !== null).map(({ need }) => need),
    absent: found.filter((part) => part.rows === null).map(({ need }) => need), health: healthOf(request),
  };
}

const EVERYTHING = (Object.keys(WB_KIND_LANES) as WbKindName[]).map((kind): WbNeed => ({ kind }));

/** What the page comes with; null — without rows. */
export function workboardSnapshot(request: DemoRequest): WorkboardSnapshot | null {
  if (!served(request)) return null;
  const nav = answered(workboardLiveHandlers.workboardNav!(request));
  return { v: 1, me: meOf(request), nav, ...stateOf(request, [{ kind: "page" }]) };
}

function eventsOf(request: DemoRequest): WbEvent[] {
  const now = request.now.toISOString();
  const behind = request.scenario === "rows-behind" ? 6_000 : 0;
  return [
    { t: "hello", epoch: EPOCH, cursor: CURSOR, build: "demo", schema: 1, now, health: healthOf(request) },
    { t: "beat", cursor: CURSOR, now, dirtyMs: { chat: behind, work: behind } },
  ];
}

export const workboardRowsHandlers: DemoHandlers = {
  workboardRows: (request): KernelOperationResponse<"workboardRows"> | DemoReply => {
    if (!served(request)) return off();
    const asked = [request.query.need ?? []].flat().map((text) => parseWbNeed(text));
    if (asked.includes(null)) return demoError(400, "Bad Request", "Not a part of the rows");
    const needs = request.query.tier === "1" ? EVERYTHING : asked as WbNeed[];
    return { ...stateOf(request, [...new Map(needs.map((need) => [wbNeedText(need), need])).values()]), more: null };
  },
  // The plugin makes a stream of it: these, and the beat again and again.
  workboardStream: (request) => (served(request) ? { events: eventsOf(request) } : off()),
};
