import { useMemo } from "react";
import { Link, useLocation } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { CUSTOM_FINDING_KIND } from "@agency_hub_core/contracts";
import { Button, ErrorState } from "@agency_hub_core/ui";
import { groupOfAnchor } from "@agency_hub_core/ui/waiting/kinds";
import { WaitingList, type WaitingContext } from "@agency_hub_core/ui/waiting/WaitingList";
import { studio, previewId } from "@/app/edition";
import { useLivePollInterval } from "@/shared/live";
import { personalMattersQuery } from "@/shared/myMatters";
import { PartPlace } from "@/shared/part";
import { ScreenHeader } from "@/shared/ScreenHeader";
import { useMe, type Viewer } from "@/shared/useMe";
import { usePages } from "@/shared/usePages";
import { useSearchParam } from "@/shared/useSearchParam";
import { TeamWaiting } from "./team";
import { lineLink, titleLink } from "./links";
import { LoadingLines } from "./LoadingLines";
import { ClaimAnswer } from "./MyMatters";
import { AskModal, MyOpenQuestions, QuestionModal, useMyOpenQuestions } from "./Questions";

/**
 * «Ждут вас» (products plan §2.3, §4.4): one menu item for every role. Whoever leads a team (the owner, a team lead, a
 * chatter who leads by the records) gets the team's list with its windows (disputes, held sends); anyone else, a
 * chatter and every narrow session from the extension, their own list: a colleague's question on their sale answered in
 * the line, a report to confirm, a post to fix, customs to give. The same list component and the same groups. Both ask
 * whoever decides the same way (products plan §4.6): «Спросить», the asker's open questions above the list, a question
 * opened by its matters' link (`?question=`) — the same windows (Questions.tsx).
 */
export const waitingParts = ({ leadsTeam }: Viewer) => (leadsTeam ? [TeamWaiting] : []);

const MINUTE = 60_000;

const NOTHING_TO_OPEN = () => undefined;

function OwnWaiting() {
  const location = useLocation();
  const [search, setParam] = useSearchParam();
  const questionParam = Number(search.get("question"));
  const asked = useMyOpenQuestions();
  const list = useQuery({ ...personalMattersQuery, refetchInterval: useLivePollInterval(MINUTE) });
  const mine = list.data?.matters.filter((matter) => matter.mine) ?? [];
  const only = groupOfAnchor(location.hash);
  const findings = studio && (only === null || only === "customs")
    && list.data?.kinds.some(({ kind, open }) => kind === CUSTOM_FINDING_KIND && open > 0);
  const context: WaitingContext = useMemo(() => ({
    question: NOTHING_TO_OPEN,
    held: NOTHING_TO_OPEN,
    fanOf: NOTHING_TO_OPEN,
    openSend: () => undefined,
    open: () => undefined,
    link: lineLink,
    answerClaim: (claimId) => <ClaimAnswer claimId={claimId} />,
    titleLink,
  }), []);
  const now = list.data ? Date.parse(list.data.serverNow) : Date.now();
  return (
    <>
      <ScreenHeader
        title="Ждут вас"
        actions={previewId === null && <Button size="sm" onClick={() => setParam("ask", "1")}>Спросить</Button>}
        meta={studio && only ? <Link className="wt-link" to="/waiting">Все дела</Link> : null}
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
            {(!studio || !only || only === "asks") && <MyOpenQuestions asked={asked} onOpen={(id) => setParam("question", String(id))} />}
            <WaitingList
              matters={mine}
              kinds={list.data?.kinds ?? []}
              now={now}
              customOrders={0}
              page={null}
              only={only}
              context={context}
            />
            {findings && <p className="ui-muted wt-customs-hint">
              <Link to="/customs#findings" className="wt-link">Проверить возможные кастомы →</Link>
            </p>}
          </>
        )}
      </div>
      {Number.isSafeInteger(questionParam) && questionParam > 0 && (
        <QuestionModal key={questionParam} id={questionParam} onClose={() => setParam("question", null)} />
      )}
      {previewId === null && search.get("ask") !== null && <AskModal onClose={() => setParam("ask", null)} />}
    </>
  );
}

/** The team's list until its code comes: its own header over the lines to come, so nothing is put in above them later. */
function TeamLoading() {
  const { isOwner } = useMe();
  const [, setParam] = useSearchParam();
  return (
    <>
      <ScreenHeader
        title="Ждут вас"
        pageFilter
        {...(isOwner || previewId !== null ? {} : { actions: <Button size="sm" onClick={() => setParam("ask", "1")}>Спросить</Button> })}
        meta=" "
      />
      <div className="wb-content wt-content"><LoadingLines /></div>
    </>
  );
}

export function WaitingEntry() {
  const { leadsTeam } = useMe();
  // Keep the catalogue subscribed while the placeholder gives way to the team list. Its header starts the same read.
  const pages = usePages({ enabled: leadsTeam });
  if (!leadsTeam) return <OwnWaiting />;
  return (
    <PartPlace fallback={<TeamLoading />}>
      <TeamWaiting pages={pages.data} />
    </PartPlace>
  );
}
