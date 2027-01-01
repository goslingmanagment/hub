import { WB_KIND_LANES, type WbKindName } from "./types.ts";
import type { WbNeed } from "./rows.ts";

/**
 * A part of the rows as an address names it: `sale;days=2026-10-01..2026-10-31;pages=3,7`, `report;keys=812`. The tab
 * asks for the parts its builders miss (`WbBuilt.needs`), a repeated `need` for each.
 * `roster` affects the fields this reader needs. The address and coverage of the rows stay the same.
 */
export function wbNeedText({ kind, keys, pages, users, days }: WbNeed): string {
  return [
    kind,
    ...(keys === undefined ? [] : [`keys=${keys.map(keyText).join(",")}`]),
    ...(pages === undefined ? [] : [`pages=${pages.join(",")}`]),
    // Another word for a sale: a Hub that knows no holders must refuse the question, not answer that there are no sales.
    ...(users === undefined ? [] : [`${kind === "sale" ? "holders" : "users"}=${users.join(",")}`]),
    ...(days === undefined ? [] : [`days=${days.from}..${days.to}`]),
  ].join(";");
}

/** Only a full page of the fan list gets its own lane and list watermark. */
export function wbPulsePageRead({ kind, pages, keys, users, days }: WbNeed): boolean {
  return kind === "pulse" && pages?.length === 1 && !keys && !users && !days;
}

/** Null — not a part of anything. */
export function parseWbNeed(text: string): WbNeed | null {
  const [kind = "", ...conditions] = text.split(";");
  if (!Object.hasOwn(WB_KIND_LANES, kind)) return null;
  const need: WbNeed = { kind: kind as WbKindName };
  for (const condition of conditions) {
    const at = condition.indexOf("=");
    const field = condition.slice(0, at);
    // Older tabs can echo users in a continuation. Treat both spellings as one field, including duplicate checks.
    const name = kind === "sale" && field === "holders" ? "users" : field;
    const value = condition.slice(at + 1);
    if (at < 0 || Object.hasOwn(need, name)) return null;
    if (name === "keys") {
      const keys = value === "" ? [] : value.split(",").map(keyOf);
      if (keys.includes(null)) return null;
      need.keys = keys as string[];
    } else if (name === "pages" || name === "users") {
      const ids = value === "" ? [] : value.split(",");
      if (!ids.every((id) => /^\d{1,15}$/.test(id))) return null;
      need[name] = ids.map(Number);
    } else if (name === "days") {
      const [, from, to] = /^(\d{4}-\d{2}-\d{2})\.\.(\d{4}-\d{2}-\d{2})$/.exec(value) ?? [];
      if (from === undefined || to === undefined || !isDay(from) || !isDay(to) || from > to) return null;
      need.days = { from, to };
    } else {
      return null;
    }
  }
  return need;
}

/** An address is a few thousand letters at most on every hop to Hub. */
export const WB_NEEDS_TEXT_MAX = 5_000;
const NEEDS_MAX = 30;

/** The parts as `need` of as few requests as their addresses hold: a long list of keys is asked for in pieces. */
export function wbNeedQueries(needs: readonly WbNeed[]): string[][] {
  const queries: string[][] = [];
  let size = Infinity;
  for (const text of needs.flatMap(piecesOf)) {
    const length = encodeURIComponent(text).length + "need=&".length;
    if (size + length > WB_NEEDS_TEXT_MAX || queries[queries.length - 1]!.length >= NEEDS_MAX) {
      queries.push([]);
      size = 0;
    }
    queries[queries.length - 1]!.push(text);
    size += length;
  }
  return queries;
}

/** Keys of one text: even the longest of them, a person and a moment, leave room in the address for more. */
export const WB_NEED_KEYS_MAX = 60;

function piecesOf(need: WbNeed): string[] {
  const { keys } = need;
  if (keys === undefined || keys.length <= WB_NEED_KEYS_MAX) return [wbNeedText(need)];
  return Array.from({ length: Math.ceil(keys.length / WB_NEED_KEYS_MAX) }, (_, piece) =>
    wbNeedText({ ...need, keys: keys.slice(piece * WB_NEED_KEYS_MAX, (piece + 1) * WB_NEED_KEYS_MAX) }));
}

/** `:` stands in most keys and needs no hiding; what separates the parts of the text does. */
const keyText = (key: string) => encodeURIComponent(key).replaceAll("%3A", ":");

function keyOf(text: string): string | null {
  try {
    return text === "" ? null : decodeURIComponent(text);
  } catch {
    return null;
  }
}

const isDay = (day: string) => {
  const at = Date.parse(`${day}T00:00:00Z`);
  return !Number.isNaN(at) && new Date(at).toISOString().slice(0, 10) === day;
};
