import { hashKey, replaceEqualDeep } from "@tanstack/react-query";
import { wbBuild, wbNeedText, type WbBuilder, type WbCursor, type WbKindName, type WbNeed, type WbRowSet, type WbViewer } from "@agency_hub_core/shared";
import type { RowLoader } from "./load.js";
import type { RowStore } from "./store.js";

/**
 * The answers of the screens, made of the rows and remembered: the same question of the same rows is not counted twice,
 * neither by a second component nor by the next drawing. What did not change keeps its identity, so a frame about one
 * shift draws that shift alone.
 */

/** Answers no longer on the screen that are kept, a builder: going back finds them. */
const KEPT = 8;

export type Built<Answer> =
  | { state: "here"; value: NonNullable<Answer> }
  /** Not all of it is here: never a number made of a part. */
  | { state: "waiting"; needs: readonly WbNeed[] }
  | { state: "failed"; needs: readonly WbNeed[]; error: Error; asking: boolean }
  /** `told` — the rows are all here and the builder says `null`: there is no such thing, or not for this reader. Else they do not have it. */
  | { state: "absent"; told: boolean };

/** The moment an answer is made for: it moves by itself once a minute, for every answer at once, and never in a drawing. */
export interface RowClock {
  now(): Date;
  readonly tick: number;
}

/** One question to one builder, as a component listens to it. */
export interface Reading<Answer> {
  watch(listener: () => void): () => void;
  read(): Built<Answer>;
  /** What it was made of. */
  kinds(): ReadonlySet<WbKindName>;
}

interface Entry {
  built: Built<unknown>;
  /** What it was made of, asked or not here: `version` of each at that moment. */
  versions: ReadonlyMap<WbKindName, number>;
  reads: readonly WbNeed[];
  /** An incomplete set was inspected against this cursor. The same row can arrive on the stream unchanged. */
  cursor: WbCursor | null;
  era: number;
  tick: number;
  /** Of an answer that lacks something: what the loader knew then. */
  loads: number | null;
}

interface Question {
  builder: WbBuilder<unknown, unknown>;
  query: unknown;
  entry: Entry | null;
  watchers: number;
}

const kindsOf = ({ entry }: Question): ReadonlySet<WbKindName> => new Set(entry?.versions.keys());

const WAITING: Built<never> = { state: "waiting", needs: [] };
const ABSENT: Built<never> = { state: "absent", told: false };
const TOLD: Built<never> = { state: "absent", told: true };

/** Null — the builder failed on rows that are all here: its mistake must not take the whole screen. */
function make(...asked: Parameters<typeof wbBuild<unknown, unknown>>): ReturnType<typeof wbBuild<unknown, unknown>> | null {
  try {
    return wbBuild(...asked);
  } catch (error) {
    console.error(`Workboard: ${asked[0].operation} was not made of the rows`, error);
    return null;
  }
}

export class RowAnswers {
  private readonly questions = new Map<WbBuilder<unknown, unknown>, Map<string, Question>>();
  /** The kinds whose answers stand still, and how many want it. */
  private readonly held = new Map<WbKindName, number>();
  /** Every answer while there is nothing at all, one object for as long as it says one thing. */
  private nothing: { of: RowLoader["nothing"]; built: Built<never> } = { of: null, built: WAITING };

  constructor(
    private readonly store: RowStore, private readonly loader: RowLoader, private readonly clock: RowClock,
    /** Another question is on the screen, or one has left it: `kinds` are others. */
    private readonly onOpen: () => void,
  ) {}

  reading<Query, Answer>(builder: WbBuilder<Query, Answer>, query: Query): Reading<Answer> {
    const key = hashKey([query]);
    const ask = () => this.question(builder as WbBuilder<unknown, unknown>, key, query);
    const kinds = () => kindsOf(ask());
    return {
      watch: (listener) => {
        const question = ask();
        question.watchers += 1;
        const stop = this.store.watch({ kinds: () => kindsOf(question), followsCursor: () => question.entry?.cursor != null, wake: listener });
        if (question.watchers === 1) this.onOpen();
        return () => {
          question.watchers -= 1;
          stop();
          if (question.watchers === 0) this.onOpen();
        };
      },
      read: () => this.answer(ask()) as Built<Answer>,
      kinds,
    };
  }

  /** What the open screens are made of. */
  kinds(): ReadonlySet<WbKindName> {
    return new Set(this.open().flatMap((question) => [...kindsOf(question)]));
  }

  /** From which day on the open screens read the kind; «» — all of it. */
  inUseFrom(kind: WbKindName): string {
    let from = "9999-12-31";
    for (const { entry } of this.open()) {
      for (const read of entry?.reads ?? []) {
        if (read.kind === kind && (read.days?.from ?? "") < from) from = read.days?.from ?? "";
      }
    }
    return from;
  }

  /**
   * An answer already made of the kind stays as it is until it is let go of, whatever its rows become: something on the
   * screen plays its leaving first. What is taken from the reader, or read anew, goes at once all the same.
   */
  hold(kind: WbKindName): () => void {
    this.held.set(kind, (this.held.get(kind) ?? 0) + 1);
    return () => {
      this.held.set(kind, this.held.get(kind)! - 1);
      this.store.wakeAll();
    };
  }

  /** What the open screens lack of these rows. */
  missing(rows: Pick<WbRowSet, "read">, viewer: WbViewer): WbNeed[] {
    const needs = new Map<string, WbNeed>();
    for (const { builder, query } of this.open()) {
      const made = make(builder, rows, query, viewer, this.clock.now());
      if (made?.ok === false) for (const need of made.needs) {
        const text = wbNeedText(need);
        if (!need.roster || !needs.has(text)) needs.set(text, need);
      }
    }
    return [...needs.values()];
  }

  private open(): Question[] {
    return [...this.questions.values()].flatMap((asked) => [...asked.values()].filter((question) => question.watchers > 0));
  }

  private question(builder: WbBuilder<unknown, unknown>, key: string, query: unknown): Question {
    let asked = this.questions.get(builder);
    if (asked === undefined) this.questions.set(builder, asked = new Map());
    let question = asked.get(key);
    if (question === undefined) {
      question = { builder, query, entry: null, watchers: 0 };
      const idle = [...asked].filter(([, one]) => one.watchers === 0);
      for (const [old] of idle.slice(0, Math.max(0, idle.length - KEPT + 1))) asked.delete(old);
    } else {
      asked.delete(key);
    }
    // The latest asked stands last.
    asked.set(key, question);
    return question;
  }

  private answer(question: Question): Built<unknown> {
    const { store, loader, clock } = this;
    const { entry } = question;
    if (store.base === null) return this.without(loader.nothing);
    if (entry?.built.state === "here" && entry.era === store.era && [...entry.versions.keys()].some((kind) => (this.held.get(kind) ?? 0) > 0)) return entry.built;
    if (entry !== null && entry.era === store.era && entry.tick === clock.tick
      && (entry.cursor === null || entry.cursor === store.base.cursor)
      && (entry.loads === null || entry.loads === loader.version)
      && [...entry.versions].every(([kind, version]) => store.version(kind) === version)) return entry.built;

    const reads: WbNeed[] = [];
    const cursor = store.base.cursor;
    let inspected = false;
    const made = make(question.builder, {
      read: (kind, where, inspect) => {
        reads.push({ kind, ...where });
        if (inspect) inspected = true;
        return store.source.read(kind, where, inspect);
      },
    }, question.query, store.base.viewer, clock.now(), cursor);
    question.entry = {
      built: same(entry?.built, made === null ? ABSENT : made.ok ? builtOf(made.value) : this.lacking(made.needs)),
      versions: new Map(reads.map(({ kind }) => [kind, store.version(kind)])),
      cursor: inspected ? cursor : null,
      reads, era: store.era, tick: clock.tick, loads: made?.ok === false ? loader.version : null,
    };
    return question.entry.built;
  }

  private without(nothing: RowLoader["nothing"]): Built<never> {
    if (this.nothing.of !== nothing) this.nothing = { of: nothing, built: nothing === null ? WAITING : { state: "failed", needs: [], ...nothing } };
    return this.nothing.built;
  }

  private lacking(needs: readonly WbNeed[]): Built<unknown> {
    const state = this.loader.stateOf(needs);
    if (state === "absent") return ABSENT;
    return state === null ? { state: "waiting", needs } : { state: "failed", needs, ...state };
  }
}

const builtOf = (value: unknown): Built<unknown> => (value === null || value === undefined ? TOLD : { state: "here", value });

/** The answer before, where it says the same: nobody draws it again. */
function same(before: Built<unknown> | undefined, after: Built<unknown>): Built<unknown> {
  if (before === undefined) return after;
  if (before.state === "here" && after.state === "here") {
    const value = replaceEqualDeep(before.value, after.value);
    return value === before.value ? before : { state: "here", value };
  }
  if (!("needs" in before && "needs" in after) || hashKey(before.needs) !== hashKey(after.needs)) return after;
  if (before.state === "failed" ? after.state === "failed" && before.error === after.error && before.asking === after.asking : after.state === "waiting") return before;
  // The same parts, whatever became of them: whoever holds them lets go at another list, and would ask for a failed one at once.
  return { ...after, needs: before.needs };
}
