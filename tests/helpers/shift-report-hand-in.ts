import { shiftReportConfirmResponseSchema, shiftReportResponseSchema, type ShiftReportResponse } from "@agency_hub_core/contracts";
import { findPersonRowByCode, insertAgentKey, insertPersonAgentKey, insertPersonRow, listPersonRightRows, replacePersonRights, type Database } from "@agency_hub_core/db";
import { sha256Hex } from "@agency_hub_core/shared";
import { expect } from "vitest";

import { AGENT_KEY_TOKEN_PREFIX } from "../../apps/runtime/src/services/auth.ts";
import { currentTestPool } from "./db.ts";
import { readShiftReport, type HandinPersonActor } from "../../apps/runtime/src/services/shift-handins.ts";
import { confirmShiftReport, reopenShiftReport, submitShiftReport } from "../../apps/runtime/src/services/shift-report-board.ts";

/**
 * Inserts a live `review:shift_reports` agent key linked to an active agent person in the people registry (creating the
 * agent person if needed). Used by tests that exercise reviewer checks after 0440.
 */
export async function insertReviewerAgentKey(
  db: Database,
  input: {
    name: string;
    token: string;
    pageIds: number[];
    createdBy: number | null;
    agentCode?: string;
    capabilities?: string[];
    expiresAt?: Date;
    isTest?: boolean;
    /** Grants `reviews_shift_reports` right (default true). Pass false to test capability-only unassigned agents. */
    assignedReviewer?: boolean;
  },
): Promise<{ agentKeyId: number; personId: number }> {
  const code = input.agentCode ?? "reviewer-agent";
  const existing = await findPersonRowByCode(db, code);
  const person = existing ?? await insertPersonRow(db, {
    code, displayName: code, kind: "agent", role: "agent", state: "working", leftOn: null, telegramUserId: null,
    telegramHandle: null, reportTag: null, onboarding: [], note: null, importNotes: [], origin: "owner",
    createdByUserId: input.createdBy, ...(input.isTest === true ? { isTest: true } : {}),
  });
  if (input.assignedReviewer !== false) {
    const existingRights = (await listPersonRightRows(db, [person.id])).map((r) => r.right);
    if (!existingRights.includes("reviews_shift_reports")) {
      await replacePersonRights(db, person.id, [...existingRights, "reviews_shift_reports"], input.createdBy);
    }
  }
  const key = await insertAgentKey(db, {
    name: input.name,
    keyPrefix: input.token.slice(0, AGENT_KEY_TOKEN_PREFIX.length + 6),
    keyDigest: sha256Hex(input.token),
    capabilities: input.capabilities ?? ["review:shift_reports"],
    pageIds: input.pageIds,
    expiresAt: input.expiresAt ?? new Date(Date.now() + 30 * 86_400_000),
    createdBy: input.createdBy,
  });
  await insertPersonAgentKey(db, { personId: person.id, agentKeyId: key.id, linkedByUserId: input.createdBy });
  return { agentKeyId: key.id, personId: person.id };
}

/**
 * Test scaffolding only (the sale game, PR-H2): a counted report is closed in the product — no «Исправить», no second
 * hand-in. A test that builds a report counting a set of sales hands it in again: its report is put straight into a
 * «Правка» as one left from before the sale game (the only such row the server still takes words and a hand-in on,
 * until its pass closes it), in the test database, never by any route.
 */
export async function draftAgainForTest(shiftId: number): Promise<void> {
  const pool = currentTestPool();
  if (pool === null) throw new Error("No test database started in this file");
  // A report never counted that waits for «Подтверждаю»: back to its draft, its candidate void (what «Вернуть в черновик» does).
  await pool.query(`update shift_handin_candidates set superseded_at = now()
    where handin_id = (select id from shift_handins where shift_id = $1 and state = 'open') and superseded_at is null and confirmed_at is null`, [shiftId]);
  await pool.query(`update shift_handins set phase = case when state = 'submitted' then 'fixing' else 'draft' end,
    fixing_from = case when state = 'submitted' then 'counted' else null end where shift_id = $1`, [shiftId]);
}

/**
 * The «Отчёт» board (package R): «Сдать смену» records a candidate, «Подтверждаю» makes the version. What the tests of
 * the reports and the claims did with one «Сдать смену» is these two presses (and, first, «Вернуть в черновик» when the
 * report waits for its confirmation, or the scaffolding's way back to a draft when it is counted), through the routes or
 * the service.
 */

type Inject = (who: string, method: "GET" | "POST" | "PUT", url: string, payload?: Record<string, unknown>) =>
  Promise<{ statusCode: number; body: string; json(): unknown }>;

export async function handInAndConfirm(asSession: Inject, who: string, shiftId: number): Promise<ShiftReportResponse> {
  const before = shiftReportResponseSchema.parse((await asSession(who, "GET", `/api/v1/shift-reports/${shiftId}`)).json());
  if (before.board?.phase === "confirm") {
    const reopened = await asSession(who, "POST", `/api/v1/shift-reports/${shiftId}/reopen`);
    expect(reopened.statusCode, reopened.body).toBe(200);
  }
  if (before.board?.phase === "counted") await draftAgainForTest(shiftId);
  const handed = await asSession(who, "POST", `/api/v1/shift-reports/${shiftId}/submit`);
  expect(handed.statusCode, handed.body).toBe(200);
  const candidateId = shiftReportResponseSchema.parse(handed.json()).board?.candidate?.id;
  expect(candidateId).toBeDefined();
  const confirmed = await asSession(who, "POST", `/api/v1/shift-reports/${shiftId}/confirm`, { candidateId: candidateId! });
  expect(confirmed.statusCode, confirmed.body).toBe(200);
  const answer = shiftReportConfirmResponseSchema.parse(confirmed.json());
  expect(answer.confirmed, JSON.stringify(answer.refused)).toBe(true);
  return answer.report;
}

type BoardApp = Parameters<typeof submitShiftReport>[0];

export async function handInAndConfirmDirect(
  app: BoardApp,
  actor: HandinPersonActor,
  input: { shiftId: number },
  options: Parameters<typeof confirmShiftReport>[3] = {},
): Promise<ShiftReportResponse> {
  const before = await readShiftReport(app, actor, input.shiftId);
  if (before.board?.phase === "confirm") await reopenShiftReport(app, actor, input);
  if (before.board?.phase === "counted") await draftAgainForTest(input.shiftId);
  const handed = await submitShiftReport(app, actor, input);
  const candidateId = handed.board?.candidate?.id;
  expect(candidateId).toBeDefined();
  const answer = await confirmShiftReport(app, actor, { shiftId: input.shiftId, candidateId: candidateId! }, options);
  expect(answer.confirmed, JSON.stringify(answer.refused)).toBe(true);
  return answer.report;
}

/**
 * On the board ticks and «чья» change only while the report is a draft: one that waits for its confirmation goes back
 * with «Вернуть в черновик», as the person does; a counted one by the scaffolding's way back (`draftAgainForTest`).
 * Wraps a test's session caller.
 */
export function editingSession<T extends Inject>(asSession: T): T {
  return (async (who: string, method: "GET" | "POST" | "PUT", url: string, payload?: Record<string, unknown>) => {
    const line = /^\/api\/v1\/shift-reports\/(\d+)\/lines\//.exec(url);
    if (method === "PUT" && line !== null) {
      const report = shiftReportResponseSchema.safeParse((await asSession(who, "GET", `/api/v1/shift-reports/${line[1]}`)).json());
      const phase = report.success ? report.data.board?.phase : undefined;
      if (phase === "confirm") await asSession(who, "POST", `/api/v1/shift-reports/${line[1]}/reopen`);
      if (phase === "counted") await draftAgainForTest(Number(line[1]));
    }
    return asSession(who, method, url, payload);
  }) as T;
}

