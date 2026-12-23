import { useLocation, useNavigate } from "react-router";
import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, ChevronRight } from "lucide-react";
import { Button, ErrorState, Skeleton, toast } from "@agency_hub_core/ui";
import { hubErrorStatus } from "@agency_hub_core/ui/hubClient";
import { groupOfAnchor } from "@agency_hub_core/ui/waiting/kinds";
import { WaitingList, waitingSummary, type WaitingContext, type WaitingListProps } from "@agency_hub_core/ui/waiting/WaitingList";
import { waitingQuery } from "@agency_hub_core/ui/place";
import { heldSendsQuery, saleQuestionsQuery } from "@/shared/decisions";
import { kernel } from "@/shared/hub";
import { useLivePollInterval } from "@/shared/live";
import { previewId } from "@/app/edition";
import { mattersListQuery } from "@/shared/myMatters";
import { ScreenHeader } from "@/shared/ScreenHeader";
import { useMe } from "@/shared/useMe";
import { usePageFilter } from "@/shared/usePageFilter";
import { usePages } from "@/shared/usePages";
import { useSearchParam } from "@/shared/useSearchParam";
import { ResolveSendModal } from "../decisions/HeldSends";
import { ChargebackDecisionList } from "./ChargebackDecisionCard";
import { dropMatters } from "./answered";
import { DisputeModal, NobodyModal, OffPlatformModal, UnlinkedModal } from "./Disputes";
import { lineLink, titleLink } from "./links";
import { ClaimAnswer } from "./MyMatters";
import { AskModal, MyOpenQuestions, QuestionModal, useMyOpenQuestions } from "./Questions";
import { useFanNames, type FanRefOnPage, type HeldSend } from "../decisions/data";

/**
 * Workboard's «Ждут вас»: the one list (packages/ui waiting/WaitingList.tsx) over the viewer's matters, with
 * Workboard's windows (a dispute, «мимо площадки», a held send) opened in place by the address. The owner's list here
 * is Workboard's part; everything else waits in Hub's «Ждут вас». The address is `/waiting` (`/decisions` leads
 * here): its anchors open one group alone; `?send=` opens a held send's resolve, as before.
 */

const MINUTE = 60_000;

/**
 * «Решённые» chargebacks, off until opened: the same cards as the pending ones, each with its decision's badge, so a
 * wrong click is changed here (Hub re-decides in place) rather than only by an agent.
 */
function DecidedChargebacks({ page }: { page: string | null }) {
  const [open, setOpen] = useState(false);
  const poll = useLivePollInterval(MINUTE);
  const decided = useQuery({
    queryKey: ["reversal-deductions", "decided"] as const,
    queryFn: ({ signal }) => kernel.reversalDeductionsQueue({ query: { state: "decided" } }, { signal }),
    enabled: open,
    refetchInterval: open ? poll : false,
  });
  const events = (decided.data?.events ?? []).filter((ev) => page === null || ev.pageLabel === page);
  return (
    <section className="cb-decided" aria-label="Решённые чарджбэки">
      <button type="button" className="cb-toggle" aria-expanded={open} onClick={() => setOpen((was) => !was)}>
        {open ? <ChevronDown size={15} aria-hidden /> : <ChevronRight size={15} aria-hidden />}
        Решённые чарджбэки
      </button>
      {open && (decided.isLoading ? (
        <div className="cb-list"><Skeleton width="100%" height={96} radius={8} /></div>
      ) : decided.isError && !decided.data ? (
        <ErrorState onRetry={() => void decided.refetch()} retrying={decided.isFetching} />
      ) : events.length === 0 ? (
        <p className="cb-decided__none">{page === null ? "Решённых чарджбэков нет" : `На ${page} решённых чарджбэков нет`}</p>
      ) : (
        <ChargebackDecisionList events={events} />
      ))}
    </section>
  );
}

export function WaitingScreen() {
  const { isOwner, fullOwner } = useMe();
  const { page, setPage } = usePageFilter();
  const [search, setParam, setParams] = useSearchParam();
  const location = useLocation();
  const navigate = useNavigate();
  const pages = usePages();
  const queryClient = useQueryClient();
  const poll = useLivePollInterval(MINUTE);
  const list = useQuery({ ...mattersListQuery, refetchInterval: poll });
  // «Ждут вас» by its groups, the menu's own read (one answer for the badge and the list): the custom orders, a count
  // without matters, are a line here too.
  const waitingRead = useQuery({ ...waitingQuery(kernel), refetchInterval: poll });
  const matters = list.data?.matters ?? [];
  const has = (kind: string) => matters.some((matter) => matter.kind === kind);
  const attemptId = search.get("send");
  // Вопросы тому, кто решает (products plan §4.6): «Спросить», a question by the address, the asker's open ones.
  const questionParam = Number(search.get("question"));
  const asking = previewId === null && search.get("ask") !== null;
  const myQuestions = useMyOpenQuestions();

  // What a line needs beyond its matter: the question's words, the held send itself, and pending chargeback queue.
  const questions = useQuery({ ...saleQuestionsQuery, enabled: isOwner && has("ledger.sale_question"), refetchInterval: useLivePollInterval(5 * MINUTE) });
  const held = useQuery({ ...heldSendsQuery({ limit: 100, offset: 0 }), enabled: has("send.held") || attemptId !== null, refetchInterval: poll });
  const hasChargebacks = fullOwner && has("chargeback.review");
  const chargebacks = useQuery({
    queryKey: ["reversal-deductions", "pending"] as const,
    queryFn: ({ signal }) => kernel.reversalDeductionsQueue({ query: { state: "pending" } }, { signal }),
    enabled: hasChargebacks,
    refetchInterval: poll,
  });
  const ackChargeback = useMutation({
    mutationFn: (id: number) => kernel.paymentReversalAck({ params: { id } }),
    onSuccess: (_answer, id) => {
      dropMatters(queryClient, ({ kind, evidence }) => kind === "chargeback.review" && evidence.eventId === id);
      void queryClient.invalidateQueries({ queryKey: ["matters"] });
    },
    onError: (error) => {
      const status = hubErrorStatus(error);
      toast.error(status === 409 ? "По этому чарджбэку нужно выбрать «Вычесть» или «На агентство»." : "Не удалось отметить возврат.");
    },
  });
  const fans: FanRefOnPage[] = [
    ...(questions.data?.owner ?? []).flatMap((question) => (question.fanRef === null || question.pageLabel === "" ? [] : [{ pageLabel: question.pageLabel, fanRef: question.fanRef }])),
    ...(held.data?.items ?? []),
  ];
  const fanOf = useFanNames(fans);

  const context: WaitingContext = {
    question: (id) => questions.data?.owner.find((one) => one.id === id),
    held: (id) => held.data?.items.find((one) => one.attemptId === id),
    fanOf,
    openSend: (id) => setParam("send", id),
    open: (param, value) => setParam(param, value),
    link: lineLink,
    answerClaim: (claimId) => <ClaimAnswer claimId={claimId} />,
    titleLink,
    ...(fullOwner ? {
      ackChargeback: (id: number) => (
        <Button size="sm" variant="secondary" disabled={ackChargeback.isPending} onClick={() => ackChargeback.mutate(id)}>
          {ackChargeback.isPending && ackChargeback.variables === id ? "Отмечаем…" : "Проверено"}
        </Button>
      ),
      renderChargebackDecisions: (decisionMatters) => {
        if (chargebacks.isLoading) {
          return (
            <div className="cb-list">
              <Skeleton width="100%" height={96} radius={8} />
            </div>
          );
        }
        const wantedIds = new Set(
          decisionMatters
            .map((m) => (typeof m.evidence.eventId === "number" ? m.evidence.eventId : null))
            .filter((id): id is number => id !== null),
        );
        const visibleEvents = (chargebacks.data?.events ?? []).filter(
          (ev) => (page === null || ev.pageLabel === page) && (wantedIds.size === 0 || wantedIds.has(ev.reversalId)),
        );
        if (visibleEvents.length === 0) return null;
        return <ChargebackDecisionList events={visibleEvents} />;
      },
    } : {}),
  };
  // Package G's windows, by the address (a matter's link lands on its window).
  const disputeParam = Number(search.get("dispute"));
  const claimParam = Number(search.get("claim"));
  const offPlatformParam = Number(search.get("offPlatform"));
  const nobodyParam = search.get("nobody");
  const unlinkedParam = search.get("unlinked") !== null;
  // The open resolve keeps the record it was opened with while Hub answers: a refused write re-reads the held sends,
  // and the send may leave them — the window's words about the refusal stay readable.
  const lastSend = useRef<HeldSend | null>(null);
  const foundSend = attemptId ? held.data?.items.find((one) => one.attemptId === attemptId) : undefined;
  if (foundSend) lastSend.current = foundSend;
  const openSend = foundSend ?? (attemptId && lastSend.current?.attemptId === attemptId ? lastSend.current : undefined);
  const platformOf = (label: string) => pages.data?.find((one) => one.label === label)?.platform;

  const now = list.data ? Date.parse(list.data.serverNow) : Date.now();
  const only = groupOfAnchor(location.hash);
  const listProps: WaitingListProps = {
    matters: list.data?.matters ?? [], kinds: list.data?.kinds ?? [], now, customOrders: waitingRead.data?.customOrders ?? 0,
    page, only, context, ...(isOwner ? { cut: "workboard" as const } : {}),
  };
  const { elsewhere, onlyTitle } = waitingSummary(listProps);

  // A link with an anchor lands at its group once the list has answered.
  const jumped = useRef<string | null>(null);
  useEffect(() => {
    if (list.isLoading || location.hash === "" || jumped.current === location.key) return;
    jumped.current = location.key;
    window.scrollTo({ top: 0 });
  }, [list.isLoading, location.hash, location.key]);

  // Under the title only what changes the list: one group alone, the lines on other pages (the ages say the order). The
  // row stays while the list comes, so the header does not grow under the pointer.
  const meta = list.isLoading ? " " : (
    <>
      {onlyTitle !== null && (
        <>
          Только «{onlyTitle}» ·{" "}
          <button type="button" className="wt-link" onClick={() => navigate({ search: location.search, hash: "" }, { replace: true })}>показать всё</button>
        </>
      )}
      {elsewhere > 0 && (
        <>
          {onlyTitle !== null && " · "}
          <button type="button" className="wt-link" onClick={() => setPage(null)}>
            ещё {elsewhere} на других страницах
          </button>
        </>
      )}
    </>
  );

  return (
    <>
      <ScreenHeader
        title="Ждут вас"
        pageFilter
        // The owner decides, he does not ask: «Спросить» is everyone else's.
        {...(isOwner || previewId !== null ? {} : { actions: <Button size="sm" onClick={() => setParam("ask", "1")}>Спросить</Button> })}
        meta={meta}
        updatedAt={list.dataUpdatedAt}
        stale={list.isRefetchError}
        onRefresh={() => void list.refetch()}
        refreshing={list.isFetching}
      />
      <div className="wb-content wt-content">
        {list.isLoading ? (
          <div className="wt-sheet" aria-busy>
            {[0, 1, 2].map((key) => <div key={key} className="wt-line wt-line--skeleton"><Skeleton width="60%" /><Skeleton width={48} /><span /></div>)}
          </div>
        ) : list.isError && !list.data ? (
          <ErrorState onRetry={() => void list.refetch()} retrying={list.isFetching} />
        ) : (
          <>
            <MyOpenQuestions questions={myQuestions} onOpen={(id) => setParam("question", String(id))} />
            <WaitingList {...listProps} />
            {fullOwner && <DecidedChargebacks page={page} />}
          </>
        )}
      </div>
      {/* A dispute is its decider's: the owner, or the lead of the sale's team (Hub answers anyone else 403). */}
      {(Number.isSafeInteger(disputeParam) && disputeParam > 0 || Number.isSafeInteger(claimParam) && claimParam > 0) && (
        <DisputeModal
          key={`${disputeParam}:${claimParam}`}
          transactionId={disputeParam > 0 ? disputeParam : null}
          claimId={disputeParam > 0 ? null : claimParam}
          onClose={() => setParams({ dispute: null, claim: null })}
        />
      )}
      {isOwner && Number.isSafeInteger(offPlatformParam) && offPlatformParam > 0 && (
        <OffPlatformModal key={offPlatformParam} shiftId={offPlatformParam} onClose={() => setParam("offPlatform", null)} />
      )}
      {isOwner && nobodyParam !== null && nobodyParam !== "" && (
        <NobodyModal key={nobodyParam} week={/^\d{4}-\d{2}-\d{2}$/.test(nobodyParam) ? nobodyParam : undefined} onClose={() => setParam("nobody", null)} />
      )}
      {isOwner && unlinkedParam && <UnlinkedModal onClose={() => setParam("unlinked", null)} />}
      {Number.isSafeInteger(questionParam) && questionParam > 0 && (
        <QuestionModal key={questionParam} id={questionParam} onClose={() => setParam("question", null)} />
      )}
      {asking && <AskModal onClose={() => setParam("ask", null)} />}
      {openSend && held.data && (
        <ResolveSendModal
          key={openSend.attemptId}
          item={openSend}
          serverNow={held.data.serverNow}
          platform={platformOf(openSend.pageLabel)}
          fan={fanOf(openSend)}
          onClose={() => setParam("send", null)}
        />
      )}
    </>
  );
}
