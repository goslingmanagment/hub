import {
  accountChatterStatsQuerySchema,
  chatterStatsSchema,
  teamChatterStatsQuerySchema,
  teamChatterStatsResponseSchema,
  teamPeopleSummaryQuerySchema,
  teamPeopleSummaryResponseSchema,
  teamPersonShiftsQuerySchema,
  teamPersonShiftsResponseSchema,
  teamShiftSalesQuerySchema,
  teamShiftSalesResponseSchema,
} from "./chatter-stats.ts";
import { errorResponseSchema } from "./primitives.ts";

// A chatter's statistics (chatter-stats.ts): their own in the cabinet, and a
// chatter's for the owner and team leads. Read-only and database only.

const errors = { 400: errorResponseSchema, 401: errorResponseSchema, 403: errorResponseSchema } as const;

export const chatterStatsRouteSchemas = {
  accountChatterStats: {
    auth: { kind: "any-session" },
    tags: ["client"],
    summary: "The caller's own statistics: the money of their shifts, how they write and sell, their records",
    description: "Workboard's «Мои смены»; read-only, database only, the session's user only. Shifts are the caller's "
      + "actual shifts (by the chat extension) of the `days` Moscow days up to `until` (default today), on the pages "
      + "they work now; a shift's money is the net of the sales on a page they had open during it. A guide, not a "
      + "basis for pay.",
    querystring: accountChatterStatsQuerySchema,
    response: { 200: chatterStatsSchema, ...errors },
  },
  teamChatterStats: {
    auth: { kind: "any-session" },
    tags: ["client"],
    summary: "A chatter's statistics, as their cabinet shows them, for the owner and team leads",
    description: "Read-only, database only. `people` — the chatters active on the viewer's pages lately; `stats` — the "
      + "chosen one's (`userId`, else the first) on their pages the viewer reaches. A guide, not a basis for pay.",
    querystring: teamChatterStatsQuerySchema,
    response: { 200: teamChatterStatsResponseSchema, ...errors },
  },
  teamShiftSales: {
    auth: { kind: "any-session" },
    tags: ["client"],
    summary: "The team's shifts of the window with their money: by day, by chatter, against the window before",
    description: "Read-only, database only; the owner and team leads, on the pages the viewer reaches (`pageLabel` "
      + "narrows to one: 404 for a page that does not exist, 403 for one the viewer does not reach). Shifts and their "
      + "sales are the chatter statistics' (`teamChatterStats`), for every chatter at once. A guide, not a basis for pay.",
    querystring: teamShiftSalesQuerySchema,
    response: { 200: teamShiftSalesResponseSchema, ...errors, 404: errorResponseSchema },
  },
  teamPersonShifts: {
    auth: { kind: "any-session" },
    tags: ["client"],
    summary: "One login's shifts of a period with their money, sales and numbers, and who of its person is on shift now",
    description: "Workboard «Команда» → a card's «Работа», in one read. Read-only, database only; the owner and team "
      + "leads, on the pages the viewer reaches (`pageLabel` narrows the money to one page). The money is the login's "
      + "row of `teamShiftSales` to the mill; the numbers are the review's, from the stored table (a few counted now, "
      + "the rest `pending`). A login the viewer does not see, of another realm or unknown, is 404. A guide, not a basis "
      + "for pay.",
    querystring: teamPersonShiftsQuerySchema,
    response: { 200: teamPersonShiftsResponseSchema, ...errors, 404: errorResponseSchema },
  },
  teamPeopleSummary: {
    auth: { kind: "any-session" },
    tags: ["client"],
    summary: "The team's people of a period: each person's money over every login of theirs, numbers, who is on shift",
    description: "Workboard «Команда», in one read. Read-only, database only; the owner and team leads, on the pages the "
      + "viewer reaches (`pageLabel` narrows the money to one page). The numbers come from the stored table only; the "
      + "AI spend is the owner's alone. A guide, not a basis for pay.",
    querystring: teamPeopleSummaryQuerySchema,
    response: { 200: teamPeopleSummaryResponseSchema, ...errors, 404: errorResponseSchema },
  },
} as const;
