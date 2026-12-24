import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { acceptPort, portTransport, takeFrameKey, type PortTransport } from "../screens/report/transport.js";
import { setFrameClient } from "./hub.js";
import "../screens/report/board.css";

/**
 * Workboard's screens in the extension's frame beside the board (products package R5; R-protocol.md, handshake v2):
 * «Записать кастом» (`/frame/custom`) and «Спросить» (`/frame/ask`). The frame takes the extension's port by the key of
 * its own address, then every request of the screen goes over it (`setFrameClient`): no cookie, never a sign-in. Closing
 * the screen says `collapse`; a finished one says `done` with what it made, so the fan panel shows it at once.
 * The board's own frame (`/frame/report`) takes its port the same way, with `client: false`: it makes its own client
 * over the port and never touches Workboard's one; it keeps the port of a `version` answer for «Открыть во вкладке».
 */
export type FrameLink =
  | { kind: "waiting" }
  | { kind: "none" }
  | { kind: "version"; port: MessagePort | null }
  | { kind: "port"; transport: PortTransport; caps: ReadonlySet<string> };

/** The channel of a screen that is one of several in the frame (src/host): it is there before the screen. Null — the screen is the frame's only one. */
export const HostedLink = createContext<Extract<FrameLink, { kind: "port" }> | null>(null);
export const useHosted = (): boolean => useContext(HostedLink) !== null;

/** The capabilities the extension named in the frame's address (transport.ts `takeFrameKey`); none outside a frame. */
export const FrameCaps = createContext<ReadonlySet<string>>(new Set());

export function useFramePort(options: { client: boolean }): FrameLink {
  const { client } = options;
  const hosted = useContext(HostedLink);
  const [link, setLink] = useState<FrameLink>({ kind: "waiting" });
  useEffect(() => {
    if (hosted !== null) return;
    let alive = true;
    let held: PortTransport | null = null;
    // The key is read once and leaves the address at once; the head's script may have done both, and hold the first offer.
    const key = takeFrameKey(window);
    void acceptPort(window, key).then((result) => {
      if (!alive) {
        if (result.kind !== "none") result.port?.close();
        return;
      }
      if (result.kind === "port") {
        held = portTransport(result.port);
        if (client) setFrameClient(held.fetch, held.copy);
        setLink({ kind: "port", transport: held, caps: new Set(key?.caps ?? []) });
      } else setLink(result);
    });
    return () => {
      alive = false;
      held?.close();
    };
  }, [client, hosted]);
  return hosted ?? link;
}

/**
 * A frame the extension keeps loaded while folded (`display: none`, the board's and «Кастомы»): its polling may be off
 * meanwhile (a counted report, no shift), so each open from the extension (`show`) reads the screen again.
 */
export function useRereadOnShow(transport: PortTransport | null, reread: () => void) {
  useEffect(() => {
    if (transport === null) return;
    return transport.on((message) => {
      if (message.t === "show") reread();
    });
  }, [transport, reread]);
}

export interface FrameSeen {
  seen: () => boolean;
  /** The extension says it opened the frame. */
  shown: () => void;
  stop: () => void;
}

/** How often a frame that is told of a change (`onChange`) looks whether it is folded: Firefox has no event for that. */
const FOLDED_LOOK_MS = 5_000;

/**
 * Whether the frame is seen now. The extension folds it with `display: none` and keeps it loaded: Firefox then gives it
 * no size (without an event; a `resize` when it opens), Chromium leaves it the last one and says only that nothing of it
 * is on screen. `onChange` is told each time the answer becomes another one; the first one is taken as seen.
 */
export function watchFrameSeen(onChange?: (seen: boolean) => void): FrameSeen {
  let onScreen = true;
  let last = true;
  const seen = () => onScreen && document.visibilityState === "visible" && window.innerWidth > 0 && window.innerHeight > 0;
  const look = () => {
    if (seen() === last) return;
    last = !last;
    onChange?.(last);
  };
  const observer = new IntersectionObserver((entries) => {
    onScreen = entries.at(-1)?.isIntersecting ?? onScreen;
    look();
  });
  observer.observe(document.documentElement);
  window.addEventListener("resize", look);
  document.addEventListener("visibilitychange", look);
  const timer = onChange === undefined ? undefined : setInterval(look, FOLDED_LOOK_MS);
  return {
    seen,
    shown: () => {
      onScreen = true;
      look();
    },
    stop: () => {
      observer.disconnect();
      window.removeEventListener("resize", look);
      document.removeEventListener("visibilitychange", look);
      clearInterval(timer);
    },
  };
}

/**
 * The frame's own states before its screen: waiting for the port, opened outside the extension, an older extension.
 * `opensFrom` — where in ChatGoose the screen opens, for the page opened outside it (the fan panel's by default).
 */
export function FrameGate({ link, title, opensFrom = "Этот экран открывается из панели фана в ChatGoose на Fansly или в ChatSpace.", children }: {
  link: FrameLink;
  title: string;
  opensFrom?: string;
  children: (transport: PortTransport) => ReactNode;
}) {
  useEffect(() => {
    document.title = title;
  }, [title]);
  if (link.kind === "waiting") return <Gate waiting>Открываем…</Gate>;
  if (link.kind === "version") return <Gate><b>Обновите ChatGoose</b>Эта версия расширения не умеет открывать этот экран поверх сайта.</Gate>;
  if (link.kind === "none") return <Gate><b>Откройте из ChatGoose</b>{opensFrom}</Gate>;
  return <>{children(link.transport)}</>;
}

/**
 * One sentence in the middle of the window, in the board's look: the frames' states and a board that cannot be drawn. In
 * a frame (the extension's) it takes the scheme the frame is given, as the board there does (board.css `.is-frame`).
 */
export function Gate({ children, waiting = false }: { children: ReactNode; waiting?: boolean }) {
  return (
    <div className={window.parent !== window ? "rb is-frame" : "rb"}>
      <div className="view">
        <div className="gate" role={waiting ? "status" : undefined} data-waiting={waiting || undefined}>
          {waiting && <i className="spin" />}
          {children}
        </div>
      </div>
    </div>
  );
}
