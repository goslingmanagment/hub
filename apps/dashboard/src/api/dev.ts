import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { kernel } from "./sdk.js";

export function useAdminLogs(params: { severity?: string; limit?: number } = {}) {
  return useQuery({
    queryKey: ["admin", "logs", params],
    queryFn: () => kernel.adminLogs({
      query: params as Parameters<typeof kernel.adminLogs>[0]["query"],
    }),
    refetchInterval: 10_000,
  });
}

export function useAdminSyncRunDetail(runId: number) {
  return useQuery({
    queryKey: ["admin", "syncRunDetail", runId],
    queryFn: () => kernel.adminSyncRunDetail({ params: { runId } }),
    enabled: runId > 0,
  });
}

export function useAdminQueueJobs(params: { state?: string; limit?: number } = {}) {
  return useQuery({
    queryKey: ["admin", "queue", "jobs", params],
    queryFn: () => kernel.adminQueueJobs({
      query: params as Parameters<typeof kernel.adminQueueJobs>[0]["query"],
    }),
    refetchInterval: 10_000,
  });
}

export function useAdminDbStats() {
  return useQuery({
    queryKey: ["admin", "db", "stats"],
    queryFn: () => kernel.adminDbStats(),
  });
}

export function useAdminIncidents(params: { severity?: string; code?: string; limit?: number } = {}) {
  return useQuery({
    queryKey: ["admin", "incidents", params],
    queryFn: () => kernel.adminIncidents({
      query: params as Parameters<typeof kernel.adminIncidents>[0]["query"],
    }),
    refetchInterval: 30_000,
  });
}

/** The owner's view of the chat extension's health reports for a range of days (chat-extension H-11c). */
export function useAdminClientHealth(params: { from: string; to: string; clientName?: string }) {
  return useQuery({
    queryKey: ["admin", "client-health", params],
    queryFn: () => kernel.adminClientHealth({ query: params }),
    // The extension reports every 15 minutes; a minute is as fresh as the page gets.
    refetchInterval: 60_000,
    meta: { suppressGlobalError: true },
  });
}

// ── «Связь и обрывы»: connection reports and ChatGoose Doctor's tickets ──

type ConnectivityQuery = NonNullable<NonNullable<Parameters<typeof kernel.adminConnectivityReports>[0]>["query"]>;
type IssueTicketBody = Parameters<typeof kernel.adminDiagTicketIssue>[0]["body"];
const TICKETS_KEY = ["admin", "diag-tickets"] as const;

export function useConnectivityReports(params: ConnectivityQuery) {
  return useQuery({
    queryKey: ["admin", "connectivity-reports", params],
    queryFn: () => kernel.adminConnectivityReports({ query: params }),
    refetchInterval: 60_000,
    placeholderData: keepPreviousData,
    meta: { suppressGlobalError: true },
  });
}

/** One report whole. It never changes once kept. */
export function useConnectivityReport(receiptId: string) {
  return useQuery({
    queryKey: ["admin", "connectivity-report", receiptId],
    queryFn: () => kernel.adminConnectivityReport({ params: { receiptId } }),
    staleTime: Number.POSITIVE_INFINITY,
    meta: { suppressGlobalError: true },
  });
}

export function useDiagTickets(all: boolean) {
  return useQuery({
    queryKey: [...TICKETS_KEY, { all }],
    queryFn: () => kernel.adminDiagTickets({ query: all ? { all: true } : {} }),
    refetchInterval: 60_000,
    placeholderData: keepPreviousData,
    meta: { suppressGlobalError: true },
  });
}

/** The answer holds the ticket itself, this once: it stays in the mutation's result (`reset()` drops it), no cache has it. */
export function useIssueDiagTicket() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: IssueTicketBody) => kernel.adminDiagTicketIssue({ body }),
    gcTime: 0,
    onSuccess: () => client.invalidateQueries({ queryKey: TICKETS_KEY }),
    meta: { suppressGlobalError: true },
  });
}

export function useRevokeDiagTicket() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => kernel.adminDiagTicketRevoke({ params: { id } }),
    onSuccess: () => client.invalidateQueries({ queryKey: TICKETS_KEY }),
    meta: { suppressGlobalError: true },
  });
}
