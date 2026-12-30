import { parseWbCursor, WB_KIND_LANES, type WbCursor, type WbHealth, type WbKindName, type WbLane } from "@agency_hub_core/shared";
import { formatTimeOfDay } from "@agency_hub_core/look/format";
import type { Link } from "./feed.js";

/**
 * What a screen may say of how fresh its numbers are: nothing while they are right to the moment, and in plain words when
 * they are not. A number is never quietly old.
 */

/** Rows this far behind the data are «обновляется»; less is a blink. */
const BEHIND_MS = 2_000;
const LANES: readonly WbLane[] = ["chat", "work"];

export interface Fresh {
  state:
    | "ok"
    /** They are being computed: true to a moment ago, and about to change. */
    | "updating"
    /** Hub found a kind wrong or has not checked it since: right for `asOf` only. */
    | "checking"
    /** The ledger does not answer: its figures are of `asOf`. */
    | "ledger"
    /** Ten seconds without a word from Hub, or Hub gives no rows. */
    | "offline"
    /** Hub's rows are of a build this page does not read: nothing more comes to it. */
    | "outdated";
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
    case "outdated": return `Вышла новая версия, данные${at}`;
  }
}

const LEDGER_KINDS: readonly WbKindName[] = ["ledgerPay", "ledgerReport", "ledgerQuestion"];

export class RowStatus {
  private health: WbHealth = { unverified: [], rebuilding: [], ledger: { ok: true, asOf: null } };
  private behind: Record<WbLane, number> = { chat: 0, work: 0 };
  /** The page has just come with its rows: nothing is said until something is wrong. */
  private link: Link = { state: "up", heardAt: Date.now() };
  private anew = false;
  private outdated = false;
  /** What the person wrote themselves is in the rows from this cursor on. */
  private written: Record<WbLane, number> = { chat: 0, work: 0 };
  /** Since when a write is waited for whose rows may never come (`pending`: it may move none); null — they are sure to. */
  private pendingSince: number | null = null;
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

  /** Nothing new comes: what is on the screen may not be so any more. */
  get stands(): boolean {
    return this.outdated || this.link.state === "down";
  }

  setOutdated(): void {
    this.outdated = true;
    this.tell();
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
    // Every lane it waits for has answered what was written before it: none of it was a row of this reader.
    const age = this.pendingSince === null ? 0 : Date.now() - this.pendingSince;
    if (LANES.every((lane) => this.written[lane] <= this.reached[lane] || behind[lane] < age)) this.written = this.reached;
    this.tell();
  }

  setReached(cursor: WbCursor): void {
    const waited = this.waiting();
    this.reached = parseWbCursor(cursor) ?? this.reached;
    if (waited) this.tell();
  }

  setWritten(cursor: WbCursor, pending: boolean): void {
    this.written = parseWbCursor(cursor) ?? this.written;
    this.pendingSince = pending ? Date.now() : null;
    if (this.waiting()) this.tell();
  }

  /** Once the rows have what the person wrote; no longer than `ms`. */
  caughtUp(ms: number): Promise<void> {
    if (!this.waiting()) return Promise.resolve();
    return new Promise((resolve) => {
      const end = () => {
        clearTimeout(timer);
        stop();
        resolve();
      };
      const timer = setTimeout(end, ms);
      const stop = this.subscribe(() => { if (!this.waiting()) end(); });
    });
  }

  private waiting(lanes = LANES): boolean {
    return lanes.some((lane) => this.written[lane] > this.reached[lane]);
  }

  /** May the tab use this summary in place of reading all its inputs? The age warning applies to both. */
  canUseSummary(summary: WbKindName, kinds: ReadonlySet<WbKindName>): boolean {
    return !this.stands && !this.late(kinds) && !this.health.unverified.some(({ kind, inherited }) => kind === summary && !inherited);
  }

  private late(kinds: ReadonlySet<WbKindName>): boolean {
    const lanes = [...new Set([...kinds].map((kind) => WB_KIND_LANES[kind]))];
    return this.anew || this.link.state === "catching" || lanes.some((lane) => this.behind[lane] > BEHIND_MS)
      || this.health.rebuilding.some((kind) => kinds.has(kind)) || this.waiting(lanes);
  }

  private look(kinds: ReadonlySet<WbKindName>): Fresh {
    if (this.outdated) return { state: "outdated", asOf: this.link.heardAt };
    if (this.link.state === "down") return { state: "offline", asOf: this.link.heardAt };
    const wrong = this.health.unverified.filter(({ kind }) => kinds.has(kind)).map(({ asOf }) => Date.parse(asOf));
    if (wrong.length > 0) return { state: "checking", asOf: Math.min(...wrong) };
    if (!this.health.ledger.ok && LEDGER_KINDS.some((kind) => kinds.has(kind))) {
      return { state: "ledger", asOf: this.health.ledger.asOf === null ? null : Date.parse(this.health.ledger.asOf) };
    }
    return this.late(kinds) ? { state: "updating", asOf: null } : FRESH;
  }

  /** Whoever says it looks again: something of the above is another, or the screen is made of other kinds. */
  tell(): void {
    for (const listener of [...this.listeners]) listener();
  }
}
