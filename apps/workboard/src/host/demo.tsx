import { useEffect, useRef, useState } from "react";
import type { WbRowsAnswer } from "@agency_hub_core/shared";
import { streamWorkboard } from "@kernel/sdk";
import { streamOptions } from "@/shared/hub";
import { HOST_PROTOCOL_VERSION } from "../screens/report/transport.js";
import type { HostCtx, HostScreen } from "./port.js";

/**
 * The demo's stand of the one frame (`/__report/host`, `pnpm dev:workboard:demo` only, never a production build): the page
 * plays ChatGoose over a site. It keeps the frame made ahead, opens and closes its screens, passes the requests, and holds
 * Workboard's rows for it as the extension's background does (the cookie `hub-demo-rows`; without it the frame is told
 * `rows:off`). Every opening says how long it took; `window.host` is the same for a script.
 */

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");
const FANS = [
  { pageLabel: "mia-1", platform: "fansly", fanRef: "720000000000000101", conversationRef: null, name: "Viggo" },
  { pageLabel: "mia-1", platform: "fansly", fanRef: "720000000000000102", conversationRef: null, name: "Otto" },
] as const;
const DOORS: readonly { words: string; screen: HostScreen; fan?: (typeof FANS)[number] }[] = [
  { words: "Отчёт", screen: "report" },
  { words: "Кастомы", screen: "customs" },
  ...FANS.flatMap((fan) => [
    { words: `Записать кастом: ${fan.name}`, screen: "custom" as const, fan },
    { words: `Спросить: ${fan.name}`, screen: "ask" as const, fan },
  ]),
];

interface Said {
  t: string;
  openId?: string;
  [field: string]: unknown;
}

interface Stand {
  /** Settles when the frame says it has drawn the screen, with its milliseconds. */
  open: (door: number) => Promise<number>;
  hide: () => void;
  /** The rows are cut off, as when Hub stops giving them. */
  off: () => void;
  /** ChatGoose has lost Hub. */
  cut: () => void;
  /** Every request the frame has made, by its screen's `openId`. */
  asked: Said[];
}

const randomId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");

function playExtension(frame: HTMLIFrameElement, key: string, on: { shown: (openId: string | null) => void; drawn: (words: string) => void }): Stand & { stop: () => void } {
  const living = { report: randomId(), customs: randomId() };
  const opened = new Map<string, { words: string; drawn: (ms: number) => void }>();
  const asked: Said[] = [];
  const over = new AbortController();
  let port: MessagePort | null = null;
  let top: string | null = null;
  let stream: AbortController | null = null;
  const say = (message: object) => port?.postMessage(message);
  const hide = () => {
    if (top !== null) say({ t: "hide", openId: top });
    top = null;
    on.shown(null);
  };
  const off = () => {
    stream?.abort();
    say({ t: "rows:off" });
  };

  const rows = async () => {
    stream?.abort();
    const mine = new AbortController();
    stream = mine;
    const answer = await fetch("/api/v1/workboard/rows?scope=narrow", { signal: mine.signal });
    if (!answer.ok) return say({ t: "rows:off" });
    const state = await answer.json() as WbRowsAnswer;
    say({ t: "rows:snapshot", state });
    say({ t: "rows:link", state: "up", heardAt: Date.now() });
    const { cursor, epoch, rights, schema, build } = state;
    await streamWorkboard(streamOptions, {
      query: { cursor, epoch, rights, schema, build, scope: "narrow" }, onEvent: (event) => say({ t: "rows:event", event }), signal: mine.signal,
    }).done;
  };
  const pass = async ({ id, method, path, body }: Said) => {
    const written = body as string | null;
    try {
      const answer = await fetch(path as string, { method: method as string, body: written, headers: written === null ? {} : { "content-type": "application/json" } });
      const cursor = answer.headers.get("x-wb-cursor");
      say({ t: "fetch:result", id, status: answer.status, body: await answer.text(), ...(cursor === null ? {} : { rows: { cursor, pending: answer.headers.has("x-wb-pending") } }) });
    } catch {
      say({ t: "fetch:result", id, error: "network" });
    }
  };
  const hear = (said: Said) => {
    const gone = () => undefined;
    if (said.t === "rows:subscribe" || said.t === "rows:resync") void rows().catch(gone);
    else if (said.t === "fetch") {
      asked.push(said);
      void pass(said);
    } else if (said.t === "shown") {
      const one = opened.get(said.openId!);
      one?.drawn(said.ms as number);
      on.drawn(`${one?.words ?? "?"}: ${String(said.ms)} мс`);
    } else if (said.t === "collapse" || said.t === "done") {
      if (said.openId === top) hide();
    } else if (said.t === "copy") {
      void navigator.clipboard.writeText(said.text as string).then(() => true, () => false).then((ok) => say({ t: "copy:result", openId: said.openId, ok }));
    } else if (said.t === "find") {
      hide();
      say({ t: "found", openId: said.openId, transactionId: (said.sale as { transactionId: number | null }).transactionId, ok: true });
    }
  };
  const offer = () => {
    if (port !== null || frame.contentWindow === null) return;
    const channel = new MessageChannel();
    channel.port1.onmessage = ({ data }: MessageEvent<Said>) => {
      if (data.t === "ready") port = channel.port1;
      else hear(data);
    };
    frame.contentWindow.postMessage({ cg: "report-board/port", v: HOST_PROTOCOL_VERSION, key }, window.location.origin, [channel.port2]);
  };
  // Not before `load`, as the extension does: a port taken earlier would be given up at it, and the frame hears of no other.
  let again: ReturnType<typeof setInterval> | undefined;
  frame.addEventListener("load", () => {
    clearInterval(again);
    port = null;
    offer();
    again = setInterval(offer, 500);
  }, { signal: over.signal });

  return {
    asked, hide, off,
    cut() {
      stream?.abort();
      say({ t: "rows:link", state: "down", heardAt: Date.now() - 20_000 });
    },
    open(door) {
      const { words, screen, fan } = DOORS[door]!;
      const openId = screen === "report" || screen === "customs" ? living[screen] : randomId();
      return new Promise((drawn) => {
        opened.set(openId, { words, drawn });
        top = openId;
        say({ t: "ctx", openId, screen, ...(fan === undefined ? {} : { fan }) } satisfies HostCtx);
        say({ t: "show", openId });
        on.shown(openId);
      });
    },
    stop() {
      over.abort();
      stream?.abort();
      clearInterval(again);
    },
  };
}

export function HostDemo() {
  const frame = useRef<HTMLIFrameElement>(null);
  const [key] = useState(randomId);
  const [stand, setStand] = useState<Stand | null>(null);
  const [shown, setShown] = useState<string | null>(null);
  const [drawn, setDrawn] = useState<string[]>([]);
  useEffect(() => {
    document.title = "Кадр ChatGoose";
    const made = playExtension(frame.current!, key, { shown: setShown, drawn: (words) => setDrawn((before) => [...before.slice(-11), words]) });
    setStand(made);
    Object.assign(window, { host: made });
    return () => made.stop();
  }, [key]);
  return (
    <main style={{ padding: 24, display: "grid", gap: 16, justifyItems: "start" }}>
      <h1>Здесь сайт</h1>
      {DOORS.map(({ words }, door) => <button key={words} type="button" className="ui-btn" onClick={() => void stand?.open(door)}>{words}</button>)}
      <button type="button" className="ui-btn" onClick={() => stand?.off()}>Отключить строки</button>
      <ul>{drawn.map((words, index) => <li key={index}>{words}</li>)}</ul>
      <iframe ref={frame} src={`${BASE}/frame/host#k=${key}&v=${HOST_PROTOCOL_VERSION}&caps=find-null`} title="Workboard" allow="clipboard-write"
        style={{ position: "fixed", inset: 0, width: "100%", height: "100%", border: 0, zIndex: 10, visibility: shown === null ? "hidden" : "visible" }} />
    </main>
  );
}
