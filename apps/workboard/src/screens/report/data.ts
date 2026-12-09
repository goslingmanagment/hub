import { createContext, useContext } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { KernelClient } from "@kernel/sdk";
import { shiftReportResponseSchema, type ShiftReportConfirmResponse, type ShiftReportLineBody, type ShiftReportOffPlatformBody, type ShiftReportReportSaleBody, type ShiftReportResponse } from "@agency_hub_core/contracts";
import { KernelApiError } from "@agency_hub_core/ui/hubClient";
import type { WriteOrder } from "./saves";

/**
 * The «Отчёт» board's data: one read (`shiftReport`, its `board`), the writes of the board, all on ONE API client the
 * screen is given — Workboard's cookie session in a tab, the extension's port in the frame (transport.ts). After a
 * write the board is Hub's answer (or Hub's board read again): nothing is counted here. Query keys start with "report".
 */

export const BoardKernel = createContext<KernelClient | null>(null);

function useKernel(): KernelClient {
  const kernel = useContext(BoardKernel);
  if (kernel === null) throw new Error("The board has no API client");
  return kernel;
}

export const reportKey = (shiftId: number) => ["report", shiftId] as const;

/**
 * How often the board looks again: the check every second or three, a gone shift's report while the minute pass moves it
 * to the shift it joined, a running shift every minute, and a closed one while a page's collection stands.
 */
function pollOf(report: ShiftReportResponse | undefined): number | false {
  if (report?.gone?.moving === true) return import.meta.env.DEV ? 3_000 : 15_000;
  const board = report?.board;
  if (!board) return false;
  if (board.phase === "checking") return import.meta.env.DEV ? 1_000 : 3_000;
  // Counted by Hub's check while Gengar was silent: his reading comes later.
  if (board.phase === "counted" && board.candidate?.gengar.state === "silent") return import.meta.env.DEV ? 3_000 : 30_000;
  return report.shift.ongoing || (board.collectionStops ?? []).length > 0 ? 60_000 : false;
}

export function useReport(shiftId: number, seed?: ShiftReportResponse) {
  const kernel = useKernel();
  return useQuery({
    queryKey: reportKey(shiftId),
    queryFn: () => kernel.shiftReport({ params: { shiftId } }),
    ...(seed ? { initialData: seed } : {}),
    staleTime: 10_000,
    refetchInterval: (query) => pollOf(query.state.data),
  });
}

/** `/report` and the frame without a shift: the person's own shift that needs them most. */
export function useCurrentReport(enabled: boolean) {
  const kernel = useKernel();
  return useQuery({
    queryKey: ["report", "current"],
    queryFn: () => kernel.shiftReportCurrent(),
    enabled,
    staleTime: 10_000,
  });
}

export function useClaimable(shiftId: number, enabled: boolean) {
  const kernel = useKernel();
  return useQuery({
    queryKey: [...reportKey(shiftId), "claimable"],
    queryFn: () => kernel.shiftReportClaimable({ params: { shiftId } }),
    enabled,
    staleTime: 30_000,
  });
}

/** One write of the board. Its answer, when it is the board, replaces the read; otherwise the board is read again. */
export type Write =
  | { op: "line"; transactionId: number; body: ShiftReportLineBody }
  /** With a model: that model's comment alone (its post's); without — the one comment of every post. */
  | { op: "comment"; comment: string; modelSlug?: string }
  | { op: "ask"; transactionId: number; statement: "mine" | "share"; shareWithUserId: number | null; note: string }
  | { op: "unask"; transactionId: number }
  /** «Сдать смену» with what the bar showed: equal to what Hub hands in, it is the person's signature (no «Подтверждаю» after a clean check). */
  | { op: "submit"; seenTotalMills: number; seenCount: number }
  | { op: "confirm"; candidateId: number; seenTotalMills: number; seenCount: number }
  /** «Вернуть в черновик»: from «Подтвердите» only (a counted report is closed). */
  | { op: "reopen" }
  /**
   * The sale game: a part of one's own share to a colleague (`shares`: the sale's shares as they should be), or «Не моя» /
   * «В общак» on a counted line (`word`); bound to the decision the board showed.
   */
  | { op: "move"; transactionId: number; expectedDecisionId: number | null; shares?: Array<{ userId: number; percent: number }>; word?: "not_mine" | "pot" }
  /** «Отменить» one's own move while the colleague has not got it yet. */
  | { op: "unmove"; transactionId: number; expectedDecisionId: number | null }
  /** «Спор» on a row: the decider's, nothing moves until the decision. */
  | { op: "dispute"; transactionId: number; note: string | null }
  /** «Не согласен: владельцу» on Gengar's decision, bound to the decision the board showed. */
  | { op: "appeal"; transactionId: number; expectedDecisionId: number | null; note: string | null }
  | { op: "proposal"; proposalId: number; answer: "decline" | "restore" | "accept"; note?: string | null }
  | { op: "sighting"; sightingId: number }
  | { op: "claim"; claimId: number; answer: "agree" | "disagree" }
  | { op: "offPlatformAdd"; body: ShiftReportOffPlatformBody }
  | { op: "offPlatformWithdraw"; offPlatformId: number }
  /** «Добавить продажу» (H8): exact match by transactionRef or fan + amount; the line counts like any other. */
  | { op: "reportSale"; body: ShiftReportReportSaleBody }
  /** «Скопировать пост» of one model's post: Hub remembers the copy (a later version that changes its page sums says «Пост изменился»). */
  | { op: "postCopied"; model: string; version: number | null };

function send(kernel: KernelClient, shiftId: number, write: Write): Promise<unknown> {
  const params = { shiftId };
  switch (write.op) {
    case "line": return kernel.shiftReportLineSet({ params: { shiftId, transactionId: write.transactionId }, body: write.body });
    case "comment": return kernel.shiftReportCommentSet({ params, body: write.modelSlug === undefined ? { comment: write.comment } : { comment: write.comment, modelSlug: write.modelSlug } });
    case "ask": return kernel.shiftReportAsk({ params, body: { transactionId: write.transactionId, statement: write.statement, shareWithUserId: write.shareWithUserId, note: write.note } });
    case "unask": return kernel.shiftReportAskWithdraw({ params: { shiftId, transactionId: write.transactionId } });
    case "submit": return kernel.shiftReportSubmit({ params, body: { seenTotalMills: write.seenTotalMills, seenCount: write.seenCount } });
    case "confirm": return kernel.shiftReportConfirm({ params, body: { candidateId: write.candidateId, seenTotalMills: write.seenTotalMills, seenCount: write.seenCount } });
    case "reopen": return kernel.shiftReportReopen({ params });
    case "move": return kernel.shiftReportMove({
      params,
      body: write.shares !== undefined
        ? { transactionId: write.transactionId, expectedDecisionId: write.expectedDecisionId, shares: write.shares }
        : { transactionId: write.transactionId, expectedDecisionId: write.expectedDecisionId, word: write.word ?? "not_mine" },
    });
    case "unmove": return kernel.shiftReportMoveWithdraw({
      params: { shiftId, transactionId: write.transactionId },
      query: write.expectedDecisionId === null ? {} : { expectedDecisionId: write.expectedDecisionId },
    });
    case "dispute": return kernel.shiftReportDispute({ params, body: { transactionId: write.transactionId, note: write.note } });
    case "appeal": return kernel.shiftReportAppeal({
      params,
      body: write.expectedDecisionId === null
        ? { transactionId: write.transactionId, note: write.note }
        : { transactionId: write.transactionId, expectedDecisionId: write.expectedDecisionId, note: write.note },
    });
    case "proposal": return kernel.shiftReportProposalAnswer({ params: { shiftId, proposalId: write.proposalId }, body: { answer: write.answer, note: write.note ?? null } });
    case "sighting": return kernel.shiftReportSightingAdd({ params: { shiftId, sightingId: write.sightingId } });
    case "claim": return kernel.saleClaimAnswer({ params: { claimId: write.claimId }, body: { answer: write.answer, note: null } });
    case "offPlatformAdd": return kernel.shiftReportOffPlatformAdd({ params, body: write.body });
    case "offPlatformWithdraw": return kernel.shiftReportOffPlatformWithdraw({ params: { shiftId, offPlatformId: write.offPlatformId } });
    case "reportSale": return kernel.shiftReportReportSale({ params, body: write.body });
    case "postCopied": return kernel.shiftReportPostCopied({ params, query: { model: write.model, ...(write.version === null ? {} : { version: write.version }) } });
  }
}

const isReport = (value: unknown): value is ShiftReportResponse =>
  typeof value === "object" && value !== null && "shift" in value && "board" in value;

/**
 * One kind of the board's writes. Every write of the board shares its `order` (saves.ts): the read of the board on its
 * way when a write starts or answers is dropped (it would land after the answer, with the board before it), an answer
 * older than the board shown never replaces it, and crossed writes read the board again once the last one has ended.
 */
export function useBoardWrite(shiftId: number, order: WriteOrder) {
  const kernel = useKernel();
  const queryClient = useQueryClient();
  const board = { queryKey: reportKey(shiftId), exact: true } as const;
  /** A write ended with this board (null — none came): shown if it is the newest, else the board is read again. */
  const settle = (fresh: ShiftReportResponse | null, serial: number | undefined) => {
    const { show, reread } = serial === undefined ? { show: false, reread: true } : order.end(serial);
    if (fresh !== null && show) {
      void queryClient.cancelQueries(board);
      queryClient.setQueryData(reportKey(shiftId), fresh);
    }
    if (fresh === null || !show || reread) void queryClient.invalidateQueries(board);
  };
  return useMutation({
    // The board says a failure itself, in its own toast.
    meta: { suppressGlobalError: true },
    onMutate: async () => {
      const serial = order.start();
      await queryClient.cancelQueries(board);
      return { serial };
    },
    mutationFn: (write: Write) => send(kernel, shiftId, write),
    onSuccess: (answer, _write, started) => {
      const fresh = isReport(answer) ? answer : isReport((answer as ShiftReportConfirmResponse | null)?.report) ? (answer as ShiftReportConfirmResponse).report : null;
      settle(fresh, started.serial);
      void queryClient.invalidateQueries({ queryKey: ["my-shifts"] });
      // «Найти продажу» lists the sales that are in no report: a sale just added or given away is read again there.
      void queryClient.invalidateQueries({ queryKey: [...reportKey(shiftId), "claimable"] });
    },
    onError: (error, _write, started) => {
      // A change the phase does not take now (409) comes with the fresh board: it replaces the read, no second request.
      settle(phaseConflictReport(error), started?.serial);
    },
  });
}

/** The fresh board a 409 «not in this phase» carries (`shiftReportPhaseConflictSchema`), checked against the contract; null — none. */
export function phaseConflictReport(error: unknown): ShiftReportResponse | null {
  if (!(error instanceof KernelApiError) || error.status !== 409) return null;
  const report = (error.body as { report?: unknown } | null)?.report;
  if (report === undefined) return null;
  const parsed = shiftReportResponseSchema.safeParse(report);
  return parsed.success ? parsed.data : null;
}
