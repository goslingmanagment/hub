import { useLocation, useNavigate } from "react-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, ChevronRight } from "lucide-react";
import { Button, ErrorState, Skeleton, toast } from "@agency_hub_core/ui";
import { hubErrorStatus } from "@agency_hub_core/ui/hubClient";
import { groupOfAnchor } from "@agency_hub_core/ui/waiting/kinds";
import { WaitingList, heldAttemptOf, waitingSummary, type WaitingContext, type WaitingListProps } from "@agency_hub_core/ui/waiting/WaitingList";
import { waitingQuery } from "@agency_hub_core/ui/place";
import { saleQuestionsQuery } from "@/shared/decisions";
import { kernel } from "@/shared/hub";
import { Keep } from "@/shared/Keep";
import { useLivePollInterval } from "@/shared/live";
import { previewId } from "@/app/document";
import { mattersListQuery } from "@/shared/myMatters";
import { ScreenHeader } from "@/shared/ScreenHeader";
import { useMe } from "@/shared/useMe";
import { usePageFilter } from "@/shared/usePageFilter";
import type { HubPage } from "@/shared/usePages";
import { useSearchParam } from "@/shared/useSearchParam";
import { ResolveSendModal } from "../decisions/HeldSends";
import { pendingChargebacksQuery, readsHeldSends, waitingSendsQuery } from "./ahead";
import { dropMatters } from "./answered";
import { ChargebackDecisionList } from "./ChargebackDecisionCard";
import { DisputeModal, NobodyModal, OffPlatformModal, UnlinkedModal } from "./Disputes";
import { lineLink, titleLink } from "./links";
import { LoadingLines } from "./LoadingLines";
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

export function WaitingScreen({ pages }: { pages: readonly HubPage[] | undefined }) {
  const viewer = useMe();
  const { isOwner, fullOwner } = viewer;
  const { page, setPage } = usePageFilter();
  const [search, setParam, setParams] = useSearchParam();
  const location = useLocation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const poll = useLivePollInterval(MINUTE);
  const list = useQuery({ ...mattersListQuery, refetchInterval: poll });
  // «Ждут вас» by its groups, the menu's own read (one answer for the badge and the list): the custom orders, a count
  // without matters, are a line here too.
  const waitingRead = useQuery({ ...waitingQuery(kernel), refetchInterval: poll });
  const listed = list.data?.matters;
  const matters = listed ?? [];
  const has = (kind: string) => matters.some((matter) => matter.kind === kind);
  const attemptId = search.get("send");
  // Вопросы тому, кто решает (products plan §4.6): «Спросить», a question by the address, the asker's open ones.
  const questionParam = Number(search.get("question"));
  const asking = previewId === null && search.get("ask") !== null;
  const asked = useMyOpenQuestions();

  // What a line needs beyond its matter: the question's words, the held send itself, and pending chargeback queue. Read
  // together with the list (ahead.ts), not after it; the list then says which of them go on.
  const questions = useQuery({ ...saleQuestionsQuery, enabled: isOwner && (list.isPending || has("ledger.sale_question")), refetchInterval: useLivePollInterval(5 * MINUTE) });
  const held = useQuery({ ...waitingSendsQuery, enabled: (list.isPending && readsHeldSends(viewer)) || has("send.held") || attemptId !== null, refetchInterval: poll });
  const chargebacks = useQuery({ ...pendingChargebacksQuery, enabled: fullOwner && (list.isPending || has("chargeback.review")), refetchInterval: poll });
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
  // The names of the fans on the screen alone: a question that came with its fan's name says it itself, and the sends that
  // wait for others stay folded until «Ждут других» is opened.
  const [othersOpen, setOthersOpen] = useState(false);
  const shownSends = new Set(matters.filter((matter) => matter.kind === "send.held" && (matter.mine || othersOpen)).map(heldAttemptOf));
  const fans: FanRefOnPage[] = [
    ...(questions.data?.owner ?? []).flatMap((question) => (question.fanRef === null || question.fanName !== null || question.pageLabel === "" ? [] : [{ pageLabel: question.pageLabel, fanRef: question.fanRef }])),
    ...(held.data?.items ?? []).filter((send) => shownSends.has(send.attemptId) || send.attemptId === attemptId),
  ];
  const fanOf = useFanNames(fans);

  // The cards of the pending chargebacks the list has a matter of: the same cards until one of them changes.
  const pendingEvents = chargebacks.data?.events;
  const decisionCards = useMemo(() => {
    const wanted = new Set((listed ?? []).filter((matter) => matter.mine && matter.kind === "chargeback.review" && matter.evidence.needsDecision === true).map((matter) => matter.evidence.eventId));
    const events = (pendingEvents ?? []).filter((event) => (page === null || event.pageLabel === page) && wanted.has(event.reversalId));
    return events.length === 0 ? null : <ChargebackDecisionList events={events} />;
  }, [listed, pendingEvents, page]);

  const context: WaitingContext = {
    question: (id) => questions.data?.owner.find((one) => one.id === id),
    questionsPending: questions.isLoading,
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
        if (!chargebacks.isLoading && decisionCards === null) return null;
        // By their count: so many cards took so much place last time. Never a `key`: a card keeps what is typed in it.
        return (
          <Keep name={`waiting:chargebacks:${decisionMatters.length}`}>
            {chargebacks.isLoading ? (
              <div className="cb-list">
                {decisionMatters.map((matter) => <Skeleton key={matter.id} width="100%" height={150} radius={8} />)}
              </div>
            ) : decisionCards}
          </Keep>
        );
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
  const platformOf = (label: string) => pages?.find((one) => one.label === label)?.platform;

  const now = list.data ? Date.parse(list.data.serverNow) : Date.now();
  const only = groupOfAnchor(location.hash);
  const listProps: WaitingListProps = {
    matters: list.data?.matters ?? [], kinds: list.data?.kinds ?? [], now, customOrders: waitingRead.data?.customOrders ?? 0,
    page, only, context, onOthersOpen: setOthersOpen, ...(isOwner ? { cut: "workboard" as const } : {}),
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
          <LoadingLines />
        ) : list.isError && !list.data ? (
          <ErrorState onRetry={() => void list.refetch()} retrying={list.isFetching} />
        ) : (
          <>
            <MyOpenQuestions asked={asked} onOpen={(id) => setParam("question", String(id))} />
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
