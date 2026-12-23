import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useParams } from "react-router";
import { hubErrorStatus } from "@agency_hub_core/ui/hubClient";
import { EmptyState, ErrorState, LinkButton, Skeleton, cx } from "@agency_hub_core/ui";
import { formatDay, formatTimeOfDay, formatWeekdayDay } from "@agency_hub_core/ui/format";
import { shiftWhen } from "@agency_hub_core/ui/shiftWhen";
import { BackLink, carryParams, parseShiftKey, personPath, shiftPath, useBackTarget, useSectionPath, type BackTarget } from "@/shared/links";
import { studio } from "@/app/edition";
import { Keep } from "@/shared/Keep";
import { part, PartPlace } from "@/shared/part";
import { ScreenHeader } from "@/shared/ScreenHeader";
import { TilesSkeleton } from "@/shared/Tiles";
import { useMe } from "@/shared/useMe";
import { reviewSummaryQuery, useShiftReview, useShiftsAround } from "./data.js";
import { usePeopleIndex } from "@/shared/people";
import { salesHint, useFontClass } from "./overview.js";
import { useAlign, type Reading } from "./studio/pinned.js";
import { tabFrom } from "./studio/tab.js";
import "./review.css";

/** The new board's review while nothing of it is known: the opened tab's parts, in the places they take. */
function StudioLoading({ back }: { back: BackTarget }) {
  const query = new URLSearchParams(useLocation().search);
  const tab = tabFrom(query);
  // Over the chats, or with time chosen, the chart is small and the window is theirs.
  const docked = tab === "chats" || (tab === "pulse" && query.has("span"));
  const desk = useRef<HTMLDivElement>(null);
  useAlign(desk, docked ? 1 : 0);
  return (
    <div className={cx("wb-content loading-review", docked && "loading-review--docked")} aria-busy="true">
      <Keep name="review:header">
        <div className="loading-review__head">
          <BackLink back={back} />
          <div>
            <h1>Разбор смены</h1>
            <Skeleton width="min(320px, 100%)" height={13} radius={5} />
          </div>
        </div>
      </Keep>
      <div className="loading-review__tabs"><Skeleton width="min(420px, 80%)" height={16} radius={6} /></div>
      {tab === "pulse" && <Skeleton className="loading-review__figures" height="var(--figures)" radius={16} />}
      {tab === "pulse" && !docked && <Skeleton height="var(--chart)" radius={16} />}
      <div ref={desk} className="loading-review__desk"><Skeleton height="100%" radius={16} /></div>
    </div>
  );
}

function Loading({ back }: { back: BackTarget }) {
  const font = useFontClass();
  if (studio) return <StudioLoading back={back} />;
  return (
    <>
      <ScreenHeader title={<Skeleton width={320} height={24} radius={6} />} documentTitle="Разбор смены" back={back} />
      <div className={cx("wb-content review-content", font)} aria-busy="true">
        <section className="review-overview">
          <TilesSkeleton />
          {/* The loaded pulse's height: its head (24) and the plot with its hour axis (Pulse.tsx, PLOT + AXIS). */}
          <div className="review-pulse"><Skeleton height={293} radius={6} /></div>
        </section>
        <div className="review-sheet">
          <div className="review-toolbar"><Skeleton width={560} height={32} radius={8} /></div>
          <div className="review-split">
            <div className="review-chats review-chats--loading">
              {Array.from({ length: 7 }, (_, index) => (
                <div key={index} className="review-chat-skeleton"><Skeleton width="60%" height={16} radius={4} /><Skeleton width="80%" height={14} radius={4} /></div>
              ))}
            </div>
            <div className="review-transcript review-transcript--loading">
              {[220, 320, 180, 360, 260].map((width, index) => (
                <div key={index} className={index % 2 === 0 ? "review-skeleton-msg" : "review-skeleton-msg review-skeleton-msg--page"}><Skeleton width={width} height={48} radius={12} /></div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </>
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
        : <LinkButton to={personPath(userId, location.search)}>Смены {name ?? "этого человека"}</LinkButton>}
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

const ClassicReview = part(() => import("./Classic.js"));
const StudioReview = part(() => import("./studio/Review.js"));
const ReviewPreview = part(() => import("./studio/Preview.js"));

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
  // The new board opens with the summary and turns to the whole review when it comes, unless the reader is in the
  // middle of something there (`held`).
  const summary = useQuery({ ...reviewSummaryQuery(userId, at), enabled: studio && me.role !== null && !query.data });
  const [held, hold] = useState(false);
  // Where the reader was in the summary's conversations as the whole review takes its place.
  const reading = useRef<Reading | null>(null);
  const { refetch } = query;
  const refresh = useCallback(() => void refetch(), [refetch]);
  const description = useMemo(() => model && salesHint(model.index), [model]);
  useEffect(() => {
    // The new board's review is asked for beside the shift, not after it (a failure is said where it is drawn).
    if (!studio) {
      ClassicReview.load().catch(() => undefined);
      return;
    }
    ReviewPreview.load().catch(() => undefined);
    StudioReview.load().catch(() => undefined);
  }, []);
  const status = query.isError ? hubErrorStatus(query.error) : null;
  const denied = [400, 401, 403, 404].some((one) => one === status);
  const first = studio && summary.data && !denied ? (
    <PartPlace fallback={<Loading back={back} />}>
      <ReviewPreview summary={summary.data} review={query.data} userId={userId} at={at} back={back} hold={hold} reading={reading}
        failed={query.isError} retry={refresh} />
    </PartPlace>
  ) : null;
  if (first && (!model || held)) return first;
  if (!model) {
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
  if (studio && query.data) {
    return <PartPlace fallback={first ?? <Loading back={back} />}>
      <StudioReview model={model} data={query.data} back={back} refresh={refresh} reading={reading}
        fetching={query.isFetching} error={query.isError} description={description}/>
    </PartPlace>;
  }
  return <PartPlace fallback={<Loading back={back} />}>
    <ClassicReview model={model} back={back} updatedAt={query.dataUpdatedAt} refreshing={query.isFetching} onRefresh={refresh} />
  </PartPlace>;
}
