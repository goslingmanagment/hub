import type { ExtensionMessage, FrameMessage, PortLike } from "../screens/report/transport.js";
import type { RowsAsk, RowsWord } from "../shared/rows/framed.js";

/**
 * One port for all the screens of the frame (protocol 3). A screen speaks as if it had a port of its own, in version 2's
 * words (`screenPort`): here each message gets the `openId` of its opening, and the requests one count for the whole frame.
 */

export const HOST_SCREENS = ["report", "customs", "custom", "ask"] as const;
export type HostScreen = (typeof HOST_SCREENS)[number];

/** A screen to show; the same `openId` again — the screen as it was left. */
export interface HostCtx {
  t: "ctx";
  openId: string;
  screen: HostScreen;
  /** «Отчёт» of this shift; absent — the one that needs the person most. */
  shiftId?: number;
  /** Whom a form is about. */
  fan?: { pageLabel: string; platform: string; fanRef: string; conversationRef: string | null; name: string | null };
}

/** What is said to the frame itself, not to a screen of it. */
export type HostWord = HostCtx | { t: "hide"; openId: string } | RowsWord;
export type HostSays = RowsAsk
  /** The screen is drawn with what it has to say, so long after its `ctx`. */
  | { t: "shown"; openId: string; ms: number }
  /** Out of sight: whether something typed is left in the frame, on any screen of it. With it the frame is not given up. */
  | { t: "typed"; typed: boolean };

export interface ScreenPort extends PortLike {
  /** A message to the screen; also one the extension has not sent (`show` of a screen opened again). */
  tell(message: ExtensionMessage): void;
}

export interface HostPort {
  post(message: HostSays): void;
  screenPort(openId: () => string, on: { said: (message: FrameMessage) => void }): ScreenPort;
}

type Listener = (event: { data: unknown }) => void;

export function hostPort(port: PortLike, on: {
  word: (word: HostWord) => void;
  /** Every message of version 2 with the `openId` it is for. */
  screen: (openId: string, message: ExtensionMessage) => void;
  /** Whether the extension was let through to Hub: said before the screen has its answer. */
  answered: (signedOut: boolean) => void;
}): HostPort {
  let serial = 0;
  const asked = new Map<number, { port: ScreenPort; id: number }>();
  port.addEventListener("message", ({ data }) => {
    if (typeof data !== "object" || data === null || typeof (data as { t?: unknown }).t !== "string") return;
    const message = data as HostWord | (ExtensionMessage & { openId?: string });
    if (message.t === "fetch:result") {
      const question = asked.get(message.id);
      asked.delete(message.id);
      if (message.error === "signed_out" || message.status !== undefined) on.answered(message.error === "signed_out");
      question?.port.tell({ ...message, id: question.id });
    } else if (message.t === "show" || message.t === "found" || message.t === "copy:result") {
      if (message.openId !== undefined) on.screen(message.openId, message);
    } else on.word(message);
  });
  port.start?.();

  return {
    post: (message) => port.postMessage(message),
    screenPort(openId, { said }) {
      const listeners = new Set<Listener>();
      const own: ScreenPort = {
        postMessage(raw) {
          const message = raw as FrameMessage;
          if (message.t === "fetch") {
            serial += 1;
            asked.set(serial, { port: own, id: message.id });
            port.postMessage({ ...message, id: serial, openId: openId() });
          } else port.postMessage({ ...message, openId: openId() });
          said(message);
        },
        addEventListener: (_type, listener) => { listeners.add(listener); },
        removeEventListener: (_type, listener) => { listeners.delete(listener); },
        tell: (message) => { for (const listener of [...listeners]) listener({ data: message }); },
      };
      return own;
    },
  };
}
