import { portTransport, type ExtensionMessage, type PortLike, type PortTransport } from "../screens/report/transport.js";
import type { RowsWord } from "../shared/rows/framed.js";
import { hostPort, type HostCtx, type HostPort, type HostScreen, type HostWord, type ScreenPort } from "./port.js";

/**
 * Which screens the frame keeps and which of them is shown, without React. «Отчёт» and «Кастомы» are made once and stay as they
 * were left. A form is one for its page and fan: closed with nothing sent it is kept as it stands, and opened again for the
 * same fan it has what was typed; for another fan it is another form. What was recorded or asked leaves with its `done`.
 *
 * The person is one. Signed out, or another person's rows — whatever is kept here goes.
 */

/** Forms with something of the person's in them that are out of sight. */
const FORMS_MAX = 5;
/** The extension's `show` that goes right after a `ctx` says nothing new. */
const ECHO_MS = 1_000;

/** What a screen is made with, and what is made for it (HostFrame.tsx): its cache. */
export interface KeptWith {
  /** Out of sight, or back. */
  fold: (folded: boolean) => void;
  /** A write is on its way. */
  busy: () => boolean;
  /** Opened again as it was left. */
  again: () => void;
}

export interface Kept<With extends KeptWith = KeptWith> {
  /** Of this frame, never used twice. */
  readonly id: number;
  readonly screen: HostScreen;
  /** The address the screen has as a frame of its own (protocol 2), after `/workboard`. */
  readonly address: string;
  readonly transport: PortTransport;
  readonly made: With;
}

interface Place<With extends KeptWith> extends Kept<With> {
  /** What it is for: the same `key` — the same screen. */
  key: string;
  ctx: HostCtx;
  port: ScreenPort;
  /** Since when it is on the screen; null — it is not. */
  shownAt: number | null;
  closedAt: number;
  done: boolean;
}

export interface Shown<With extends KeptWith> {
  kept: readonly Kept<With>[];
  /** What is on the screen; null — nothing: the extension has the frame out of sight. */
  now: Kept<With> | null;
  /** The opening: grows with every `ctx`. */
  opening: number;
}

export interface ScreensOptions<With extends KeptWith> {
  make: (screen: Omit<Kept<With>, "made">) => With;
  rows: (word: RowsWord) => void;
  /** Before the screen goes out of sight. */
  leaving: (screen: Kept<With>) => void;
  /** Before it is shown. */
  coming: (screen: Kept<With>) => void;
  /** The memory of one person is erased: what is kept beside the screens goes too. */
  onForget: () => void;
  clock?: () => number;
}

const isForm = (screen: HostScreen) => screen === "custom" || screen === "ask";

const keyOf = ({ screen, fan, shiftId }: HostCtx): string =>
  JSON.stringify(isForm(screen) ? [screen, fan?.pageLabel, fan?.platform, fan?.fanRef] : [screen, screen === "report" ? shiftId ?? null : null]);

function addressOf({ screen, fan, shiftId }: HostCtx): string {
  const query = new URLSearchParams(isForm(screen)
    ? { page: fan?.pageLabel ?? "", fan: fan?.fanRef ?? "", ...(fan?.name == null ? {} : { name: fan.name }) }
    : screen === "report" && shiftId !== undefined ? { shift: String(shiftId) } : {}).toString();
  return `/frame/${screen}${query === "" ? "" : `?${query}`}`;
}

export class Screens<With extends KeptWith> {
  private readonly port: HostPort;
  private places: Place<With>[] = [];
  private now: Place<With> | null = null;
  private opening = 0;
  private made = 0;
  /** Hub has answered this person something, so there may be something of theirs here. */
  private known = false;
  private person: number | null = null;
  private look: Shown<With> = { kept: [], now: null, opening: 0 };
  private readonly listeners = new Set<() => void>();
  private readonly clock: () => number;

  constructor(port: PortLike, private readonly options: ScreensOptions<With>) {
    this.clock = options.clock ?? (() => performance.now());
    this.port = hostPort(port, {
      word: (word) => this.hear(word),
      screen: (openId, message) => this.tell(openId, message),
      answered: (signedOut) => {
        if (!signedOut) this.known = true;
        else if (this.known) this.forget();
      },
    });
  }

  readonly watch = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  readonly state = (): Shown<With> => this.look;

  get post(): HostPort["post"] {
    return this.port.post;
  }

  /** The screen shown has drawn what it has to say. */
  drawn(opening: number): void {
    if (this.now === null || opening !== this.opening || this.now.shownAt === null) return;
    this.port.post({ t: "shown", openId: this.now.ctx.openId, ms: Math.round(this.clock() - this.now.shownAt) });
  }

  private hear(word: HostWord): void {
    switch (word.t) {
      case "ctx":
        return this.open(word);
      case "hide":
        if (this.now?.ctx.openId === word.openId) this.show(null);
        return;
      case "rows:snapshot": {
        const { userId } = word.state.viewer;
        if (this.person !== null && this.person !== userId) this.forget();
        this.person = userId;
        this.known = true;
        break;
      }
      default:
    }
    this.options.rows(word);
  }

  private open(ctx: HostCtx): void {
    const at = this.clock();
    const key = keyOf(ctx);
    // Said again to a frame that has it on the screen (the extension's port was offered anew).
    if (this.now?.key === key && this.now.ctx.openId === ctx.openId) return;
    let place = this.places.find((one) => one.key === key && !one.done);
    const again = place !== undefined;
    if (place === undefined) {
      // Another shift's board: the one before has nothing to come back to.
      if (!isForm(ctx.screen)) this.places = this.places.filter((one) => one.screen !== ctx.screen || this.leave(one));
      place = this.place(ctx, key);
    }
    place.ctx = ctx;
    place.shownAt = at;
    this.opening += 1;
    this.show(place);
    if (!again) return;
    place.port.tell({ t: "show" });
    place.made.again();
  }

  private place(ctx: HostCtx, key: string): Place<With> {
    const id = this.made += 1;
    const port = this.port.screenPort(() => place.ctx.openId, {
      said: (message) => {
        if (message.t !== "done") return;
        place.done = true;
        // Answered after it was closed.
        if (this.now !== place) this.drop(place);
      },
    });
    const screen = { id, screen: ctx.screen, address: addressOf(ctx), transport: portTransport(port) };
    const place: Place<With> = { ...screen, made: this.options.make(screen), key, ctx, port, shownAt: null, closedAt: 0, done: false };
    this.places = [...this.places, place];
    return place;
  }

  private tell(openId: string, message: ExtensionMessage): void {
    const place = this.places.find((one) => one.ctx.openId === openId);
    if (place === undefined) return;
    if (message.t === "show" && message.transactionId === undefined && place.shownAt !== null && this.clock() - place.shownAt < ECHO_MS) return;
    place.port.tell(message);
  }

  private show(next: Place<With> | null): void {
    const before = this.now === next ? null : this.now;
    if (before !== null) this.options.leaving(before);
    this.now = next;
    if (before !== null) {
      before.made.fold(true);
      before.shownAt = null;
      before.closedAt = this.clock();
      if (before.done) this.drop(before);
      this.trim();
    }
    if (next !== null) {
      next.made.fold(false);
      this.options.coming(next);
    }
    this.say();
  }

  /** The forms closed longest ago leave, unless what was pressed in them is on its way. */
  private trim(): void {
    const closed = this.places.filter((one) => isForm(one.screen) && one !== this.now && !one.made.busy()).sort((a, b) => a.closedAt - b.closedAt);
    for (const one of closed.slice(0, Math.max(0, closed.length - FORMS_MAX))) this.drop(one);
  }

  private drop(place: Place<With>): void {
    this.leave(place);
    this.places = this.places.filter((one) => one !== place);
    this.say();
  }

  private leave(place: Place<With>): false {
    place.transport.close();
    return false;
  }

  /**
   * Nothing of the person before is left. An open form stays as it stands, to be closed with nothing kept: it is in front of
   * whoever types in it, and what they pressed has its answer there.
   */
  forget(): void {
    this.known = false;
    this.person = null;
    const { now } = this;
    this.places = this.places.filter((one) => (one === now && isForm(one.screen)) || this.leave(one));
    if (now !== null && isForm(now.screen)) now.done = true;
    else if (now !== null) {
      this.now = this.place(now.ctx, now.key);
      this.now.shownAt = now.shownAt;
      this.now.made.fold(false);
      this.options.coming(this.now);
    }
    this.options.onForget();
    this.say();
  }

  private say(): void {
    this.look = { kept: this.places, now: this.now, opening: this.opening };
    for (const listener of [...this.listeners]) listener();
  }
}
