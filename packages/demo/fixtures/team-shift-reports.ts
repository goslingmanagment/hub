import type { ChatterSaleKind, KernelOperationResponse } from "@agency_hub_core/contracts";
import { millsRoundedTo, millsToNumber, ownShiftsWindow, teamReportsOf, teamShiftReportsBuilder, type WbReportCard } from "@agency_hub_core/shared";
import { shiftReportDay } from "@agency_hub_core/look/moscow";

import { demoError, queryNumber, queryString, type DemoHandlers, type DemoReply, type DemoRequest } from "../core.ts";
import { demoPage, demoUserByRole } from "../world.ts";
import { demoShiftId } from "./sale-claims.ts";
import { DEMO_OLD_WAY_USER, SWITCH_DAYS, demoHubReportOf } from "./shift-reports.ts";
import { DAY, MIN, creditedOf, isoAt, mskDay, mskMidnight, pick, rng, teamViewerPages, teamWorld, workedPages, type DemoShift } from "./team-world.ts";
import { builtOf } from "./workboard-rows.ts";

/**
 * «Смены → Отчёты» in the demo: every shift of the team's journal (team-world.ts, the very shifts `teamShiftSales` lists)
 * with its report, a card each — of the rows (rows-team.ts), and `teamShiftReports` is made of them. The demo chatter's
 * are the rows «Мои» and the board read (shift-reports.ts `demoHubReportOf`): the same phase, version and post. Everyone
 * else walks the board's every state over their shifts since the switch, newest first — on the check, waiting for
 * «Подтверждаю», reopened, not handed in, counted; Иван reports the old way (a post in «Отчётность»). A report holds the
 * shift's sales as the person marked them (their shares), the card's «по правилу» is the journal's own number. Cut to the
 * viewer's pages as Hub cuts it.
 *
 * Invented data only.
 */

type Stage = "draft" | "checking" | "confirm" | "fixing" | "counted";

/** Each person's shifts since the switch, newest first: where their reports stand (beyond the list — counted). */
const STAGES: Readonly<Record<string, readonly Stage[]>> = {
  "kate.v": ["checking", "fixing", "counted"],
  "den.s": ["draft", "confirm", "counted", "counted", "draft"],
  "olya.m": ["confirm", "counted", "draft"],
};

/** What the next shift is told, now and then (a fan of the shift's sales named). */
const COMMENTS: ReadonlyArray<(fan: string) => string> = [
  (fan) => `${fan} ждёт кастом к пятнице, предоплату взяла.`,
  (fan) => `${fan} просил не писать до вечера, у него смена.`,
  (fan) => `Обещала ${fan} голосовое после 20:00, не забудьте.`,
  (fan) => `${fan} торгуется по PPV за $35: держу цену, не скидывайте.`,
];

const BUSINESS_DATE = /^\d{4}-\d{2}-\d{2}$/;
type CardParts = Pick<WbReportCard, "board" | "phase" | "handed" | "counted" | "check" | "comments" | "draftTotalMills" | "postCopied">;

const toCent = (mills: number) => millsToNumber(millsRoundedTo(mills, "cent"));

function kindOf(kind: string): ChatterSaleKind {
  if (kind === "message_purchase" || kind === "ppv") return "ppv";
  if (kind === "post_purchase" || kind === "post") return "post";
  if (kind === "subscription") return "subscription";
  return "tip";
}

/** What a report holds (a body of shift-reports.ts, or a simulated shift's). */
interface BodyLike {
  lines: ReadonlyArray<{ pageLabel: string; kind: string; occurredAt: string; amountMills: number; fan: { name: string | null } }>;
  pages: ReadonlyArray<{ pageLabel: string; amountMills: number }>;
  totalMills: number;
}

/** A report as a reader sees it: the lines and pages of their pages, the sums of exactly those (Hub's `reportSeenBy`). */
function seenOf(body: BodyLike, cut: ReadonlySet<string> | null) {
  const lines = body.lines.filter((line) => cut === null || cut.has(line.pageLabel));
  const pages = cut === null ? body.pages.map((page) => ({ pageLabel: page.pageLabel, amountMills: page.amountMills }))
    : body.pages.filter((page) => cut.has(page.pageLabel)).map((page) => ({ pageLabel: page.pageLabel, amountMills: toCent(lines.filter((line) => line.pageLabel === page.pageLabel).reduce((sum, line) => sum + line.amountMills, 0)) }));
  return {
    totalMills: cut === null ? body.totalMills : pages.reduce((sum, page) => sum + page.amountMills, 0),
    pages,
    cut: cut !== null && pages.length < body.pages.length,
    sales: lines.map((line) => ({ at: line.occurredAt, netMills: line.amountMills, kind: kindOf(line.kind), pageLabel: line.pageLabel, fanName: line.fan.name })),
  };
}

/** A simulated shift's report body: its sales as the person marked them, a page each, rounded to the cent as Hub does. */
function bodyOf(shift: DemoShift): BodyLike {
  const worked = workedPages(shift);
  const sales = shift.sales.filter((sale) => worked.includes(sale.pageLabel));
  const lines = sales.map((sale) => ({
    pageLabel: sale.pageLabel, kind: sale.kind, occurredAt: isoAt(sale.at), amountMills: creditedOf(sale), fan: { name: sale.fan.displayName },
  }));
  const pages = worked.map((pageLabel) => ({ pageLabel, amountMills: toCent(lines.filter((line) => line.pageLabel === pageLabel).reduce((sum, line) => sum + line.amountMills, 0)) }));
  return { lines, pages, totalMills: pages.reduce((sum, page) => sum + page.amountMills, 0) };
}

/** What the next shift is told of each model: one text for all of them. */
const commentsOf = (pages: readonly string[], comment: string): WbReportCard["comments"] =>
  (comment === "" ? [] : pages.map((pageLabel) => ({ pageLabel, modelSlug: demoPage(pageLabel)!.modelSlug, modelName: demoPage(pageLabel)!.modelName, comment })));

function commentOf(shift: DemoShift, handed: boolean): string {
  const random = rng(`report-comment:${shift.user.id}:${shift.startedAt}`);
  if (random() > (handed ? 0.45 : 0.2)) return "";
  const fan = shift.sales.find((sale) => sale.fan.displayName)?.fan.displayName ?? "Фан";
  return pick(random, COMMENTS)(fan);
}

const NOTHING: Omit<CardParts, "board" | "phase"> = { handed: null, counted: null, check: null, comments: [], postCopied: null, draftTotalMills: null };

/** The hand-in's check, of every page in it. */
const checkOf = (pages: readonly { pageLabel: string }[], hub: "running" | "matched", gengar: "reading" | "found" | "clean", proposals = 0): WbReportCard["check"] =>
  ({ hub: pages.map(({ pageLabel }) => ({ pageLabel, state: hub, foundCount: 0, foundMills: 0 })), gengar, silentAt: null, proposals });

/** The demo chatter's, of the rows «Мои» and the board read; undefined — not theirs. */
function hubPartsOf(now: Date, shift: DemoShift, own: boolean, cut: ReadonlySet<string> | null, pages: readonly string[]): CardParts | undefined {
  const hub = shift.user.id === demoUserByRole("chatter").id ? demoHubReportOf(now, shift.user, shift.startedAt) : null;
  if (hub === null) return undefined;
  const said = hub.latest ?? (hub.candidate === null ? null : { version: 1, submittedAt: hub.candidate.at, door: "workboard" as const, body: hub.candidate.body });
  const seen = said === null ? null : seenOf(said.body, cut);
  return {
    board: hub.board,
    phase: hub.phase,
    handed: said === null || seen === null ? null : { source: hub.latest !== null ? "version" : "candidate", number: said.version, at: said.submittedAt, door: said.door, ...seen },
    counted: hub.latest === null ? null : { version: hub.latest.version, at: hub.latest.submittedAt },
    check: seen === null ? null : checkOf(seen.pages, "matched", "clean"),
    comments: commentsOf(seen?.pages.map((page) => page.pageLabel) ?? pages, hub.comment.trim()),
    postCopied: own ? hub.postCopied : null,
    // One's own draft, as «Мои» shows it.
    draftTotalMills: own && said === null ? hub.draftTotalMills : null,
  };
}

function partsOf(now: Date, shift: DemoShift, cut: ReadonlySet<string> | null, pages: readonly string[]): CardParts {
  const { user } = shift;
  const since = mskMidnight(mskDay(now.getTime() - SWITCH_DAYS * DAY));
  const board = user.username !== DEMO_OLD_WAY_USER && shift.startedAt >= since;
  if (!board) return { ...NOTHING, board, phase: null };
  if (shift.ongoing) return { ...NOTHING, board, phase: "draft" };
  const ended = teamWorld(now).shifts.filter((one) => one.user.id === user.id && !one.ongoing && one.startedAt >= since);
  const place = ended.findIndex((one) => one.startedAt === shift.startedAt);
  const stage: Stage = STAGES[user.username]?.[place] ?? "counted";
  if (stage === "draft") return { ...NOTHING, board, phase: "draft", comments: commentsOf(pages, commentOf(shift, false)) };

  const random = rng(`report-time:${user.id}:${shift.startedAt}`);
  const seen = seenOf(bodyOf(shift), cut);
  const countedAt = shift.endedAt + Math.round(8 + random() * 30) * MIN;
  // A report on the check was handed in a few minutes ago (late, the next morning); one to confirm, soon after the end.
  const handedAt = stage === "checking" ? Math.max(shift.endedAt + 4 * MIN, now.getTime() - 3 * MIN) : shift.endedAt + 6 * MIN;
  const onCheck = stage === "checking" || stage === "confirm";
  const door = random() < 0.2 ? "telegram" as const : "workboard" as const;
  return {
    ...NOTHING,
    board,
    phase: stage,
    handed: { source: onCheck ? "candidate" : "version", number: 1, at: isoAt(onCheck ? handedAt : countedAt), door, ...seen },
    counted: onCheck ? null : { version: 1, at: isoAt(countedAt) },
    check: stage === "checking" ? checkOf(seen.pages, "running", "reading") : stage === "confirm" ? checkOf(seen.pages, "matched", "found", 1) : checkOf(seen.pages, "matched", "clean"),
    comments: commentsOf(seen.pages.map((page) => page.pageLabel), commentOf(shift, true)),
  };
}

/** The cards of the team's shifts on this reader's pages. */
export function teamReportCards(request: DemoRequest): WbReportCard[] {
  const { now } = request;
  const scope = new Set(teamViewerPages(request)!);
  const viewer = demoUserByRole(request.role);
  return teamWorld(now).shifts.filter((shift) => shift.pages.some((page) => page.messages > 0 && scope.has(page.pageLabel))).map((shift) => {
    const { user } = shift;
    const own = user.id === viewer.id;
    // The owner reads a report whole, and so does its person; anyone else cut to their pages.
    const cut = own || request.role === "owner" ? null : scope;
    const pages = shift.pages.filter((page) => page.messages > 0 && (cut === null || cut.has(page.pageLabel))).map((page) => page.pageLabel);
    return {
      shiftId: demoShiftId({ start: shift.startedAt }, user), userId: user.id, userIds: [user.id], personName: user.name,
      startedAt: isoAt(shift.startedAt), endedAt: isoAt(shift.endedAt), ongoing: shift.ongoing, workedMinutes: shift.workedMinutes,
      pauses: shift.pauses.map((pause) => ({ from: isoAt(pause.from), to: isoAt(pause.to) })), pages,
      reportDate: shiftReportDay(shift.startedAt, shift.endedAt), own,
      ...(hubPartsOf(now, shift, own, cut, pages) ?? partsOf(now, shift, cut, pages)),
    };
  });
}

export const teamShiftReportHandlers: DemoHandlers = {
  teamShiftReports: (request): KernelOperationResponse<"teamShiftReports"> | DemoReply => {
    const scope = teamViewerPages(request);
    if (!scope) return demoError(403, "Forbidden", "Этот раздел — для владельца и тимлидов.");
    const pageLabel = queryString(request, "pageLabel");
    if (pageLabel !== undefined) {
      if (!demoPage(pageLabel)) return demoError(404, "Not Found", `Страницы «${pageLabel}» нет.`);
      if (!scope.includes(pageLabel)) return demoError(403, "Forbidden", `Страница «${pageLabel}» вам не назначена.`);
    }
    const days = queryNumber(request, "days", 7);
    if (!Number.isInteger(days) || days < 1 || days > 31) return demoError(400, "Bad Request", "days — целое число от 1 до 31.");
    const until = queryString(request, "until");
    if (until !== undefined && !BUSINESS_DATE.test(until)) return demoError(400, "Bad Request", "until — день в формате YYYY-MM-DD.");
    const person = queryNumber(request, "userId", Number.NaN);
    const userId = Number.isNaN(person) ? undefined : person;
    const only = queryString(request, "only") === "totals" ? "totals" as const : undefined;
    return builtOf(teamShiftReportsBuilder, request, { days, until, pageLabel, userId, only })
      // Days before the rows of the reports: the demo has none.
      ?? teamReportsOf([], { window: ownShiftsWindow({ days, until, now: request.now.getTime() }), page: null, userId, money: [], now: request.now });
  },
};
