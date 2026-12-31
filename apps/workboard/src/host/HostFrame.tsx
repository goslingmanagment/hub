import { createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useState, useSyncExternalStore, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import { createMemoryRouter } from "react-router";
import { RouterProvider } from "react-router/dom";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { ScreenRoot, ScreenShown, toast, Toaster } from "@agency_hub_core/ui";
import type { KernelClient } from "@agency_hub_core/ui/hubClient";
import { routerBase } from "@/app/document";
import { ErrorBoundary } from "@/app/ErrorBoundary";
import { keepFrameKey, loadAhead } from "@/app/lostChunk";
import { Gate, HostedLink, type FrameLink } from "@/shared/frame/frame";
import { frameClient, onWritten, showFrameClient } from "@/shared/hub";
import { setFrameTold } from "@/shared/frame/poll";
import { nothingTyped, reloadForBuild } from "@/shared/newBuild";
import { part, PartPlace, type Part } from "@/shared/part";
import type { FeedPage } from "@/shared/rows/feed";
import { followFramedRows } from "@/shared/rows/framed";
import { RowsNote } from "@/shared/rows/RowsNote";
import { tellChanges, watchReader } from "@/shared/rows/signals";
import { rowsTab, setRowsTab } from "@/shared/rows/useBuilt";
import { acceptPort, HOST_PROTOCOL_VERSION, PORT_WAIT_MS, takeFrameKey } from "../shared/frame/transport.js";
import { screenCache } from "./cache.js";
import { HOST_SCREENS, type HostScreen } from "./port.js";
import { Screens, type Kept, type KeptWith } from "./screens.js";
import "./host.css";

/**
 * `/frame/host`: every screen ChatGoose shows over the site, in one document made ahead of any click (protocol 3). The
 * screens are the ones of version 2, each with a channel, a cache and an address of its own (screens.ts, cache.ts); here
 * they are drawn, the one opened shown and the rest kept as they were left. Workboard's rows come over the same port
 * (shared/rows/framed.ts) and are one memory for all of them.
 *
 * Until the first `ctx` there is nothing on the screen and nothing is asked of Hub: only the code comes.
 */

const customs = () => import("../screens/customs/frame.js").then((module) => {
  for (const one of module.frameParts) void loadAhead(one.load);
  return module;
});
const CODE: Record<HostScreen, Part<ComponentType>> = {
  report: part(() => import("../screens/report/index.js").then((module) => ({ default: module.FrameReportScreen }))),
  customs: part(() => customs().then((module) => ({ default: module.FrameCustomsScreen }))),
  custom: part(() => customs().then((module) => ({ default: module.FrameCustomScreen }))),
  ask: part(() => import("../screens/waiting/frame.js").then((module) => ({ default: module.FrameAskScreen }))),
};

interface Made extends KeptWith {
  link: Extract<FrameLink, { kind: "port" }>;
  hub: KernelClient;
  client: QueryClient;
  router: ReturnType<typeof createMemoryRouter>;
  /** Where the person left it. */
  scroll: number;
  focus: HTMLElement | null;
}

/** How many times something was opened: a screen that failed is tried again when it is. */
const Opening = createContext(0);

function Screen({ code: Code, close }: { code: ComponentType; close: () => void }) {
  return (
    <ErrorBoundary
      resetKey={String(useContext(Opening))}
      fallback={<Gate><b>Не удалось открыть экран</b><button type="button" className="btn btn--sec btn--sm" onClick={close}>Закрыть</button></Gate>}
    >
      <PartPlace fallback={<Gate waiting>Открываем…</Gate>}><Code /></PartPlace>
    </ErrorBoundary>
  );
}

function make({ screen, address, transport }: Omit<Kept<Made>, "made">, caps: ReadonlySet<string>): Made {
  const hub = frameClient(transport.fetch);
  const { client, fold } = screenCache(hub);
  const router = createMemoryRouter(
    [{ path: "*", element: <Screen code={CODE[screen]} close={() => transport.post({ t: "collapse" })} /> }],
    { basename: routerBase || "/", initialEntries: [`${routerBase}${address}`] },
  );
  return {
    link: { kind: "port", transport, caps }, hub, client, fold, router, scroll: 0, focus: null,
    busy: () => client.isMutating() > 0,
    again() {
      // What a form chooses among may be old; the other two are told by `show`.
      if (screen === "custom" || screen === "ask") return void client.invalidateQueries();
      // «Отчёт» of a named shift, left at another one's by a link in it.
      const { pathname, search } = router.state.location;
      if (address.includes("?") && `${pathname}${search}` !== `${routerBase}${address}`) void router.navigate(address, { replace: true });
    },
  };
}

/** Says when the screen just opened has what it opens with on it; until then it looks again at every frame. */
function useDrawn(root: HTMLElement | null, opening: number, drawn: (opening: number) => void) {
  useLayoutEffect(() => {
    if (root === null || opening === 0) return;
    const painted = new MessageChannel();
    painted.port1.onmessage = () => drawn(opening);
    let frame = requestAnimationFrame(function look() {
      if (root.childElementCount > 0 && root.querySelector("[data-waiting]") === null) painted.port2.postMessage(null);
      else frame = requestAnimationFrame(look);
    });
    return () => {
      cancelAnimationFrame(frame);
      painted.port1.close();
    };
  }, [root, opening, drawn]);
}

/** `opening` — 0 while the screen is not the one shown. */
const Place = memo(function Place({ kept, opening, drawn }: { kept: Kept<Made>; opening: number; drawn: (opening: number) => void }) {
  const { made } = kept;
  const [root, setRoot] = useState<HTMLElement | null>(null);
  const shown = opening !== 0;
  useLayoutEffect(() => {
    if (!shown) return;
    window.scrollTo({ top: made.scroll, behavior: "instant" });
    if (made.focus?.isConnected) made.focus.focus({ preventScroll: true });
  }, [made, shown]);
  useDrawn(root, opening, drawn);
  return (
    <section ref={setRoot} className="host-screen" hidden={!shown}>
      {root !== null && (
        <ScreenRoot value={root}>
          <ScreenShown value={shown}>
            <Opening value={opening}>
              <HostedLink value={made.link}>
                <QueryClientProvider client={made.client}><RouterProvider router={made.router} /></QueryClientProvider>
              </HostedLink>
            </Opening>
          </ScreenShown>
        </ScreenRoot>
      )}
    </section>
  );
});

function HostFrame({ screens }: { screens: Screens<Made> }) {
  const { kept, now, opening } = useSyncExternalStore(screens.watch, screens.state);
  const drawn = useCallback((which: number) => screens.drawn(which), [screens]);
  // Once what was sent has left the page with its form: `kept` changes after `now` when the answer comes to a closed one.
  useEffect(() => {
    if (now === null && opening !== 0) screens.post({ t: "typed", typed: !nothingTyped() });
  }, [screens, kept, now, opening]);
  return (
    <>
      {kept.map((one) => <Place key={one.id} kept={one} opening={one === now ? opening : 0} drawn={drawn} />)}
      {(now?.screen === "report" || now?.screen === "customs") && <RowsNote floating />}
      <Toaster />
    </>
  );
}

/** The rows this document's code reads, as Hub wrote it into the page; null — a dev server's page. */
function schemaOfPage(): number | null {
  const said = document.querySelector<HTMLMetaElement>('meta[name="wb-schema"]')?.content;
  return said === undefined ? null : Number(said);
}

function follow(port: MessagePort, caps: ReadonlySet<string>): Screens<Made> {
  const back = new Set<() => void>();
  const page: FeedPage = {
    hidden: () => screens.state().now === null || document.visibilityState === "hidden",
    onReturn(then) {
      back.add(then);
      return () => { back.delete(then); };
    },
    // The stream is the extension's.
    onHidden: () => () => undefined,
  };
  const returned = () => { for (const then of [...back]) then(); };
  document.addEventListener("visibilitychange", () => { if (!page.hidden()) returned(); });

  /** The rows are of another build: this document is loaded anew once nobody sees it and it holds nothing of the person's. */
  let newBuild: string | null = null;
  const renew = () => {
    const { now, kept } = screens.state();
    if (newBuild === null || now !== null || kept.some(({ made }) => made.busy()) || !nothingTyped()) return;
    const reload = () => {
      keepFrameKey(window);
      window.location.reload();
    };
    if (!reloadForBuild({ history: window.history, location: { reload } }, newBuild)) newBuild = null;
  };

  const screens: Screens<Made> = new Screens<Made>(port, {
    make: (screen) => make(screen, caps),
    rows: (word) => rows.hear(word),
    leaving({ made }) {
      made.scroll = window.scrollY;
      made.focus = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null;
      made.focus?.blur();
      toast.dismiss();
    },
    coming({ made }) {
      showFrameClient(made.hub, made.link.transport.copy);
      // A revoked screen cleared its cache even while folded.
      void made.client.refetchQueries({ type: "active", predicate: ({ state }) => state.status === "pending" && state.fetchStatus === "idle" });
      rows.opened();
      returned();
    },
    onForget: () => rows.forget(),
  });
  let unwatch: (() => void) | undefined;
  const rows = followFramedRows({
    page, post: screens.post, schema: schemaOfPage(),
    put(tab) {
      unwatch?.();
      unwatch = tab ? watchReader(tab.store, () => {
        const { now, kept } = screens.state();
        return kept.map((one) => ({ client: one.made.client, folded: one !== now }));
      }) : undefined;
      setRowsTab(tab);
      if (tab === null) setFrameTold(false);
    },
    onChanges: tellChanges,
    onLink: (state) => setFrameTold(state !== "down"),
    onSignedOut: () => screens.forget(),
    onOtherBuild(build) {
      newBuild = build;
      renew();
    },
  });
  onWritten(async (cursor, pending) => { await rowsTab()?.wrote(cursor, pending); });
  screens.watch(renew);
  return screens;
}

export async function startHost(root: HTMLElement): Promise<void> {
  for (const screen of HOST_SCREENS) void loadAhead(CODE[screen].load);
  const key = takeFrameKey(window);
  const link = await acceptPort(window, key, PORT_WAIT_MS, HOST_PROTOCOL_VERSION);
  createRoot(root).render(
    link.kind === "port" ? <HostFrame screens={follow(link.port, new Set(key?.caps))} />
      : link.kind === "version" ? <Gate><b>Обновите ChatGoose</b>Эта версия расширения не умеет открывать экраны поверх сайта.</Gate>
        : <Gate><b>Откройте из ChatGoose</b>Эти экраны открываются в ChatGoose на Fansly или в ChatSpace.</Gate>,
  );
}
