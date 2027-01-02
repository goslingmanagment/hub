import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useParams } from "react-router";
import { hubErrorStatus } from "@agency_hub_core/ui/hubClient";
import { EmptyState, ErrorState, LinkButton, Skeleton, cx } from "@agency_hub_core/ui";
import { formatDay, formatTimeOfDay, formatWeekdayDay } from "@agency_hub_core/look/format";
import { shiftWhen } from "@/shared/shifts/when";
import { BackLink, carryParams, parseShiftKey, shiftPath, useBackTarget, usePersonCardPath, useSectionPath, type BackTarget } from "@/shared/links";
import { part, PartPlace } from "@/shared/part";
import { ScreenHeader } from "@/shared/ScreenHeader";
import { prepareReview } from "@/shared/reviewRead";
import { useMe, type Viewer } from "@/shared/useMe";
import { reviewSummaryQuery, useShiftReview, useShiftsAround } from "./data.js";
import { usePeopleIndex } from "@/shared/people";
import { salesHint } from "./overview.js";
import { useAlign, type Reading } from "./pinned.js";
import { tabFrom } from "./tab.js";
import "./review.css";

/** The review while nothing of it is known: the opened tab's parts, in the places they take. */
function Loading({ back }: { back: BackTarget }) {
  const query = new URLSearchParams(useLocation().search);
  const tab = tabFrom(query);
  // Over the chats, or with time chosen, the chart is small and the window is theirs.
  const docked = tab === "chats" || (tab === "pulse" && query.has("span"));
  const desk = useRef<HTMLDivElement>(null);
  useAlign(desk, docked ? 1 : 0);
  return (
    <div className={cx("wb-content loading-review", docked && "loading-review--docked")} aria-busy="true">
      <div className="loading-review__head">
        <BackLink back={back} className="ui-btn ui-btn--icon rBack" />
        <div>
          <h1>Разбор смены</h1>
          <Skeleton width="min(320px, 100%)" height={13} radius={5} />
        </div>
      </div>
      <div className="loading-review__tabs"><Skeleton width="min(420px, 80%)" height={16} radius={6} /></div>
      {tab === "pulse" && <Skeleton className="loading-review__figures" height="var(--figures)" radius={16} />}
      {tab === "pulse" && !docked && <Skeleton height="var(--chart)" radius={16} />}
      <div ref={desk} className="loading-review__desk"><Skeleton height="100%" radius={16} /></div>
    </div>
  );
}

/**
 * No review to show: no shift there, a team lead (the review is the owner's),
 * or Hub did not answer. The header still names whose shift and when, from the
 * address and the week's shifts; «Смены нет» offers the nearest one.
 */
function Problem({ back, kind, retry, retrying, userId, at }: {
  back: BackTarget;
  kind: "missing" | "owner-only" | "error";
  retry: () => void;
  retrying: boolean;
  userId: number;
  at: string;
}) {
  const location = useLocation();
  const card = usePersonCardPath(userId);
  const around = useShiftsAround(at, kind !== "error");
  const people = usePeopleIndex();
  const own = (around.data?.shifts ?? []).filter((one) => one.userId === userId);
  const name = own[0] ? people.nameOf(userId, own[0].username) : null;
  const target = Date.parse(at);
  const nearest = [...own].sort((a, b) => Math.abs(Date.parse(a.startedAt) - target) - Math.abs(Date.parse(b.startedAt) - target))[0] ?? null;
  const when = `${formatWeekdayDay(at)}, ${formatTimeOfDay(at)}`;
  const title = (
    <span className="review-title">
      <span className="review-title__name">{name ?? "Разбор смены"}</span>
      <span className="review-title__when">{when}</span>
    </span>
  );
  const body = kind === "missing" ? (
    <EmptyState
      title="Смены нет"
      action={nearest
        ? <LinkButton to={shiftPath(userId, nearest.startedAt, location.search)} state={location.state}>Ближайшая смена: {shiftWhen(nearest).label}</LinkButton>
        : card === null ? null : <LinkButton to={card}>Смены {name ?? "этого человека"}</LinkButton>}
    >
      {`В ${when} у ${name ?? "этого человека"} не было смены в расширении.`}
    </EmptyState>
  ) : kind === "owner-only" ? (
    <EmptyState title="Этот разбор вам не открыт">Разбор смены видят владелец и команда модели, на страницах которой шла смена.</EmptyState>
  ) : (
    <ErrorState onRetry={retry} retrying={retrying} />
  );
  return (
    <>
      <ScreenHeader title={title} documentTitle={name ? `${name}, ${formatDay(at)} — Разбор смены` : "Разбор смены"} back={back} />
      <div className="wb-content">{body}</div>
    </>
  );
}

const FullReview = part(() => import("./Review.js"));
const ReviewPreview = part(() => import("./Preview.js"));

/** What a review opened from another screen is drawn with at once (routes.tsx). On a page just opened its outline comes first. */
export const reviewParts = (_viewer: Viewer, opened?: URLSearchParams) => (opened === undefined ? [ReviewPreview] : []);

export function ReviewScreen() {
  const { userId: rawUser, shiftStart } = useParams();
  const location = useLocation();
  const userId = Number(rawUser);
  const at = parseShiftKey(shiftStart);
  // Straight from an address: «←» goes to Смены of the same period and page.
  const carried = carryParams(location.search).toString();
  const shifts = useSectionPath("shifts");
  const target = useBackTarget({ to: carried ? `${shifts}?${carried}` : shifts, label: "Смены" });
  // The same object while it leads to the same place: the address changes with every chat chosen.
  const back = useMemo(() => target, [target.to, target.label, target.state]);
  if (!Number.isInteger(userId) || userId <= 0 || at === null) {
    return (
      <>
        <ScreenHeader title="Разбор смены" back={back} />
        <div className="wb-content">
          <EmptyState title="Смена не найдена в адресе" action={<LinkButton to={back.to}>К сменам</LinkButton>}>Откройте смену из журнала смен или со страницы человека.</EmptyState>
        </div>
      </>
    );
  }
  return <Review key={`${userId}:${at}`} userId={userId} at={at} back={back} />;
}

function Review({ userId, at, back }: { userId: number; at: string; back: BackTarget }) {
  const me = useMe();
  // The review is read by everyone who reads the team (products package T: the owner, the model's team and its lead);
  // Hub answers 403 to anyone else, and the screen says so.
  const { query, model } = useShiftReview(userId, at, me.role !== null);
  // It opens with the summary and turns to the whole review when it comes, unless the reader is in the
  // middle of something there (`held`).
  const summary = useQuery({ ...reviewSummaryQuery(userId, at), enabled: me.role !== null && !query.data });
  const [held, hold] = useState(false);
  // Where the reader was in the summary's conversations as the whole review takes its place.
  const reading = useRef<Reading | null>(null);
  const { refetch } = query;
  const refresh = useCallback(() => void refetch(), [refetch]);
  const description = useMemo(() => model && salesHint(model.index), [model]);
  useEffect(() => {
    // The code is asked for beside the shift, not after it (a failure is said where it is drawn).
    ReviewPreview.load().catch(() => undefined);
    FullReview.load().catch(() => undefined);
  }, []);
  // The shifts the arrows lead to, once this one is whole; one going on is counted when it is opened.
  const { previousAt = null, nextAt = null, nextOngoing = false } = query.data ?? {};
  useEffect(() => {
    for (const beside of [previousAt, nextOngoing ? null : nextAt]) if (beside !== null) prepareReview(userId, beside);
  }, [userId, previousAt, nextAt, nextOngoing]);
  const status = query.isError ? hubErrorStatus(query.error) : null;
  const denied = [400, 401, 403, 404].some((one) => one === status);
  const first = summary.data && !denied ? (
    <PartPlace fallback={<Loading back={back} />}>
      <ReviewPreview summary={summary.data} review={query.data} userId={userId} at={at} back={back} hold={hold} reading={reading}
        failed={query.isError} retry={refresh} />
    </PartPlace>
  ) : null;
  if (first && (!model || held)) return first;
  if (!model || !query.data) {
    if (query.isError) {
      return (
        <Problem
          back={back}
          kind={status === 404 || status === 400 ? "missing" : status === 403 ? "owner-only" : "error"}
          retry={refresh}
          retrying={query.isFetching}
          userId={userId}
          at={at}
        />
      );
    }
    return <Loading back={back} />;
  }
  return <PartPlace fallback={first ?? <Loading back={back} />}>
    <FullReview model={model} data={query.data} back={back} refresh={refresh} reading={reading}
      fetching={query.isFetching} error={query.isError} description={description}/>
  </PartPlace>;
}
