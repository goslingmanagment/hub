import { parseWbCursor, WB_KIND_LANES, type WbCursor, type WbHealth, type WbKindName, type WbLane } from "@agency_hub_core/shared";
import { formatTimeOfDay } from "@agency_hub_core/ui/format";
import type { Link } from "./feed.js";

/**
 * What a screen may say of how fresh its numbers are: nothing while they are right to the moment, and in plain words when
 * they are not. A number is never quietly old.
 */

/** Rows this far behind the data are «обновляется»; less is a blink. */
const BEHIND_MS = 2_000;

export interface Fresh {
  state:
    | "ok"
    /** They are being computed: true to a moment ago, and about to change. */
    | "updating"
    /** Hub found a kind wrong or has not checked it since: right for `asOf` only. */
    | "checking"
    /** The ledger does not answer: its figures are of `asOf`. */
    | "ledger"
    /** Ten seconds without a word from Hub. */
    | "offline";
  /** Milliseconds; null — nothing to say, or not known. */
  asOf: number | null;
}

export const FRESH: Fresh = { state: "ok", asOf: null };

/** «» — nothing to say. */
export function freshWords({ state, asOf }: Fresh): string {
  const at = asOf === null ? "" : ` на ${formatTimeOfDay(asOf)}`;
  switch (state) {
    case "ok": return "";
    case "updating": return "Обновляется";
    case "checking": return `Проверяем, данные${at}`;
    case "ledger": return `Данные ledger${at}`;
    case "offline": return `Нет связи, данные${at}`;
  }
}

const LEDGER_KINDS: readonly WbKindName[] = ["ledgerPay", "ledgerReport", "ledgerQuestion"];

export class RowStatus {
  private health: WbHealth = { unverified: [], rebuilding: [], ledger: { ok: true, asOf: null } };
  private behind: Record<WbLane, number> = { chat: 0, work: 0 };
  /** The page has just come with its rows: nothing is said until something is wrong. */
  private link: Link = { state: "up", heardAt: Date.now() };
  private anew = false;
  /** What the person wrote themselves is in the rows from this cursor on. */
  private written: Record<WbLane, number> = { chat: 0, work: 0 };
  private reached: Record<WbLane, number> = { chat: 0, work: 0 };
  private readonly listeners = new Set<() => void>();
  private readonly said = new Map<string, Fresh>();

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  /** Of what is made of these kinds; one object for as long as it says one thing. */
  of(kinds: ReadonlySet<WbKindName>): Fresh {
    const next = this.look(kinds);
    const key = [...kinds].sort().join(" ");
    const before = this.said.get(key) ?? FRESH;
    if (before.state === next.state && before.asOf === next.asOf) return before;
    this.said.set(key, next);
    return next;
  }

  get offline(): boolean {
    return this.link.state === "down";
  }

  setLink(link: Link): void {
    const spoken = link.state === "up" && this.link.state === "up";
    this.link = link;
    // Every word of Hub moves the time; the screens are drawn when the state does.
    if (!spoken) this.tell();
  }

  setHealth(health: WbHealth): void {
    this.health = health;
    this.tell();
  }

  /** From the start of asking for every row again until they are in place of the old ones. */
  setAnew(anew: boolean): void {
    if (this.anew === anew) return;
    this.anew = anew;
    this.tell();
  }

  setBehind(behind: Record<WbLane, number>): void {
    this.behind = behind;
    this.tell();
  }

  setReached(cursor: WbCursor): void {
    const waited = this.waiting();
    this.reached = parseWbCursor(cursor) ?? this.reached;
    if (waited) this.tell();
  }

  setWritten(cursor: WbCursor): void {
    this.written = parseWbCursor(cursor) ?? this.written;
    if (this.waiting()) this.tell();
  }

  private waiting(lanes: readonly WbLane[] = ["chat", "work"]): boolean {
    return lanes.some((lane) => this.written[lane] > this.reached[lane]);
  }

  private look(kinds: ReadonlySet<WbKindName>): Fresh {
    if (this.link.state === "down") return { state: "offline", asOf: this.link.heardAt };
    const wrong = this.health.unverified.filter(({ kind }) => kinds.has(kind)).map(({ asOf }) => Date.parse(asOf));
    if (wrong.length > 0) return { state: "checking", asOf: Math.min(...wrong) };
    if (!this.health.ledger.ok && LEDGER_KINDS.some((kind) => kinds.has(kind))) {
      return { state: "ledger", asOf: this.health.ledger.asOf === null ? null : Date.parse(this.health.ledger.asOf) };
    }
    const lanes = [...new Set([...kinds].map((kind) => WB_KIND_LANES[kind]))];
    const late = this.anew || this.link.state === "catching" || lanes.some((lane) => this.behind[lane] > BEHIND_MS)
      || this.health.rebuilding.some((kind) => kinds.has(kind)) || this.waiting(lanes);
    return late ? { state: "updating", asOf: null } : FRESH;
  }

  /** Whoever says it looks again: something of the above is another, or the screen is made of other kinds. */
  tell(): void {
    for (const listener of [...this.listeners]) listener();
  }
}
