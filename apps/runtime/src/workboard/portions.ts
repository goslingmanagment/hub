import { readWbKeys, readWbScreenKeys, type Database, type WbRowKey } from "@agency_hub_core/db";
import {
  isWbPulseRoster, isWbShiftSummary, packViewer, parseWbCursor, parseWbNeed, visible, wbDaysOutside, wbNeedText, wbPeriodRead, wbPulsePageRead, WB_NEEDS_TEXT_MAX, type WbCursor, type WbNeed, type WbRowsAnswer, type WbRowsState, type WireRow,
} from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import { BadRequestError } from "../services/errors.ts";
import { tierNeeds } from "./depths.ts";
import { readDocuments } from "./documents.ts";
import { readWbMoment, WB_SCHEMA, type WbMoment } from "./moment.ts";
import { wbCutOf, wbRightsOf, type WbReader } from "./reader.ts";
import { filled, inViewerSnapshot } from "./rows-read.ts";
import { changesSince } from "./stream.ts";
import { wireOf } from "./wire.ts";

/** Rows by the parts a reader names, in answers of a bearable size: what is left is asked for by the answer's own word. */

export interface WbLimits {
  rows: number;
  bytes: number;
  /** The moment, ms, after which nothing more is read. */
  until?: number;
}

const PORTION: WbLimits = { rows: 2_000, bytes: 1_000_000 };
// The desk needs the last fan before it can draw. A whole page incl. readings was up to 3.15 MB in December.
const PULSE: WbLimits = { ...PORTION, bytes: 4_000_000 };
// The first answer to a change of period can hold a month with its comparisons. A continuation, the
// cold background tier and mixed requests stay small. One snapshot also means one viewer and one health check.
const PERIOD: WbLimits = { rows: 4_000, bytes: 4_000_000 };
// Once a screen has provided complete periods, its remaining journal fits in one bounded transfer.
const WARM_JOURNAL: WbLimits = { rows: 4_000, bytes: 2_400_000 };
/** Whether the reader sees a row is known by its audience alone; the documents are read for the rows they see. */
const LOOKED_AT_ONCE = 5_000;
/** So many documents first; then, by what those weighed, as many as the portion still has room for. */
const READ_FIRST = 50;
const READ_AT_ONCE = { least: 10, most: 500 };

/** The first part goes on after this key. */
interface Rest {
  needs: readonly WbNeed[];
  after: string | null;
}

interface Portion extends Pick<WbRowsState, "rows" | "sets" | "absent">, Pick<WbRowsAnswer, "readings"> {
  rest: Rest | null;
  /** So many of the rows are of the parts that are here whole; the others are the beginning of the next one. */
  whole: number;
}

export const emptyPortion = (): Portion => ({ rows: [], sets: [], absent: [], rest: null, whole: 0 });

/** The parts of it that are here whole. */
export const wholeOf = ({ rows, sets, whole }: Portion): Pick<Portion, "rows" | "sets"> => ({ rows: rows.slice(0, whole), sets: [...sets] });

/**
 * `before` — rows of the same moment the reader has already: they are not sent again. `portion` is filled as the rows are
 * read: whoever cannot wait for the end takes what is whole by then.
 */
export async function readPortion(
  tx: Database, { viewer, journal }: WbReader, moment: WbMoment, asked: Rest, limits: WbLimits = PORTION,
  { db, warm = false, before = [], portion = emptyPortion(), detailsFor, roster = false, pulseThrough }: {
    db?: Database; warm?: boolean; before?: readonly WireRow[]; portion?: Portion;
    detailsFor?: (rows: readonly WireRow[]) => ReadonlySet<number>;
    roster?: boolean; pulseThrough?: number | undefined;
  } = {},
): Promise<Portion> {
  // A range and a detail can ask for the same shift in either order. Send the richer answer once.
  let selected: ReadonlySet<number> | undefined;
  const detailed = new Set(asked.needs.flatMap((need) => need.kind === "shiftQuality" ? need.keys ?? [] : []));
  const given = new Set(before
    .filter((row) => (!isWbShiftSummary(row) || !detailed.has(row.i)) && (roster || !isWbPulseRoster(row)))
    .map((row) => `${row.k}:${row.i}`));
  let bytes = 0;
  let lastTurn = Date.now();
  let visited = 0;
  const late = () => limits.until !== undefined && Date.now() > limits.until;

  // Only the two pieces of the page and the initial warm journal are planned by the server.
  // Batch their small key lists. The documents themselves still come one slice at a time.
  const parts = (limits.until !== undefined || warm) && asked.after === null && !late()
    ? asked.needs.filter(({ kind }) => kind !== "sale" && kind !== "pulse" && filled(moment.kinds, kind))
    : [];
  const starts = parts.length >= 3 ? await readWbScreenKeys(tx, parts, LOOKED_AT_ONCE) : undefined;

  /** The rows of these keys, in their order. The last one that went in; null — all of them did. */
  const give = async (need: WbNeed, keys: readonly WbRowKey[]): Promise<{ stoppedAfter: string | null } | null> => {
    let last: string | null = null;
    const began = bytes;
    for (let from = 0, atOnce = READ_FIRST; from < keys.length;) {
      if (late()) return { stoppedAfter: last };
      const slice = keys.slice(from, from + atOnce);
      const fresh = slice.filter(({ key }) => !given.has(`${need.kind}:${key}`));
      const stored = await readDocuments(db, tx, moment.epoch, need.kind, fresh);
      for (const { key } of slice) {
        // A hot journal can run through thousands of cached documents without giving the API another turn.
        if (limits.until === undefined && visited++ % 64 === 0 && Date.now() - lastTurn >= 8) {
          await new Promise<void>((resume) => { setImmediate(resume); });
          lastTurn = Date.now();
        }
        const row = stored.get(key);
        const detail = row?.kind === "shiftQuality" && (detailed.has(key) || (row.userId !== null && selected?.has(row.userId)));
        const wire = row === undefined ? null : wireOf(row, viewer, journal && !detail, roster);
        if (wire !== null) {
          // Count the bytes actually sent. A complete page may already be held in the tab.
          const supplement = pulseThrough !== undefined && wire.k === "pulse" && wire.r <= pulseThrough
            ? { i: wire.i, r: wire.r, reading: (wire as WireRow<"pulse">).x.reading ?? null } : null;
          const size = Buffer.byteLength(JSON.stringify(supplement ?? wire));
          const count = portion.rows.length + (portion.readings?.length ?? 0);
          if (count > 0 && (count >= limits.rows || bytes + size > limits.bytes)) return { stoppedAfter: last };
          bytes += size;
          if (supplement) (portion.readings ??= []).push(supplement);
          else portion.rows.push(wire);
          given.add(`${need.kind}:${key}`);
        }
        last = key;
      }
      from += slice.length;
      const weight = Math.max((bytes - began) / from, 1);
      atOnce = Math.min(Math.max(Math.ceil((limits.bytes - bytes) / weight), READ_AT_ONCE.least), READ_AT_ONCE.most);
    }
    return null;
  };

  for (const [at, need] of asked.needs.entries()) {
    const later = asked.needs.slice(at + 1);
    if (late()) {
      portion.rest = { needs: [need, ...later], after: null };
      return portion;
    }
    if (!filled(moment.kinds, need.kind)) {
      portion.absent.push(need);
      continue;
    }
    if (need.kind === "shiftQuality" && detailsFor) selected ??= detailsFor(portion.rows);
    if (need.keys !== undefined) {
      const keys = [...new Set(need.keys)].sort();
      const looked = starts?.get(need)?.rows ?? await readWbKeys(tx, { ...need, keys }, null, keys.length);
      const seen = new Map(looked.filter((row) => visible(row.audience, viewer)).map((row) => [row.key, row]));
      const cut = await give(need, keys.flatMap((key) => seen.get(key) ?? []));
      const done = cut === null ? keys : keys.filter((key) => cut.stoppedAfter !== null && key <= cut.stoppedAfter);
      if (done.length > 0) portion.sets.push({ ...need, keys: done });
      portion.whole = portion.rows.length;
      if (cut === null) continue;
      portion.rest = { needs: [{ ...need, keys: keys.slice(done.length) }, ...later], after: null };
      return portion;
    }
    let after = at === 0 ? asked.after : null;
    for (;;) {
      const start = after === null ? starts?.get(need) : undefined;
      const looked = start?.rows ?? await readWbKeys(tx, need, after, LOOKED_AT_ONCE);
      const cut = await give(need, looked.filter((row) => visible(row.audience, viewer)));
      if (cut !== null) {
        portion.rest = { needs: [need, ...later], after: cut.stoppedAfter ?? after };
        return portion;
      }
      if (!start?.more && looked.length < LOOKED_AT_ONCE) break;
      after = looked.at(-1)!.key;
    }
    portion.sets.push(need);
    portion.whole = portion.rows.length;
  }
  return portion;
}

export function wbRowsState(moment: WbMoment, reader: WbReader, build: string, now: Date, portion: Pick<Portion, "rows" | "sets" | "absent">): WbRowsState {
  return {
    schema: WB_SCHEMA, build, cut: wbCutOf(reader), epoch: moment.epoch, cursor: moment.cursor, now: now.toISOString(),
    viewer: packViewer(reader.viewer), rights: wbRightsOf(reader.viewer, moment.kinds.keys()),
    rows: portion.rows, sets: portion.sets, absent: portion.absent, health: moment.health,
  };
}

/** What stands in `more`: the parts left, and where the walk began — the stream goes on from there. */
interface More {
  tier?: true;
  pulsePages?: true;
  needs: string[];
  after: string | null;
  epoch: string;
  cursor: WbCursor;
}

export interface WbRowsAsk {
  tier?: "1" | undefined;
  pulseRoster?: "1" | undefined;
  pulseThrough?: number | undefined;
  pulseBuild?: string | undefined;
  held?: string | readonly string[] | undefined;
  need?: string | readonly string[] | undefined;
  more?: string | undefined;
  /** The cursor of a saved copy or of a live tab catching up with a newer work read. */
  since?: string | undefined;
  workOnly?: "1" | undefined;
  epoch?: string | undefined;
  rights?: string | undefined;
}

export function readRowsAnswer(app: Pick<AppContext, "db">, reader: WbReader, ask: WbRowsAsk, build: string, now: Date): Promise<WbRowsAnswer> {
  const { since, epoch, rights } = ask;
  if (since !== undefined) {
    if (reader.only !== null) throw new BadRequestError("What changed since is told of all the rows, not of the ones beside a chat");
    return inViewerSnapshot(app.db, reader, async (tx) => {
      const moment = await readWbMoment(tx);
      const changes = await changesSince(tx, {
        reader, from: { cursor: since, epoch, rights }, workOnly: ask.workOnly === "1",
      }, moment, PORTION.bytes);
      return { ...wbRowsState(moment, reader, build, now, emptyPortion()), more: null, changes };
    });
  }
  const more = ask.more === undefined ? null : moreOf(ask.more);
  const named = needsOf(more?.needs ?? (ask.need === undefined ? [] : [ask.need].flat()));
  if (reader.only === null && ask.tier === undefined && named.length === 0) throw new BadRequestError("Which rows: tier, need or more");
  return inViewerSnapshot(app.db, reader, async (tx) => {
    const moment = await readWbMoment(tx);
    const started = more?.epoch === moment.epoch ? more.cursor : moment.cursor;
    // The word in `more` is the reader's to change: beside a chat it names nothing that was not given there.
    const allowed = reader.only === null ? null : new Set(reader.only.map(wbNeedText));
    const requested = more === null
      ? reader.only ?? [...(ask.tier === undefined ? [] : tierNeeds(reader.viewer, moment.kinds, now, reader.journal)), ...named]
      : named.filter((need) => allowed?.has(wbNeedText(need)) ?? true);
    // A hint can only omit work, never grant it or certify a set. Narrow clients and explicit reads
    // must get their exact questions back. A cursor belongs only to the original first question.
    const tier = reader.only === null && (more ? more.tier === true : ask.tier === "1" && !named.length);
    let warm = false;
    let needs = requested;
    if (tier && ask.held !== undefined) {
      const held = needsOf([ask.held].flat());
      warm = reader.journal === true && more === null && held.some(wbPeriodRead);
      const done = new Set(held.map(wbNeedText));
      const gaps = requested.flatMap((need) => done.has(wbNeedText(need)) ? [] : wbDaysOutside(held, need));
      // Do not grow a continuation beyond what the next request can parse.
      if (gaps.reduce((sum, need) => sum + wbNeedText(need).length, 0) <= WB_NEEDS_TEXT_MAX) needs = gaps;
    }
    const after = needs[0] === requested[0] ? more?.after ?? null : null;
    // A continuation can be edited. Check its current contents too. Never promote the tail of a mixed or tier read.
    const pulsePages = reader.only === null && !tier && ask.tier === undefined && (more === null || more.pulsePages === true)
      && needs.length > 0 && needs.every(wbPulsePageRead);
    const period = reader.only === null && more === null && ask.tier === undefined
      && needs.some(({ kind }) => kind === "sale" || kind === "shiftQuality")
      && needs.every(wbPeriodRead);
    const limits = pulsePages ? PULSE : period ? PERIOD : warm ? WARM_JOURNAL : PORTION;
    // A projection hint changes no keys. Older servers ignore it and supply full rows.
    const roster = reader.only === null && !tier && ask.pulseRoster === "1";
    const pulseThrough = pulsePages && needs.length === 1 && !roster && ask.pulseBuild === build ? ask.pulseThrough : undefined;
    const { rest, readings, ...portion } = await readPortion(tx, reader, moment, { needs, after }, limits, { db: app.db, warm, roster, pulseThrough });
    return {
      ...wbRowsState(moment, reader, build, now, portion),
      ...(readings && { readings }),
      cursor: started,
      ...(started !== moment.cursor && { readAt: moment.cursor }),
      more: rest === null ? null : moreText({ ...(tier && { tier }), ...(pulsePages && { pulsePages }), needs: rest.needs.map(wbNeedText), after: rest.after, epoch: moment.epoch, cursor: started }),
    };
  });
}

function needsOf(texts: readonly string[]): WbNeed[] {
  if (texts.reduce((sum, text) => sum + text.length, 0) > WB_NEEDS_TEXT_MAX) throw new BadRequestError("Too many parts for one request");
  return texts.map((text) => {
    const need = parseWbNeed(text);
    if (need === null) throw new BadRequestError(`Not a part of the rows: ${text.slice(0, 80)}`);
    return need;
  });
}

const moreText = (more: More) => Buffer.from(JSON.stringify(more)).toString("base64url");

function moreOf(text: string): More {
  try {
    const { needs, after, epoch, cursor, pulsePages, tier } = JSON.parse(Buffer.from(text, "base64url").toString("utf8")) as More;
    if (needs.every((need) => typeof need === "string") && (after === null || typeof after === "string") && typeof epoch === "string" && parseWbCursor(cursor) !== null) {
      return { needs, after, epoch, cursor, ...(tier === true && { tier }), ...(pulsePages === true && { pulsePages }) };
    }
  } catch {
    // Said below.
  }
  throw new BadRequestError("Not the rest of an answer");
}
