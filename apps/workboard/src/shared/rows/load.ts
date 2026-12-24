import { WbRowSet, wbLostBetween, wbNeedQueries, wbNeedText, type WbCursor, type WbNeed, type WbRowsAnswer, type WbViewer, type WireChange } from "@agency_hub_core/shared";
import { baseOf, type RowsBase, type RowStore } from "./store.js";

/**
 * The rows that do not come with the page: everything the moves between the screens need (`tier`), and the parts a screen
 * asks for because its answer cannot be made without them.
 */

const SECOND = 1_000;
const AGAIN_MS = [2 * SECOND, 5 * SECOND, 15 * SECOND] as const;
/** A builder asks, gets, and may ask for more by what it got. */
const ROUNDS_MAX = 8;

export interface RowsQuery {
  tier?: "1";
  need?: string[];
  more?: string;
  /** What changed after it, of the rows of a visit before; with what else they are of. */
  since?: WbCursor;
  epoch?: string;
  rights?: string;
}

export type AskRows = (query: RowsQuery) => Promise<WbRowsAnswer>;

/** The memory was replaced, or something was taken from the reader, after the answer was asked for: it may bring back what is gone. */
class Outlived extends Error {}

interface Part {
  need: WbNeed;
  /** Answers on the screen that wait for it. */
  holders: number;
  state: "asked" | "failed" | "absent";
  error: Error | null;
  attempts: number;
  timer?: ReturnType<typeof setTimeout>;
}

export interface LoaderOptions {
  ask: AskRows;
  store: RowStore;
  /** An answer of revisions counted anew, or to a reader with other rights than these rows were given for: everything has to be read anew. */
  onOther: () => void;
}

export class RowLoader {
  private readonly parts = new Map<string, Part>();
  private readonly queue = new Map<string, Part>();
  private flushing = false;
  /** The parts that are on their way without having been asked for: whoever lacks one of them waits for it. */
  private readonly coming = new Set<WbRowSet>();
  /** Which walk through everything it is: a later one ends the one before. */
  private walk = 0;
  /** Grows when a part failed, came back or turned out not to be there. */
  version = 0;
  /** Nothing at all is here, and why; null — it is on its way for the first time, or here. */
  nothing: { readonly error: Error; readonly asking: boolean } | null = null;

  constructor(private readonly options: LoaderOptions) {}

  /**
   * Asks for what is not here, one request for whatever the screen misses at one moment, and one for the same part however
   * many wait for it. Returns the way to let go: a part nobody waits for is not asked for a second time.
   */
  want(needs: readonly WbNeed[]): () => void {
    const held = needs.map((need) => {
      const text = wbNeedText(need);
      let part = this.parts.get(text);
      if (part === undefined) {
        part = { need, holders: 0, state: "asked", error: null, attempts: 0 };
        this.parts.set(text, part);
        this.enqueue(text, part);
      }
      part.holders += 1;
      return part;
    });
    return () => {
      for (const part of held) {
        part.holders -= 1;
        if (part.holders === 0 && part.state === "failed") this.forget(part);
      }
    };
  }

  /**
   * These parts come by themselves, a moment after the first screen: the rest of the page, or the rows of a visit before.
   * Nobody asks for them meanwhile; what did not come is asked for then, in one request. Whether they are here.
   */
  async expect(parts: readonly WbNeed[], rest: Promise<{ sets: readonly WbNeed[]; rows: readonly WireChange[] } | null>): Promise<boolean> {
    const { store } = this.options;
    const { era } = store;
    const coming = new WbRowSet();
    coming.load(parts, []);
    this.coming.add(coming);
    const brought = await rest;
    this.coming.delete(coming);
    const taken = brought !== null && store.era === era;
    if (taken) store.add(brought.sets, brought.rows);
    this.flushSoon();
    return taken;
  }

  /** Why these parts are not here; null — they are on their way. */
  stateOf(needs: readonly WbNeed[]): "absent" | { error: Error; asking: boolean } | null {
    let failed: { error: Error; asking: boolean } | null = null;
    for (const need of needs) {
      const part = this.parts.get(wbNeedText(need));
      if (part?.state === "absent") return "absent";
      if (part?.error != null) failed ??= { error: part.error, asking: part.state === "asked" };
    }
    return failed;
  }

  /** The person presses «Повторить», or Hub is heard again: what failed is asked for now. */
  retry(): void {
    for (const [text, part] of this.parts) if (part.state === "failed") this.again(text, part);
  }

  /** The person presses «Повторить» where the rows had nothing to give. */
  askAgain(): void {
    for (const part of [...this.parts.values()]) if (part.state === "absent") this.forget(part);
    this.version += 1;
    this.options.store.wakeAll();
  }

  /**
   * Everything the moves between the screens need: the whole memory for the first time, or the rest of what the page came with.
   * False — another walk took its place.
   */
  async tier(): Promise<boolean> {
    const { store } = this.options;
    const walk = ++this.walk;
    if (this.nothing !== null) this.setNothing({ ...this.nothing, asking: true });
    for (;;) {
      try {
        let era = store.era;
        for await (const answer of this.portions({ tier: "1" })) {
          if (this.walk !== walk) return false;
          if (store.base === null) {
            const rows = new WbRowSet();
            rows.load(answer.sets, answer.rows);
            this.nothing = null;
            store.replace(baseOf(answer), rows);
            era = store.era;
          } else {
            this.take(answer, era);
          }
        }
        return true;
      } catch (error) {
        if (this.walk !== walk) return false;
        if (error instanceof Outlived) continue;
        if (store.base === null) this.setNothing({ error: errorOf(error), asking: false });
        throw error;
      }
    }
  }

  private setNothing(nothing: NonNullable<RowLoader["nothing"]>): void {
    this.nothing = nothing;
    this.options.store.wakeAll();
  }

  /**
   * Everything anew, beside what is on the screen: that changes in one step, once whatever the open screens are made of is
   * here too. `missing` — what they lack of the new rows. An answer that fails fails it all, and nothing is changed. But a
   * reader who has less than the rows here were given for sees none of those a moment longer: the first answer takes their place.
   */
  async anew(missing: (rows: WbRowSet, viewer: WbViewer) => readonly WbNeed[]): Promise<void> {
    const { store } = this.options;
    const walk = ++this.walk;
    const rows = new WbRowSet();
    const first: { base?: RowsBase } = {};
    const asked = new Map<string, WbNeed>();
    const take = async (query: RowsQuery) => {
      for await (const answer of this.portions(query)) {
        const base = first.base ??= baseOf(answer);
        if (answer.epoch !== base.epoch) throw new Outlived();
        rows.load(answer.sets, answer.rows);
        if (store.base !== null && wbLostBetween(store.base.viewer, base.viewer).length > 0) {
          store.drop();
          store.replace(base, rows);
        }
      }
    };
    await take({ tier: "1" });
    const base = first.base!;
    for (let round = 0; round < ROUNDS_MAX; round += 1) {
      const needs = missing(rows, base.viewer).filter((need) => !asked.has(wbNeedText(need)));
      if (needs.length === 0) break;
      for (const need of needs) asked.set(wbNeedText(need), need);
      for (const need of wbNeedQueries(needs)) await take({ need });
    }
    if (this.walk !== walk) return;
    this.clear();
    for (const [text, need] of asked) {
      if (!isWhole(rows, need)) this.parts.set(text, { need, holders: 0, state: "absent", error: null, attempts: 0 });
    }
    this.version += 1;
    store.replace(base, rows);
  }

  stop(): void {
    this.walk += 1;
    this.clear();
  }

  private clear(): void {
    for (const part of this.parts.values()) clearTimeout(part.timer);
    this.parts.clear();
    this.queue.clear();
  }

  private async *portions(first: RowsQuery): AsyncGenerator<WbRowsAnswer> {
    let query: RowsQuery | null = first;
    while (query !== null) {
      const answer: WbRowsAnswer = await this.options.ask(query);
      yield answer;
      query = answer.more === null ? null : { more: answer.more };
    }
  }

  /** Into the memory as it was when this was asked for. */
  private take(answer: WbRowsAnswer, era: number): void {
    const { store, onOther } = this.options;
    if (store.era !== era) throw new Outlived();
    if (answer.epoch !== store.base?.epoch || answer.rights !== store.base.rights) {
      onOther();
      throw new Outlived();
    }
    store.add(answer.sets, answer.rows);
  }

  private forget(part: Part): void {
    clearTimeout(part.timer);
    const text = wbNeedText(part.need);
    if (this.parts.get(text) === part) this.parts.delete(text);
  }

  private enqueue(text: string, part: Part): void {
    this.queue.set(text, part);
    this.flushSoon();
  }

  /** After whatever is drawn now has said what it misses. */
  private flushSoon(): void {
    if (this.flushing) return;
    this.flushing = true;
    queueMicrotask(() => {
      this.flushing = false;
      const parts: Part[] = [];
      for (const [text, part] of this.queue) {
        if ([...this.coming].some((coming) => isWhole(coming, part.need))) continue;
        this.queue.delete(text);
        if (isWhole(this.options.store.source, part.need)) this.parts.delete(text);
        else parts.push(part);
      }
      if (parts.length > 0) void this.fetch(parts);
    });
  }

  private async fetch(parts: readonly Part[]): Promise<void> {
    const { store } = this.options;
    const era = store.era;
    let failure: unknown = null;
    await Promise.all(wbNeedQueries(parts.map((part) => part.need)).map(async (need) => {
      try {
        for await (const answer of this.portions({ need })) this.take(answer, era);
      } catch (error) {
        failure ??= error;
      }
    }));
    for (const part of parts) {
      const text = wbNeedText(part.need);
      // The memory was replaced meanwhile, and with it every question.
      if (this.parts.get(text) !== part) continue;
      if (isWhole(store.source, part.need)) {
        this.parts.delete(text);
      } else if (failure === null) {
        // Asked for and not to be had from the rows: nobody asks again.
        part.state = "absent";
        part.error = null;
      } else if (part.holders === 0) {
        this.parts.delete(text);
      } else if (failure instanceof Outlived) {
        if (store.era !== era) this.enqueue(text, part);
        // Everything is being read anew (`onOther`), and brings this too: until then the same answer would come again.
        else part.timer = setTimeout(() => this.again(text, part), AGAIN_MS[0]);
      } else {
        part.state = "failed";
        part.error = errorOf(failure);
        part.timer = setTimeout(() => this.again(text, part), AGAIN_MS[Math.min(part.attempts, AGAIN_MS.length - 1)]);
        part.attempts += 1;
      }
    }
    this.version += 1;
    store.wakeAll();
  }

  private again(text: string, part: Part): void {
    clearTimeout(part.timer);
    if (part.holders === 0) return this.forget(part);
    part.state = "asked";
    this.version += 1;
    this.enqueue(text, part);
    this.options.store.wakeAll();
  }
}

const errorOf = (failure: unknown) => (failure instanceof Error ? failure : new Error(String(failure)));

function isWhole(rows: Pick<WbRowSet, "read">, { kind, ...where }: WbNeed): boolean {
  return rows.read(kind, where) !== null;
}
