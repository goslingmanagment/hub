import { createElement, type ComponentType } from "react";
import { renderToReadableStream } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { opensOwnDay, opensOwnShifts, unpackViewer, WB_KIND_LANES, wbNeedText, type WbKindName, type WbNeed, type WbRowsState } from "@agency_hub_core/shared";

import { workboardAddressOf, workboardOpenerOf } from "../apps/runtime/src/workboard/screens.ts";
import { snapshotNeeds } from "../apps/runtime/src/workboard/snapshot.ts";
import { QueryClientProvider } from "../apps/workboard/node_modules/@tanstack/react-query/build/modern/index.js";
import { RowsTab } from "../apps/workboard/src/shared/rows/tab.ts";
import { setRowsTab } from "../apps/workboard/src/shared/rows/useBuilt.ts";
import type { DemoRequest } from "../packages/demo/core.ts";
import { workboardRowsAt, workboardSnapshot } from "../packages/demo/fixtures/workboard-rows.ts";
import { screenEntryPath, SCREENS, screenVisible } from "../packages/ui/src/screens.ts";

// The page comes with the parts its screen reads: a part it does not name, or names narrower than the screen asks, is a
// request and an empty place at every opening. So the app itself is drawn here at every address of the menu, on the demo's
// rows cut to what the page names, and whatever a builder still lacks must be on the lists below.

/** It draws in a browser alone. */
vi.mock("../apps/workboard/src/app/ThemeSwitch.tsx", () => ({ ThemeSwitch: () => null }));

const NOW = new Date("2026-12-24T09:00:00Z");
const KINDS = new Map((Object.keys(WB_KIND_LANES) as WbKindName[]).map((kind) => [kind, { filledFrom: null }]));

const READERS = {
  owner: { role: "owner" }, "team lead": { role: "team_lead" }, chatter: { role: "chatter" }, "chatter who leads a team": { role: "chatter", scenario: "chatter-lead" },
} as const;

/** Beside the menu's own: screens behind a tab of one, and periods, halves and people an address may name. */
const FURTHER = [
  "/shifts/schedule", "/shifts/mine", "/report", "/money/mine",
  "/today?home=mine", "/today?home=team", "/today?personal=30", "/today?days=30", "/today?week=2026-12-07",
  "/shifts/mine?days=30", "/shifts/mine?week=2026-12-07",
];
const OF_TEAMS = ["/team/newcomers", "/shifts/team", "/shifts/team?days=30", "/shifts/team?week=2026-12-07", "/shifts/reports?week=2026-12-07", "/team?days=30", "/team?week=2026-12-07", "/team/den", "/team/den?days=30", "/team/den/sales?days=14"];

interface Lacking {
  /** The builder with its question. */
  what: string;
  /** The parts it lacks. */
  needs: string[];
}

/** The first drawing does without it: it stands below the window, or comes into its place and moves nothing. */
const later = (teamDay: boolean, { what, needs }: Lacking) =>
  // Hub's own answer, in the page too, stands for the menu until its rows are here.
  /^workboardNav /.test(what)
  // The average of the team beside the person's own numbers.
  || (/^accountShiftNumbers /.test(what) && needs.every((need) => !need.includes("users=")))
  // The boards under the team's day, and the own weeks of whoever leads a team.
  || (teamDay && /^(?:teamNewcomers|teamShiftReports|customOrdersBoard|accountPots|accountPay|accountShift(?:Journal|Live|Numbers)) /.test(what));

/** Not worth its weight in every page: the tab asks for it itself. Whoever has no report of the days read is looked for further back. */
const asked = ({ needs }: Lacking) => needs.every((need) => /^reportCard;users=\d+$/.test(need));

const nothing = () => undefined;
const location = { href: "", origin: "http://hub.test", protocol: "http:", host: "hub.test", hostname: "hub.test", pathname: "/", search: "", hash: "", assign: nothing, replace: nothing, reload: nothing };
const goTo = (url: string) => {
  const { href, pathname, search } = new URL(url, "http://hub.test");
  Object.assign(location, { href, pathname, search });
};

/** As much of a browser as the app looks at before its effects. */
function browser() {
  const element = () => ({ style: {}, dataset: {}, setAttribute: nothing, appendChild: nothing, classList: { add: nothing, remove: nothing, toggle: nothing } });
  const document = {
    documentElement: element(), body: element(), createElement: element, createTextNode: element, getElementById: () => null, getElementsByTagName: () => [element()],
    querySelector: () => null, querySelectorAll: () => [], addEventListener: nothing, removeEventListener: nothing, visibilityState: "visible", hidden: false, cookie: "", referrer: "",
  };
  const storage = { getItem: () => null, setItem: nothing, removeItem: nothing };
  const history = { state: null, pushState: nothing, replaceState: (_: unknown, __: string, url?: string) => { if (url !== undefined) goTo(url); } };
  const shared = { document, location, history, localStorage: storage, sessionStorage: storage, requestAnimationFrame: nothing, cancelAnimationFrame: nothing };
  const window = {
    ...shared, addEventListener: nothing, removeEventListener: nothing, matchMedia: () => ({ matches: false, addEventListener: nothing, removeEventListener: nothing }),
    innerWidth: 1440, innerHeight: 900, scrollY: 0, setTimeout, clearTimeout,
  };
  Object.assign(document, { defaultView: window });
  for (const [name, value] of Object.entries({ window, ...shared })) vi.stubGlobal(name, value);
}

interface Router {
  state: { initialized: boolean; navigation: { state: string }; matches: { route: { path?: string } }[] };
  subscribe(listener: (state: Router["state"]) => void): () => void;
  dispose(): void;
}
interface App {
  createWorkboardRouter(page: unknown): Router;
  RouterProvider: ComponentType<{ router: Router }>;
  queryClient: { clear(): void; setQueryData(key: unknown, data: unknown): void };
  ME_KEY: unknown;
  NAV_KEY: unknown;
  homeKeyOf(userId: number, preview: null): unknown;
}
let app: App;

/** The app's own files are checked by its own types: these are read past ours. */
const ofApp = (file: string) => import(/* @vite-ignore */ `../apps/workboard/src/${file}`) as Promise<Partial<App>>;

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  browser();
  const parts = ["app/routes.tsx", "shared/hub.ts", "shared/useMe.ts", "shared/nav.ts"].map(ofApp);
  const router: string = "react-router";
  app = Object.assign({}, ...await Promise.all([...parts, import(router)])) as App;
});
afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

interface Page {
  me: { user: { role: string }; teams?: { lead: readonly unknown[] } };
  nav: unknown;
  home: { userId: number } | null;
  viewer: Parameters<typeof unpackViewer>[0];
}

/** What the app lacks of these rows once it is drawn at the address, and the builders it asked. */
async function drawn(url: string, page: Page, state: WbRowsState): Promise<{ lacking: Lacking[]; builders: Set<string> }> {
  const port = () => ({ stop: nothing, wait: nothing }) as never;
  const tab = new RowsTab({
    ask: () => new Promise(nothing), port: { stream: port, poll: port }, page: { hidden: () => false, onReturn: () => nothing, onHidden: () => nothing },
    onceDrawn: nothing, onChanges: nothing, onOtherBuild: nothing, onSignedOut: nothing,
  });
  const lacks = new Map<string, Lacking>();
  const builders = new Set<string>();
  const reading = tab.answers.reading.bind(tab.answers);
  tab.answers.reading = (builder, query) => {
    const one = reading(builder, query);
    builders.add(builder.operation);
    const read = () => {
      const built = one.read();
      const what = `${builder.operation} ${JSON.stringify(query)}`;
      if (built.state === "waiting" || built.state === "failed") lacks.set(what, { what, needs: built.needs.map(wbNeedText) });
      else if (built.state === "absent" && !built.told) lacks.set(what, { what, needs: ["the rows do not have it"] });
      return built;
    };
    return { ...one, read };
  };
  tab.start(state);
  setRowsTab(tab);
  app.queryClient.clear();
  app.queryClient.setQueryData(app.ME_KEY, page.me);
  app.queryClient.setQueryData(app.NAV_KEY, page.nav);
  if (page.home) app.queryClient.setQueryData(app.homeKeyOf(page.home.userId, null), page.home);

  goTo(url);
  const router = app.createWorkboardRouter(page);
  await new Promise<void>((done) => {
    const look = ({ initialized, navigation }: Router["state"]) => { if (initialized && navigation.state === "idle") done(); };
    router.subscribe(look);
    look(router.state);
  });
  const errors: unknown[] = [];
  const stream = await renderToReadableStream(
    createElement(QueryClientProvider, { client: app.queryClient as never }, createElement(app.RouterProvider, { router })), { onError: (error: unknown) => { errors.push(error); } },
  );
  await new Response(stream).text();
  tab.stop();
  router.dispose();
  expect(errors, `${url} is drawn`).toEqual([]);
  expect(router.state.matches.at(-1)?.route.path, `${url} is a screen's address`).not.toBe("*");
  return { lacking: [...lacks.values()], builders };
}

describe("the rows a page comes with", () => {
  it.each(Object.entries(READERS))("of a %s hold all that the screens of the menu read", async (_, as) => {
    const request: DemoRequest = { params: {}, query: {}, body: null, now: NOW, narrow: false, cookie: () => undefined, ...as };
    const page = workboardSnapshot(request) as unknown as Page;
    const viewer = unpackViewer(page.viewer);
    const opener = workboardOpenerOf(page.me);
    // The rows are made once for a reader (they were for every address: 24 s of this file's 26, 27.12) and cut for each.
    const rowsAt = workboardRowsAt(request);

    const menu = SCREENS.filter((screen) => screen.product === "workboard" && screen.deep !== true && screenVisible(screen, as.role) && (screen.when !== "leads" || opener.leads))
      .map((screen) => screenEntryPath(screen, as.role).slice("/workboard".length));
    const ofAny = snapshotNeeds(workboardAddressOf("/workboard/nowhere")!, viewer, KINDS, NOW).first.length;
    const wrong: string[] = [];
    for (const address of new Set([...menu, ...FURTHER, ...(opener.leads ? OF_TEAMS : [])])) {
      const { path, search } = workboardAddressOf(`/workboard${address}`)!;
      const rowsOf = (needs: readonly WbNeed[]) => rowsAt({ journal: "1", need: needs.map(wbNeedText) }, path) as unknown as WbRowsState;
      const { first, rest } = snapshotNeeds({ path, search }, viewer, KINDS, NOW);
      // `/shifts` and `/shifts/mine` lead to one another by an effect, which nothing here runs: the one that is drawn is opened.
      const url = !/^\/shifts(?:\/mine)?$/.test(path) ? address : opensOwnShifts(opener) ? `/shifts/mine?${search}` : `/shifts?mine=1&${search}`;
      const teamDay = /^\/(?:today)?$/.test(path) && !opensOwnDay(opener, search);
      const say = (when: string, some: Lacking[]) => wrong.push(...some.map(({ what, needs }) => `${address}, ${when}: ${what} lacks ${needs.join(", ")}`));

      const begun = await drawn(url, page, rowsOf(first));
      if (first.length > ofAny) expect([...begun.builders].filter((builder) => builder !== "workboardNav"), `${address} is drawn of its rows`).not.toEqual([]);
      say("first", begun.lacking.filter((one) => !later(teamDay, one) && !asked(one)));
      if (begun.lacking.some((one) => !/^workboardNav /.test(one.what))) say("then", (await drawn(url, page, rowsOf([...first, ...rest]))).lacking.filter((one) => !asked(one)));
    }
    expect(wrong).toEqual([]);
  }, 180_000);
});
