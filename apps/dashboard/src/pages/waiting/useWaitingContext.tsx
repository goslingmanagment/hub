import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUpRight } from "lucide-react";
import type { ReactNode } from "react";
import { Link } from "react-router";
import { toast } from "sonner";
import type { Matter } from "@agency_hub_core/contracts";
import { Button } from "@agency_hub_core/ui";
import type { WaitingContext } from "@agency_hub_core/ui/waiting/WaitingList";
import { kernel, KernelApiError } from "@/api/sdk";

const MINUTE = 60_000;

/** Workboard's list, where its windows open (a dispute, «мимо площадки», a held send): one step, signed in. */
const WORKBOARD_WAITING = "/workboard/waiting";

/**
 * A matter's link from Hub: Hub's own paths open here; a Workboard address is a page load on Hub's name, which Hub's
 * server hands to the team's name signed in (signin-handoff.ts); another site opens in its own tab.
 */
function hubLink(link: string, children: ReactNode): ReactNode {
  if (import.meta.env.MODE === "demo" && (link.startsWith("/api/") || !link.startsWith("/") || link.startsWith("//"))) {
    return <span className="wt-quiet">Вне демо</span>;
  }
  if (/^\/(?:workboard|contentops|api)\//.test(link)) {
    return <a href={link} className="wt-go">{children}<ArrowUpRight size={14} aria-hidden /></a>;
  }
  if (/^https?:\/\//.test(link)) {
    return <a href={link} target="_blank" rel="noreferrer" className="wt-go">{children}<ArrowUpRight size={14} aria-hidden /></a>;
  }
  return <Link to={link} className="wt-go">{children}</Link>;
}

/** Why «Проверено» did not go through, in the console's words. */
function ackRefusal(error: unknown): string {
  const status = error instanceof KernelApiError ? error.status : null;
  if (status === 404) return "Такого возврата нет: обновите страницу";
  if (status === null || status >= 500) return "Hub не ответил: неизвестно, сохранилось ли.";
  return "Не получилось. Hub вернул ошибку.";
}

/** Keep resolution in the product that owns it. */
export function useWaitingContext(matters: readonly Matter[]): WaitingContext {
  const has = (kind: string) => matters.some((matter) => matter.kind === kind);
  // The question's words and the held send's parts make the line say what it is about.
  const questions = useQuery({ queryKey: ["decisions", "sale-questions"], queryFn: () => kernel.teamLedgerQuestions(), enabled: has("ledger.sale_question"), refetchInterval: 5 * MINUTE });
  const held = useQuery({
    queryKey: ["decisions", "held", { limit: 100, offset: 0 }],
    queryFn: () => kernel.clientSendCustodyList({ query: { state: "held", limit: 100, offset: 0 } }),
    enabled: has("send.held"),
    refetchInterval: MINUTE,
  });
  const queryClient = useQueryClient();
  // «Проверено» on a chargeback to review: the event's own step, its matter resolved by the server in the same write.
  const ack = useMutation({
    mutationFn: (id: number) => kernel.paymentReversalAck({ params: { id } }),
    onSuccess: () => {
      if (import.meta.env.MODE === "demo") toast.success("Это демо. Отметка не сохраняется.");
      void queryClient.invalidateQueries({ queryKey: ["matters"] });
    },
    onError: (error) => toast.error(ackRefusal(error)),
  });
  const toWorkboard = (param: string, value: string, group: string) => {
    window.location.assign(`${WORKBOARD_WAITING}?${new URLSearchParams({ [param]: value }).toString()}#${group}`);
  };
  return {
    question: (id) => questions.data?.owner.find((one) => one.id === id),
    held: (id) => held.data?.items.find((one) => one.attemptId === id),
    fanOf: () => undefined,
    openSend: (id) => toWorkboard("send", id, "held"),
    open: (param, value) => toWorkboard(param, value, param === "offPlatform" ? "reports" : "questions"),
    link: hubLink,
    questionsPending: questions.isLoading,
    ...(import.meta.env.MODE === "demo" ? {
      externalLink: (product: "Telegram" | "ContentOps") => <span className="wt-quiet">{product} · вне демо</span>,
    } : {}),
    ackChargeback: (id) => (
      <Button size="sm" variant="secondary" disabled={ack.isPending} onClick={() => ack.mutate(id)}>
        {ack.isPending && ack.variables === id ? "Отмечаем…" : "Проверено"}
      </Button>
    ),
  };
}
