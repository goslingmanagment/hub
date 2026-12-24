import { useEffect, type ReactNode } from "react";
import { Button, EmptyState, ErrorState, Spinner } from "@agency_hub_core/ui";
import { hubErrorStatus } from "@agency_hub_core/ui/hubClient";
import { contentopsEntryHref, peerOriginOf, signInHopHref, siteOf } from "@agency_hub_core/ui/sites";
import { signInHref } from "@/shared/hub";
import { useMe } from "@/shared/useMe";
import { ownerHome, previewId } from "./document.js";
import { useDrawnAddress } from "./speed.js";

/**
 * Workboard needs Hub's session: `me` first. Nobody signed in → the sign-in on
 * this host, and back here after it (hub.ts does the redirect on the 401).
 * Workboard has one address for every role, the team's name (products plan
 * §2.3): anyone on the console's name is taken there, to the same screen,
 * signed in on the way (the session crosses by a one-time code). In production
 * Hub's server sends a Workboard address on the console's name there before
 * this app loads; this is the same rule for a page that got here anyway.
 */
export function AuthGate({ waiting, children }: {
  /** What stands here until Hub has said who this is: the places `children` will take, never a picture of its own. */
  waiting: ReactNode;
  children: ReactNode;
}) {
  const me = useMe();
  useDrawnAddress();

  if (me.query.isLoading) return <div role="status" aria-label="Проверяем вход…">{waiting}</div>;

  if (previewId !== null && (me.query.isError || me.user?.id !== previewId || me.role !== "chatter")) {
    return (
      <div className="wb-gate">
        <EmptyState title="Просмотр недоступен" action={<a href={ownerHome}>Вернуться в свой Workboard</a>}>
          Проверьте, что вы вошли как владелец, а аккаунт чаттера активен.
        </EmptyState>
      </div>
    );
  }

  // A later check that got no answer (a deploy's 502) keeps the app and what is typed in it; Hub's own refusal takes it.
  const status = hubErrorStatus(me.query.error);
  if (me.query.isError && (me.data === undefined || (status !== null && status >= 400 && status < 500))) {
    if (status === 401) {
      return (
        <div className="wb-gate">
          <EmptyState title="Вход не выполнен" action={<Button variant="primary" onClick={() => window.location.assign(signInHref())}>Войти</Button>}>
            Workboard открывается с той же учётной записью, что и Hub.
          </EmptyState>
        </div>
      );
    }
    return (
      <div className="wb-gate">
        <ErrorState onRetry={() => void me.query.refetch()} retrying={me.query.isFetching}>
          Не удалось проверить вход. Это не значит, что вы вышли: Hub просто не ответил.
        </ErrorState>
      </div>
    );
  }

  // A content manager's login has ContentOps alone (products plan §4.1): no Workboard screen is theirs. The way goes
  // through the console's name, where ContentOps signs in — the same after «/join» sets the password.
  if (me.data?.user.role === "content_manager") {
    return <ToContentOps />;
  }

  const team = siteOf(window.location.origin) === "console" ? peerOriginOf(window.location.origin) : null;
  if (team !== null) {
    return <ToTeamsName team={team} />;
  }

  return <>{children}</>;
}

/** A content manager: ContentOps, signed in through Hub (a page load). */
function ToContentOps() {
  useEffect(() => {
    window.location.replace(contentopsEntryHref(window.location.origin));
  }, []);
  return (
    <div className="wb-gate" role="status">
      <Spinner />
      <span>Открываем ContentOps…</span>
    </div>
  );
}

/** Anyone on the console's name: the same screen on the team's name, signed in on the way (a page load). */
function ToTeamsName({ team }: { team: string }) {
  useEffect(() => {
    const { pathname, search, hash } = window.location;
    window.location.replace(signInHopHref(team, `${team}${pathname}${search}${hash}`));
  }, [team]);
  return (
    <div className="wb-gate" role="status">
      <Spinner />
      <span>Открываем Workboard…</span>
    </div>
  );
}
