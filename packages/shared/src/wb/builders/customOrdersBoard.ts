import { customOrderCode, customsReaderStale, customUndoOf, leadsSteps, moscowDay, stepsFor, type CustomUndo } from "../../custom-order-rules.ts";
import type { WbBuilder } from "../builder.ts";
import {
  customBoardOf, customBoardOrderOf, customRightsOf, customRowsSeen, customTeamLeadsOf, customViewerOfRows, type WbCustomBoardOrder,
} from "../customs.ts";
import { WB_CUSTOM_LIVE_DAY } from "../kinds/custom.ts";
import { customFindingsShown } from "./customFindingsList.ts";

const DAY_MS = 86_400_000;
/** What a list of the board holds at most. */
export const CUSTOM_BOARD_LIMIT = 500;
/** «Закрыто за месяц». */
export const CUSTOM_CLOSED_DAYS = 30;
/** «За сутки изменилось само». */
export const CUSTOM_CHANGES_HOURS = 24;

export interface WbCustomSelfChange {
  id: number;
  at: string;
  code: string;
  fan: string | null;
  event: string;
  door: string;
  actor: string | null;
  changes: Record<string, unknown>;
  undo: CustomUndo | null;
}

export interface WbCustomOrdersBoard {
  viewer: { lead: boolean; owner: boolean; name: string | null; userId: number };
  leads: { model: string; check: string | null; shoot: string | null }[];
  factsOn: boolean;
  orders: WbCustomBoardOrder[];
  capped: boolean;
  lookalikes: never[];
  verified: { readerAt: string | null; nightlyAt: string | null; readerStale: boolean };
  findings: { open: number; amountMills: number; fans: string[]; agentDismissed: number };
  changes: { count: number; newest: WbCustomSelfChange | null };
  done: { given: number; closed: number };
  serverNow: string;
}

/** The board «Кастомы»: the live orders and the counts at its top. Null — the page asked for is not one the reader sees. */
export const customOrdersBoardBuilder: WbBuilder<{ pageLabel?: string | undefined }, WbCustomOrdersBoard | null> = {
  operation: "customOrdersBoard",
  build(rows, query, viewer, now) {
    // A named page can be refused from the header alone. Only an unfiltered board always needs the lists.
    const header = query.pageLabel === undefined ? null : customBoardOf(rows);
    const page = header === null ? null : header.pages.find((one) => one.active && one.label === query.pageLabel);
    if (page === undefined) return null;
    const closedSince = now.getTime() - CUSTOM_CLOSED_DAYS * DAY_MS;
    const listed = rows.of("custom", { days: { from: moscowDay(new Date(closedSince)), to: WB_CUSTOM_LIVE_DAY } });
    const found = rows.of("finding");
    const board = header ?? customBoardOf(rows);
    const me = customViewerOfRows(viewer, board);
    const seen = customRowsSeen(listed, me);
    // An order of no known page shows on every page.
    const orders = seen.filter((row) => page === null || row.p === undefined || row.p === page.id).map((row) => customBoardOrderOf(row, me, now));
    // A given order that burns (its payment taken back) stays among the live ones.
    const live = orders.filter((order) => (order.state === "given" ? order.burning : order.state !== "closed" && order.state !== "cancelled"))
      .sort((left, right) => Date.parse(left.stateAt) - Date.parse(right.stateAt) || left.id - right.id);

    const changedSince = now.getTime() - CUSTOM_CHANGES_HOURS * 3_600_000;
    const changes = seen.flatMap((row) => row.x.changes.filter((change) => Date.parse(change.at) >= changedSince).map((change) => ({ id: change.id, change, row })))
      .sort((left, right) => right.id - left.id).slice(0, CUSTOM_BOARD_LIMIT);
    const findings = customFindingsShown(found, me, board, now);
    const fans = new Set(findings.open.flatMap((finding) => finding.fan?.displayName ?? finding.fan?.username ?? []));
    return {
      viewer: { lead: leadsSteps(me), owner: me.role === "owner", name: board.name, userId: viewer.userId },
      leads: customTeamLeadsOf(board.pages, page === null ? null : new Set([page.id])),
      factsOn: true,
      orders: live.slice(0, CUSTOM_BOARD_LIMIT),
      capped: live.length > CUSTOM_BOARD_LIMIT,
      lookalikes: [],
      verified: { readerAt: board.readerAt, nightlyAt: board.nightlyAt, readerStale: customsReaderStale(board.readerAt, now) },
      findings: {
        open: findings.open.length,
        amountMills: findings.open.reduce((sum, finding) => sum + (finding.amountMills ?? 0), 0),
        fans: [...fans].slice(0, 3),
        agentDismissed: findings.dismissed.length,
      },
      changes: { count: changes.length, newest: changes[0] === undefined ? null : selfChangeOf(changes[0]) },
      done: {
        given: orders.filter((order) => order.state === "given" && !order.burning).length,
        closed: orders.filter((order) => order.state === "closed" && Date.parse(order.stateAt) >= closedSince).length,
      },
      serverNow: now.toISOString(),
    };

    function selfChangeOf({ change, row }: (typeof changes)[number]): WbCustomSelfChange {
      const may = stepsFor(me, customRightsOf(row));
      return {
        id: change.id, at: change.at, code: customOrderCode(Number(row.i)), fan: row.x.fanName, event: change.event, door: change.door,
        actor: change.agentKeyId === null ? null : board.agents[change.agentKeyId] ?? null, changes: change.changes,
        undo: customUndoOf(change, row.x, change.applied, (step) => may.includes(step)),
      };
    }
  },
};
