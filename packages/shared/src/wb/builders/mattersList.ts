import { CUSTOM_FINDING_KIND, isMatterInfoKind, waitingProductOf, waitingSinceOf } from "../../waiting-groups.ts";
import type { WbBuilder } from "../builder.ts";
import type { WbMatterDoc } from "../kinds/matter.ts";
import type { WbRowSource } from "../rows.ts";
import { matterWaitsFor } from "../rules/waiting.ts";
import type { WbViewer, WireRow } from "../types.ts";

export interface WaitingQuery {
  /** Workboard's own list: the possible customs nobody confirmed stay on the customs board. */
  view?: "inbox" | undefined;
}

/** A matter as Workboard's screens show it: what the console alone reads of one (its key, its writer, when it was last confirmed) is not here. */
export interface WbMatterLine {
  id: number;
  kind: string;
  title: string;
  object: { type: string; id: string } | null;
  pageLabels: string[];
  owner: WbMatterDoc["owner"];
  /** It waits for the reader themself; otherwise they read it as oversight. */
  mine: boolean;
  money: boolean;
  evidence: Record<string, unknown>;
  link: string | null;
  openedAt: string;
}

export interface WbMattersList {
  matters: WbMatterLine[];
  /** Every kind the reader has open matters of, and every kind whose source is asked for them. */
  kinds: { kind: string; open: number; checked: "yes" | "no" | "not_mirrored" }[];
  serverNow: string;
}

const isMine = ({ x }: WireRow<"matter">, viewer: WbViewer) =>
  matterWaitsFor({ owner: x.owner, pageIds: x.pages.map((page) => page.id), unled: x.unled }, viewer);

/** The open matters the reader reads, the longest waiting first: the owner every one, anyone else what waits for them. */
export function mattersRead(rows: readonly WireRow<"matter">[], viewer: WbViewer): { row: WireRow<"matter">; mine: boolean }[] {
  return rows.map((row) => ({ row, mine: isMine(row, viewer) }))
    .filter(({ mine }) => viewer.owner || mine)
    .sort(({ row: a }, { row: b }) => (a.x.openedAt < b.x.openedAt ? -1 : a.x.openedAt > b.x.openedAt ? 1 : Number(a.i) - Number(b.i)));
}

/** The kinds whose sources are asked for this reader: the owner's every one, a lead's their role's. */
export const matterChecksOf = (rows: WbRowSource, viewer: WbViewer) =>
  rows.of("matterCheck").filter(({ x }) => (viewer.owner ? x.role !== null : viewer.ledPages.size > 0 && x.role === "team_lead"));

export const inWaitingView = (query: WaitingQuery) => (one: { row: WireRow<"matter"> }) => query.view !== "inbox" || one.row.x.kind !== CUSTOM_FINDING_KIND;

export function matterLines(seen: ReturnType<typeof mattersRead>, query: WaitingQuery & { limit: number }): WbMatterLine[] {
  return seen.filter(inWaitingView(query)).slice(0, query.limit).map(({ row: { i, x }, mine }) => ({
    id: Number(i), kind: x.kind, title: x.title, object: x.object, pageLabels: x.pages.map((page) => page.label), owner: x.owner,
    mine, money: x.money, evidence: x.evidence, link: x.link, openedAt: x.openedAt,
  }));
}

export const WB_MATTERS_LIMIT = 500;
export const WB_CLAIM_KIND = "sale.claim";

/** «Сегодня»: a colleague's take first, then the longest waiting. The owner leaves the Hub's matters there. */
export function todayMatters(lines: readonly WbMatterLine[], workboardOnly: boolean, now: number) {
  return lines
    .filter((matter) => matter.mine && !isMatterInfoKind(matter.kind) && (!workboardOnly || waitingProductOf(matter.kind) === "workboard"))
    .map((matter) => ({ matter, since: waitingSinceOf(matter, now) }))
    .sort((left, right) => Number(right.matter.kind === WB_CLAIM_KIND) - Number(left.matter.kind === WB_CLAIM_KIND)
      || left.since.localeCompare(right.since) || left.matter.id - right.matter.id);
}

/** The open list as Workboard asks for it; the console's own list (closed ones, one kind, one page) is read of the tables (services/matters.ts). */
export const mattersListBuilder: WbBuilder<WaitingQuery & { limit: number }, WbMattersList> = {
  operation: "mattersList",
  build(rows, query, viewer, now) {
    const seen = mattersRead(rows.of("matter"), viewer);
    const open = new Map<string, number>();
    for (const { row } of seen) open.set(row.x.kind, (open.get(row.x.kind) ?? 0) + 1);
    const checked = new Map(matterChecksOf(rows, viewer).map((row) => [row.i, row.x.checked]));
    return {
      matters: matterLines(seen, query),
      kinds: [...new Set([...checked.keys(), ...open.keys()])].sort().map((kind) => {
        const answered = checked.get(kind);
        return { kind, open: open.get(kind) ?? 0, checked: answered === undefined ? "not_mirrored" : answered ? "yes" : "no" };
      }),
      serverNow: now.toISOString(),
    };
  },
};
