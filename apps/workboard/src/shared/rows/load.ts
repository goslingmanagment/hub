import {
  parseWbCursor, WB_KIND_LANES, WbRowSet, wbLostBetween, wbNeedQueries, wbNeedText, wbPeriodRead, wbPulsePageRead, WB_NEEDS_TEXT_MAX, type WbCursor, type WbNeed, type WbPageRead, type WbRowsAnswer, type WbViewer, type WireChange,
} from "@agency_hub_core/shared";
import { daysInRange } from "@agency_hub_core/look/moscow";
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
  held?: string[];
  need?: string[];
  more?: string;
  /** What changed after it, of the rows of a visit before; with what else they are of. */
  since?: WbCursor;
  workOnly?: "1";
  epoch?: string;
  rights?: string;
}

export type AskRows = (query: RowsQuery) => Promise<WbRowsAnswer>;
type Portion = WbRowsAnswer & { list?: WbPageRead; updates?: readonly WireChange[] };
type Replacement = { base?: RowsBase };

const joined = ({ rows, updates }: Portion) => updates?.length ? [...rows, ...updates] : rows;

/** So many walks through the lists of «Пульс» side by side: a screen of several pages waits for them all. */
const LISTS_AT_ONCE = 3;
const periodSale = (need: WbNeed) => need.kind === "sale" && wbPeriodRead(need);
/** A team history longer than two weeks can outweigh the whole sales chart. */
const longTeamHistory = ({ kind, days, users, keys }: WbNeed) =>
  kind === "shiftQuality" && !users && !keys && !!days && daysInRange(days.from, days.to) > 14;

type PeriodRead = { budget: number; needs: WbNeed[] };

/** Reuse the usual page, user and day checks for scheduling only. This set never enters the store. */
function outsidePending(gaps: WbNeed[], pending: Iterable<PeriodRead>): WbNeed[] {
  const planned = new WbRowSet();
  for (const { needs } of pending) planned.load(needs, []);
  return planned.missingDays(gaps);
}

/** The requests for these parts. The lists are megabytes: nothing else waits behind one. */
function walksOf(needs: readonly WbNeed[], separateTeam = false): string[][] {
  const lists = needs.filter(wbPulsePageRead);
  // An empty week may need a card outside the period. Do not make the figures wait behind
  // that unbounded report read, or collapse the entire period back to small portions.
  const rest = needs.filter((need) => !wbPulsePageRead(need));
  const batches: WbNeed[][] = [];
  if (separateTeam || rest.some(periodSale)) {
    const period = rest.filter(wbPeriodRead);
    // Keep an entire team's quality rows off the critical path to the sales chart.
    // Personal numbers and serial renewals can stay in a single request.
    if (separateTeam) {
      batches.push(period.filter(({ kind }) => kind !== "shiftQuality"), period.filter(({ kind }) => kind === "shiftQuality"));
    } else batches.push(period);
    batches.push(rest.filter((need) => !wbPeriodRead(need)));
  } else batches.push(rest);
  if (!lists.length) return batches.flatMap(wbNeedQueries);
  const lanes = Array.from({ length: LISTS_AT_ONCE }, (_, lane) => lists.filter((_need, i) => i % LISTS_AT_ONCE === lane));
  return [...batches, ...lanes].flatMap(wbNeedQueries);
}

/** The memory was replaced, or something was taken from the reader, after the answer was asked for: it may bring back what is gone. */
class Outlived extends Error {}

const sameScope = (base: RowsBase, answer: WbRowsAnswer) =>
  base.epoch === answer.epoch && base.rights === answer.rights && base.schema === answer.schema;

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
  onLoss: () => void;
}

export class RowLoader {
  private readonly parts = new Map<string, Part>();
  private readonly queue = new Map<string, Part>();
  private flushing = false;
  /** A background tier may yield its next portion to the parts the open desk is waiting for. */
  private readonly interactive = new Set<Promise<void>>();
  private readonly periods = new Map<Promise<void>, PeriodRead>();
  private readonly catchingUp = new WeakMap<RowsBase, { work: number; reply: Promise<WbRowsAnswer> }>();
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
    const release = store.holdPortions();
    try {
      const brought = await rest;
      const taken = brought !== null && store.era === era;
      if (taken) store.add(brought.sets, brought.rows);
      return taken;
    } finally {
      this.coming.delete(coming);
      release();
      this.flushSoon();
    }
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
        if (store.base && this.periods.size) {
          await this.yieldToPeriod(walk);
          if (this.walk !== walk || store.era !== era) return false;
        }
        for await (const answer of this.portions({ tier: "1" }, { background: true })) {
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
          // The screen can discover its questions only after the new rows have been rendered.
          // Yield a task to its effects before asking for another megabyte.
          if (answer.more && !this.interactive.size && !this.periods.size) {
            await new Promise<void>((resume) => setTimeout(resume, 0));
            if (this.walk !== walk || store.era !== era) return false;
          }
          if (answer.more && this.periods.size) {
            await this.yieldToPeriod(walk);
            if (this.walk !== walk || store.era !== era) return false;
          }
          while (answer.more && this.interactive.size) {
            await Promise.allSettled(this.interactive);
            if (this.walk !== walk || store.era !== era) return false;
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

  /** One budget across quick switches. A longer team read gets time to finish both
   * parts before the background tier asks for much of the same month again. */
  private async yieldToPeriod(walk: number): Promise<void> {
    const start = performance.now();
    while (this.walk === walk && this.periods.size) {
      const budget = Math.max(...Array.from(this.periods.values(), (read) => read.budget));
      const left = start + budget - performance.now();
      if (left <= 0) {
        this.periods.clear();
        return;
      }
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<void>((resume) => { timeout = setTimeout(resume, left); });
      await Promise.race([Promise.allSettled(this.periods.keys()), deadline]);
      clearTimeout(timeout);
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
  async anew(missing: (rows: WbRowSet, viewer: WbViewer) => readonly WbNeed[], checkRights: boolean): Promise<void> {
    const { store } = this.options;
    const walk = ++this.walk;
    const rows = new WbRowSet();
    let era = store.era;
    const first: Replacement = {};
    if (this.nothing !== null) this.setNothing({ ...this.nothing, asking: true });
    const asked = new Map<string, WbNeed>();
    const take = async (query: RowsQuery) => {
      for await (const answer of this.portions(query, { replacement: first })) {
        if (this.walk !== walk || store.era !== era) throw new Outlived();
        const base = first.base ??= baseOf(answer);
        // Even a continuation runs under today's grants. Never finish a replacement with a different viewer's rows.
        const lost = this.dropIfLost(answer, era);
        if (!sameScope(base, answer) || base.cut !== answer.cut) throw new Outlived();
        rows.load(answer.sets, joined(answer), answer.list);
        if (lost) {
          store.replace(base, rows);
          era = store.era;
        }
      }
    };
    try {
      await take({ tier: "1" });
    } catch (error) {
      // Hub reported changed grants but we could not learn whose rows may stay. Do not retain them across retries.
      if (checkRights && !first.base && store.era === era && store.base) {
        this.options.onLoss();
        store.drop();
      }
      if (this.walk === walk && store.base === null && !(error instanceof Outlived)) this.setNothing({ error: errorOf(error), asking: false });
      throw error;
    }
    const base = first.base!;
    for (let round = 0; round < ROUNDS_MAX; round += 1) {
      const needs = missing(rows, base.viewer).filter((need) => !asked.has(wbNeedText(need)));
      if (needs.length === 0) break;
      for (const need of needs) asked.set(wbNeedText(need), need);
      for (const need of walksOf(rows.missingDays(needs))) await take({ need });
    }
    if (this.walk !== walk || store.era !== era) throw new Outlived();
    this.clear();
    for (const [text, need] of asked) {
      if (!isWhole(rows, need)) this.parts.set(text, { need, holders: 0, state: "absent", error: null, attempts: 0 });
    }
    this.version += 1;
    this.nothing = null;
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
    this.periods.clear();
    this.interactive.clear();
  }

  /** A bounded hint, recomputed after each foreground read. Not used on renewal: those rows
   * are a different memory and may belong to a different reader. */
  private background(query: RowsQuery): RowsQuery {
    let room = Math.min(1_800, WB_NEEDS_TEXT_MAX - (query.more?.length ?? 0));
    const held: string[] = [];
    for (const need of this.options.store.source.heldDays()) {
      if (!wbPeriodRead(need)) continue;
      const text = wbNeedText(need);
      room -= encodeURIComponent(text).length + "held=&".length;
      if (room < 0 || held.length >= 30) break;
      held.push(text);
    }
    return held.length ? { ...query, held } : query;
  }

  private async *portions(
    first: RowsQuery,
    { background, parts, replacement }: { background?: boolean; parts?: readonly WbNeed[]; replacement?: Replacement },
  ): AsyncGenerator<Portion> {
    let query: RowsQuery | null = first;
    const seen = new Set<string>();
    const release = this.options.store.holdPortions(parts);
    try {
      while (query !== null) {
        const { store, ask } = this.options;
        const { era } = store;
        const answer: WbRowsAnswer = await ask(background ? this.background(query) : query);
        const base = replacement ? replacement.base : store.base;
        const updates = base && store.era === era && sameScope(base, answer)
          ? await this.updatesTo(base, answer, era, !!replacement)
          : undefined;
        // Sets name only finished pages. Remember earlier portions too, without advancing the stream's cursor.
        for (const row of answer.rows) if (row.k === "pulse" && !("del" in row)) seen.add(row.i);
        const through = answer.sets.some(wbPulsePageRead) ? parseWbCursor(answer.cursor)?.chat : undefined;
        yield { ...answer, ...(updates && { updates }), ...(through !== undefined && { list: { kind: "pulse", through, seen } }) };
        query = answer.more === null ? null : { more: answer.more };
      }
    } finally {
      release();
    }
  }

  /**
   * A sales split can change both a resident day and a missing day in one revision.
   * If HTTP beat the stream, join all work changes before publishing any part of that
   * revision. During replacement the stream itself waits for us. Never advance its cursor.
   */
  private async updatesTo(base: RowsBase, answer: WbRowsAnswer, era: number, replacing: boolean): Promise<WireChange[] | undefined> {
    if (!answer.sets.some(({ kind }) => WB_KIND_LANES[kind] === "work") &&
        !answer.rows.some(({ k }) => WB_KIND_LANES[k] === "work")) return;
    // A row at an unchanged revision can have different fields under a new wire cut.
    if (base.cut !== answer.cut) {
      if (!replacing) this.options.onOther();
      throw new Outlived();
    }
    const work = parseWbCursor(answer.readAt ?? answer.cursor)!.work;
    if (work <= parseWbCursor(base.cursor)!.work) return;
    const { store } = this.options;
    const walk = this.walk;
    let next: WbRowsAnswer;
    try {
      next = await this.workChanges(base, work);
    } catch (error) {
      // The stream may have delivered the entire update while its HTTP copy was on the way.
      if (!replacing && walk === this.walk && store.era === era && store.base && parseWbCursor(store.base.cursor)!.work >= work) return;
      throw error;
    }
    if (sameScope(base, next) && next.cut === answer.cut && next.changes && parseWbCursor(next.cursor)!.work >= work) {
      return next.changes.filter(({ k }) => WB_KIND_LANES[k] === "work");
    }
    // Access changed or the gap is too large to close. Rebuild the memory in one step.
    if (store.era === era) {
      this.dropIfLost(next, era);
      if (!replacing) this.options.onOther();
    }
    throw new Outlived();
  }

  /** Simultaneous reads of the same memory can share one catch-up. A new frame replaces the base. */
  private workChanges(base: RowsBase, work: number): Promise<WbRowsAnswer> {
    const current = this.catchingUp.get(base);
    if (current && current.work >= work) return current.reply;
    const { cursor: since, epoch, rights } = base;
    const reply = this.options.ask({ since, epoch, rights, workOnly: "1" }).finally(() => {
      if (this.catchingUp.get(base)?.reply === reply) this.catchingUp.delete(base);
    });
    this.catchingUp.set(base, { work, reply });
    return reply;
  }

  /** The same access check for a replacement, a side read and the reply to a cached copy. */
  dropIfLost(answer: WbRowsAnswer, era: number): boolean {
    const { store } = this.options;
    if (store.era !== era || !store.base || store.base.rights === answer.rights) return false;
    let viewer: WbViewer | null;
    try {
      viewer = baseOf(answer).viewer;
    } catch {
      // An incompatible release may have changed the description of the reader too.
      viewer = null;
    }
    if (!wbLostBetween(store.base.viewer, viewer).length) return false;
    this.options.onLoss();
    store.drop();
    return true;
  }

  /** A side read must still belong to this memory. */
  current(answer: WbRowsAnswer, era: number): boolean {
    const { store, onOther } = this.options;
    if (store.era !== era) return false;
    if (store.base && sameScope(store.base, answer)) return true;
    this.dropIfLost(answer, era);
    onOther();
    return false;
  }

  private take(answer: Portion, era: number): void {
    if (!this.current(answer, era)) throw new Outlived();
    this.options.store.add(answer.sets, joined(answer), answer.list);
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
      if (!parts.length) return;
      const requested = parts.map((part) => part.need);
      const gaps = this.options.store.source.missingDays(requested);
      const separate = gaps.some(longTeamHistory) && gaps.some(periodSale);
      const deferred = separate && this.periods.size > 0;
      const first = deferred ? outsidePending(gaps, this.periods.values()) : gaps;
      const run = this.fetch(parts, requested, walksOf(first, separate), deferred);
      if (parts.some(({ need }) => need.kind === "pulse")) {
        this.interactive.add(run);
        void run.finally(() => this.interactive.delete(run));
      } else if (parts.some(({ need }) => wbPeriodRead(need) && need.days!.from !== need.days!.to)) {
        this.periods.set(run, { budget: separate ? 2 * SECOND : SECOND, needs: first.filter(wbPeriodRead) });
        void run.finally(() => this.periods.delete(run));
      }
    });
  }

  private async fetch(parts: readonly Part[], requested: WbNeed[], walks: string[][], deferred: boolean): Promise<void> {
    const { store } = this.options;
    const era = store.era;
    let failure: unknown = null;
    // The days already here count towards the answer too. Hold them even if the screen closes mid-read.
    const read = async (need: string[]) => {
      try {
        for await (const answer of this.portions({ need }, { parts: requested })) this.take(answer, era);
      } catch (error) {
        failure ??= error;
      }
    };
    await Promise.all(walks.map(read));
    // A week could still be coming, fail, or finish without some of its days. No promise
    // constitutes coverage. Recover every remaining gap against the actual store.
    if (deferred && failure === null && store.era === era && parts.some((part) => this.parts.get(wbNeedText(part.need)) === part)) {
      await Promise.all(walksOf(store.source.missingDays(requested.filter(wbPeriodRead))).map(read));
    }
    for (const part of parts) {
      const text = wbNeedText(part.need);
      // The memory was replaced meanwhile, and with it every question.
      if (this.parts.get(text) !== part) continue;
      // After a screen closes, trimming can evict days of its read. Do not mark those absent for a later visit.
      if (isWhole(store.source, part.need) || (part.holders === 0 && (failure !== null || part.need.days))) {
        this.parts.delete(text);
      } else if (failure === null) {
        // Asked for and not to be had from the rows: nobody asks again.
        part.state = "absent";
        part.error = null;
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
