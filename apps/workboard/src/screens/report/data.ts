import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { KernelClient } from "@kernel/sdk";
import type {
  ShiftReportConfirmResponse, ShiftReportCurrentResponse, ShiftReportLineBody, ShiftReportOffPlatformBody, ShiftReportReportSaleBody, ShiftReportResponse,
} from "@agency_hub_core/contracts";
import { shiftReportBuilder, shiftReportCurrentBuilder, type WbBuilder } from "@agency_hub_core/shared";
import { useLivePollInterval } from "@/shared/live";
import { builtNow, useAnswer, useBuilt } from "@/shared/rows/useBuilt";
import { asksPaidDay, besideReportBuilder, boardWith } from "./beside";
import { CURRENT_KEY, phaseConflictReport, reportKey } from "./reread";
import type { WriteOrder } from "./saves";

/**
 * The «Отчёт» board's data: one read (`shiftReport`, its `board`), the writes of the board, all on ONE API client the
 * screen is given — Workboard's cookie session in a tab, the extension's port in the frame (transport.ts). Nothing is
 * counted here: the board is the row of the report where this tab has rows, and a write's answer comes once they have it;
 * else it is Hub's answer to the write (or Hub's board read again). Query keys start with "report".
 */

export const BoardKernel = createContext<KernelClient | null>(null);

function useKernel(): KernelClient {
  const kernel = useContext(BoardKernel);
  if (kernel === null) throw new Error("The board has no API client");
  return kernel;
}

/**
 * How often the board looks again: the check every second or three, a gone shift's report while the minute pass moves it
 * to the shift it joined, a running shift every minute, and a closed one while a page's collection stands (`minute`:
 * five of them while the live channel says what changed, frameLive.ts and tabLive.ts).
 */
function pollOf(report: ShiftReportResponse | undefined, minute: number): number | false {
  if (report?.gone?.moving === true) return import.meta.env.DEV ? 3_000 : 15_000;
  const board = report?.board;
  if (!board) return false;
  if (board.phase === "checking") return import.meta.env.DEV ? 1_000 : 3_000;
  // Counted by Hub's check while Gengar was silent: his reading comes later.
  if (board.phase === "counted" && board.candidate?.gengar.state === "silent") return import.meta.env.DEV ? 3_000 : 30_000;
  return report.shift.ongoing || (board.collectionStops ?? []).length > 0 ? minute : false;
}

const REPORT: WbBuilder<{ shiftId: number }, ShiftReportResponse | null> = shiftReportBuilder;
const CURRENT: WbBuilder<Record<never, never>, ShiftReportCurrentResponse> = shiftReportCurrentBuilder;
const THEIRS = {};
/** Hub's answer beside the rows: only what they do not say is taken of it (beside.ts). */
const liveKey = (shiftId: number) => [...reportKey(shiftId), "live"] as const;

/** Of rows: such an answer is right to the moment and has no «read at» (`useAnswer`). */
const ofRows = (read: { data: unknown; dataUpdatedAt: number; isPlaceholderData: boolean }) =>
  read.data !== undefined && read.dataUpdatedAt === 0 && !read.isPlaceholderData;

export function useReport(shiftId: number, seed?: ShiftReportResponse) {
  const kernel = useKernel();
  const minute = useLivePollInterval(60_000);
  const queryFn = () => kernel.shiftReport({ params: { shiftId } });
  const last = useRef<ShiftReportResponse>(undefined);
  const read = useAnswer(REPORT, { shiftId }, {
    queryKey: reportKey(shiftId),
    queryFn,
    ...(seed ? { initialData: seed } : {}),
    // This tab has no rows any more (a new build): the board stays, with what is typed on it, until Hub answers.
    placeholderData: () => last.current,
    staleTime: 10_000,
    refetchInterval: (query) => pollOf(query.state.data, minute),
  });

  const { data } = read;
  const rows = ofRows(read);
  const built = useBuilt(besideReportBuilder, rows ? { shiftId } : null);
  const beside = built.state === "here" ? built.value : null;
  // What no row says is Hub's to say: its whole answer is asked for, and nothing else of it is taken.
  const asks = rows && (beside === null ? built.state !== "waiting" : beside.asks);
  const live = useQuery({ queryKey: liveKey(shiftId), queryFn, enabled: asks, staleTime: 10_000, refetchInterval: minute });
  const hub = asks ? live.data : undefined;
  const stops = hub?.board?.collectionStops;
  const seen = beside?.seen ?? hub?.board?.post?.seen ?? null;
  const dayPaid = hub?.gone?.dayPaid ?? null;
  // The board is another object only when it says another thing: a minute passed is not one.
  const still = data?.board ?? null;
  const board = useMemo(() => (rows ? boardWith(still, stops, seen) : still), [rows, still, stops, seen]);
  const whole = useMemo(() => {
    if (!rows || data === undefined) return data;
    return { ...data, board, gone: data.gone == null ? data.gone : { ...data.gone, dayPaid: data.gone.dayPaid ?? dayPaid } };
  }, [rows, data, board, dayPaid]);
  useEffect(() => { last.current = whole; }, [whole]);
  if (!rows || whole === undefined) return read;
  // «Отменить отчёт» is not offered before it is known whether the day is paid.
  return asksPaidDay(whole) && live.isPending ? { ...read, data: undefined, isPending: true as const } : { ...read, data: whole };
}

/**
 * `/report` and the frame without a shift: the person's own shift that needs them most. In the rows that is another one with
 * every report confirmed and every shift begun; the board on the screen stays until the screen is opened again (`opened`).
 */
export function useCurrentReport(opened: number) {
  const kernel = useKernel();
  const last = useRef<ShiftReportCurrentResponse>(undefined);
  const read = useAnswer(CURRENT, THEIRS, {
    queryKey: CURRENT_KEY,
    queryFn: () => kernel.shiftReportCurrent(),
    // As in `useReport`.
    placeholderData: () => last.current,
    staleTime: 10_000,
  });
  const { data } = read;
  useEffect(() => { last.current = data; }, [data]);
  const report = data?.report ?? null;
  const current = report?.shift.id ?? null;
  const [held, setHeld] = useState({ opened, shiftId: current });
  if (held.opened !== opened || (held.shiftId === null && current !== null)) setHeld({ opened, shiftId: current });
  if (ofRows(read) || read.isPlaceholderData) return { read, shiftId: held.shiftId };
  return report === null ? { read, shiftId: null } : { read, shiftId: current, seed: report };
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
  | { op: "submit"; seenTotalMills: number; seenCount: number; expectedContentHash: string | undefined }
  | { op: "confirm"; candidateId: number; seenTotalMills: number; seenCount: number; expectedContentHash: string | undefined }
  /** «Вернуть в черновик»: from «Подтвердите» only (a counted report is closed). */
  | { op: "reopen" }
  /**
   * The sale game: a part of one's own share to a colleague (`shares`: the sale's shares as they should be), or «Не моя» /
   * «В общак» on a counted line (`word`); bound to the decision the board showed and to the line (`lineHashes`).
   */
  | { op: "move"; transactionId: number; expectedDecisionId: number | null; expectedLineHash: string | undefined; shares?: Array<{ userId: number; percent: number }>; word?: "not_mine" | "pot" }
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
    case "submit": return kernel.shiftReportSubmit({ params, body: { seenTotalMills: write.seenTotalMills, seenCount: write.seenCount, expectedContentHash: write.expectedContentHash } });
    case "confirm": return kernel.shiftReportConfirm({ params, body: {
      candidateId: write.candidateId, seenTotalMills: write.seenTotalMills, seenCount: write.seenCount, expectedContentHash: write.expectedContentHash,
    } });
    case "reopen": return kernel.shiftReportReopen({ params });
    case "move": return kernel.shiftReportMove({
      params,
      body: {
        transactionId: write.transactionId, expectedDecisionId: write.expectedDecisionId, expectedLineHash: write.expectedLineHash,
        ...(write.shares !== undefined ? { shares: write.shares } : { word: write.word ?? "not_mine" }),
      },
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
 * On rows the board is not Hub's to answer: all this is about what stands beside it.
 */
export function useBoardWrite(shiftId: number, order: WriteOrder) {
  const kernel = useKernel();
  const queryClient = useQueryClient();
  const keyNow = () => (builtNow(REPORT, { shiftId }).state === "absent" ? reportKey(shiftId) : liveKey(shiftId));
  /** A write ended with this board (null — none came): shown if it is the newest, else the board is read again. */
  const settle = (fresh: ShiftReportResponse | null, serial: number | undefined) => {
    const { show, reread } = serial === undefined ? { show: false, reread: true } : order.end(serial);
    const board = { queryKey: keyNow(), exact: true };
    if (fresh !== null && show) {
      void queryClient.cancelQueries(board);
      queryClient.setQueryData(board.queryKey, fresh);
    }
    if (fresh === null || !show || reread) void queryClient.invalidateQueries(board);
  };
  return useMutation({
    // The board says a failure itself, in its own toast.
    meta: { suppressGlobalError: true },
    onMutate: async () => {
      const serial = order.start();
      await queryClient.cancelQueries({ queryKey: keyNow(), exact: true });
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
