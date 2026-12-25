import { useEffect, useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { ExternalLink } from "lucide-react";
import { useLocation, useNavigate, useParams, useSearchParams } from "react-router";
import { Card, EmptyState, ErrorState, LinkButton, Segmented, Skeleton, StatusDot, Tabs, toast } from "@agency_hub_core/ui";
import { PersonMeta as PersonMetaLine } from "@agency_hub_core/ui/people/PersonMeta";
import { hubPersonPath } from "@agency_hub_core/contracts";
import { TeamRolesCard, type TeamRoleChange } from "@agency_hub_core/ui/people/TeamRoles";
import { capitalized, statusOf } from "@agency_hub_core/ui/people/words";
import { carryParams, hubHref, personCodePath, useBackTarget, workPath, type PersonTab } from "@/shared/links";
import { kernel } from "@/shared/hub";
import { ScreenHeader, type HubRead } from "@/shared/ScreenHeader";
import { SkeletonLine } from "@/shared/SkeletonLine";
import { usePageFilter } from "@/shared/usePageFilter";
import { usePeriod } from "@/shared/usePeriod";
import { useMe } from "@/shared/useMe";
import { ShiftLink } from "@/shared/ShiftLink";
import { useOwnerCard } from "@/shared/ownerCard";
import { IntakeCard } from "./Intake.js";
import { usePersonCard, usePersonShifts, usePersonSold } from "./data.js";
import { isNewcomerRow, liveLogins, useOwnerCardAhead, useTeamPeople, useTeamRoles, type RegistryLogin, type RegistryPerson } from "./registry.js";
import { SalesTab } from "./SalesTab.js";
import { ScheduleTab } from "./ScheduleTab.js";
import { WorkTab } from "./WorkTab.js";
import "./people.css";

/** The card's tabs: Работа, Продажи, «График и условия» (the schedule, working pages and, for the owner, the pay terms). */
const TABS: readonly { tab: PersonTab; label: string }[] = [
  { tab: "work", label: "Работа" },
  { tab: "sales", label: "Продажи" },
  { tab: "schedule", label: "График и условия" },
];

/**
 * A person of the team at work, `/team/<code>`: one card whatever logins the
 * person holds (the owner holds two). Работа and Продажи are one login's
 * numbers — the one the person works under, or the one picked above them
 * (`?login=`); «График и условия» is how the person works: pages, slots, and
 * for the owner the pay terms; a team lead also gives «ведёт кастомы» and
 * «видит команду» on their models there. Who the person is and what they may
 * (logins, page access, rights, the agents' proposals) is Hub «Люди»: the
 * owner's link «Доступ и входы в Hub» opens it. A team lead reads the same
 * card without anything about money.
 */
export function PersonCard({ code }: { code: string }) {
  const { tab } = useParams();
  const { isOwner } = useMe();
  const location = useLocation();
  const list = useTeamPeople();
  const bare = tab === undefined;
  const asked: PersonTab = TABS.find((item) => item.tab === tab)?.tab ?? "work";
  const fromList = list.data?.people.find((one) => one.code === code) ?? null;
  // The owner's card of the person (every slot, the pay terms, «Ввод») only where it is shown: «График и условия», a
  // newcomer's «Ввод», and a person the team's list does not have (or could not read).
  const needOwnerCard = isOwner && (asked === "schedule" || (bare && fromList !== null && worksElsewhere(fromList)) || list.isError || (fromList !== null && isNewcomerRow(fromList)) || (list.data !== undefined && fromList === null));
  const owner = useOwnerCard(code, needOwnerCard);
  useOwnerCardAhead(code, isOwner && !needOwnerCard && fromList !== null);
  const fallbackSearch = carryParams(location.search).toString();
  const back = useBackTarget({ to: `/team${fallbackSearch ? `?${fallbackSearch}` : ""}`, label: "Команда" });
  // Asked for ahead, it is no newer than the list.
  const person = (needOwnerCard ? owner.data?.person : undefined) ?? fromList ?? owner.data?.person ?? null;
  // «Команда» is the team at work: agents and service records are Hub's (the registry), never here.
  const hidden = person !== null && person.kind !== "human";
  const first = useFirstTab(hidden ? null : person, bare);
  const current = bare ? first : asked;
  // The open tab's own read of Hub: the header says when its numbers are old.
  const [tabRead, setTabRead] = useState<HubRead | null>(null);

  // A card not asked for is no answer to wait for: an unknown code is «Нет такого человека» once the list has come.
  const missing = !person && list.data !== undefined && (!needOwnerCard || owner.isError || owner.data !== undefined);
  if (missing || hidden) {
    return (
      <>
        <ScreenHeader title="Человек" back={back} />
        <div className="wb-content">
          <Card>
            <EmptyState title="Нет такого человека" action={<LinkButton to={back.to}>К команде</LinkButton>}>
              В команде нет человека с кодом «{code}».
            </EmptyState>
          </Card>
        </div>
      </>
    );
  }
  if (!person && list.isError && (!needOwnerCard || owner.isError)) {
    return (
      <>
        <ScreenHeader title="Человек" back={back} />
        <div className="wb-content"><Card><ErrorState onRetry={() => { void list.refetch(); void owner.refetch(); }} /></Card></div>
      </>
    );
  }

  return (
    <>
      <ScreenHeader
        // About as wide as the name will be (the code is the name in Latin letters): on a laptop the header's controls stand
        // beside a short name and under a long one, and a placeholder of another width moves them.
        title={person ? person.displayName : <SkeletonLine width={Math.min(160, code.length * 18)} height={28} />}
        documentTitle={person?.displayName ?? "Человек"}
        back={back}
        period
        pageFilter
        meta={person ? <PersonMeta person={person} /> : <div className="people-meta"><SkeletonLine width={320} /></div>}
        actions={isOwner ? (
          <a className="access-link" href={hubHref(hubPersonPath(code, "logins"))}>
            Доступ и входы в Hub <ExternalLink size={14} strokeWidth={1.75} aria-hidden />
          </a>
        ) : undefined}
        read={current !== "schedule" ? tabRead ?? undefined : needOwnerCard ? owner : undefined}
        tabs={(
          <Tabs
            label="Разделы карточки"
            items={TABS.map((item) => ({
              // On the bare address the tab open first is the current one.
              to: bare && item.tab === current ? personCodePath(code, location.search)
                : item.tab === "work" ? workPath(personCodePath(code, location.search), false) : personCodePath(code, location.search, item.tab),
              label: item.label,
              end: true,
            }))}
          />
        )}
      />
      <div className="wb-content">
        {isOwner && owner.data && <IntakeCard card={owner.data} />}
        {!person ? <Card><Skeleton height={240} /></Card>
          : current === "schedule" ? <ScheduleTab person={person} card={owner.data} cardFailed={owner.isError} onRetry={() => void owner.refetch()} isOwner={isOwner} />
            : <Work person={person} tab={current} onRead={setTabRead} />}
        {person && current === "schedule" && !isOwner && <LeadTeamRoles person={person} />}
      </div>
    </>
  );
}

/** Nothing of theirs in «Работа»: no login (a content manager, a contractor), an invite not accepted, no chatter login. */
function worksElsewhere(person: RegistryPerson): boolean {
  const logins = liveLogins(person);
  return logins.length === 0 || person.state === "invited" || !logins.some((login) => login.role === "chatter");
}

/**
 * Р8 of the card: the tab the bare address opens — «График и условия» for whoever has nothing in «Работа». Decided once
 * per person, before the first draw: the card never shows one tab and then the other. The address then names the tab.
 */
function useFirstTab(person: RegistryPerson | null, bare: boolean): PersonTab {
  const navigate = useNavigate();
  const location = useLocation();
  const decided = useRef<{ code: string; tab: PersonTab } | null>(null);
  if (person !== null && decided.current?.code !== person.code) {
    decided.current = { code: person.code, tab: bare && worksElsewhere(person) ? "schedule" : "work" };
  }
  const first = decided.current?.tab ?? "work";
  const code = person?.code ?? null;
  useEffect(() => {
    if (bare && code !== null && first !== "work") navigate(personCodePath(code, location.search, first), { replace: true, state: location.state });
  }, [bare, code, first, navigate, location.search, location.state]);
  return first;
}

/**
 * «Команды и права» for a team lead (products package T): «ведёт кастомы» and «видит команду» on the lead's models, by
 * the shared card (packages/ui people/TeamRoles.tsx). The owner gives every record in Hub «Люди».
 */
function LeadTeamRoles({ person }: { person: RegistryPerson }) {
  const read = useTeamRoles();
  const set = useMutation({
    mutationFn: (change: TeamRoleChange) => kernel.teamRoleSet({ body: { personCode: person.code, ...change } }),
    onError: () => toast.error("Не сохранилось. Попробуйте ещё раз."),
  });
  return (
    <TeamRolesCard
      person={person}
      roles={read.data}
      failed={read.isError}
      retrying={read.isFetching}
      onRetry={() => void read.refetch()}
      saving={set.isPending ? set.variables : null}
      onSet={(change) => set.mutate(change)}
      kinds={["customs", "view"]}
    />
  );
}

/** The login whose numbers Работа and Продажи show by default: a working one, a chatter's first. */
function defaultLogin(logins: readonly RegistryLogin[]): RegistryLogin | null {
  const rank = (login: RegistryLogin) => (login.state === "active" ? 0 : login.state === "invited" ? 1 : 2) * 3 + (login.role === "chatter" ? 0 : login.role === "team_lead" ? 1 : 2);
  return [...logins].sort((a, b) => rank(a) - rank(b) || a.userId - b.userId)[0] ?? null;
}

interface TabProps {
  onRead: (read: HubRead | null) => void;
}

/** The tab gives its read of Hub to the card's header while it is open; null — it is made of the rows. */
function useTabRead(onRead: TabProps["onRead"], read: HubRead | null) {
  const { isRefetchError = false, dataUpdatedAt = 0, isFetching = false, refetch } = read ?? {};
  useEffect(() => {
    onRead(refetch === undefined ? null : { isRefetchError, dataUpdatedAt, isFetching, refetch });
  }, [onRead, isRefetchError, dataUpdatedAt, isFetching, refetch]);
  useEffect(() => () => onRead(null), [onRead]);
}

function Work({ person, tab, onRead }: { person: RegistryPerson; tab: "work" | "sales" } & TabProps) {
  const [search, setSearch] = useSearchParams();
  const logins = liveLogins(person);
  const asked = Number(search.get("login"));
  // «Продажи» are the person's, a deleted login's work too: a person whose every login is deleted still has them.
  const pool = logins.length === 0 && tab === "sales" ? person.logins : logins;
  const login = pool.find((one) => one.userId === asked) ?? defaultLogin(pool);
  if (!login) {
    return (
      <Card>
        <EmptyState title="Смен и продаж нет">
          У {person.displayName} нет входа в Hub: смены считаются только по работе в расширении под своим входом.
        </EmptyState>
      </Card>
    );
  }
  // «Продажи» are the person's, every login together (the statistics join them, a deleted login's work too, as Hub reads
  // it): one login's switch there would show the same numbers under each name. «Работа» lists each live login's own shifts.
  return (
    <>
      {logins.length > 1 && tab === "work" && (
        <div className="registry-login-pick">
          <span className="access-hint">Числа входа</span>
          <Segmented
            label="Чей вход"
            size="sm"
            value={String(login.userId)}
            onChange={(value) => setSearch((current) => {
              const next = new URLSearchParams(current);
              next.set("login", value);
              return next;
            }, { replace: true })}
            options={logins.map((one) => ({ value: String(one.userId), label: one.username, hint: `${ROLE_OF[one.role] ?? one.role}${one.state === "active" ? "" : `, ${LOGIN_STATE[one.state] ?? one.state}`}` }))}
          />
        </div>
      )}
      {tab === "work"
        ? <WorkTabHost key={login.userId} login={login} onRead={onRead} />
        : <SalesTabHost key={login.userId} userId={login.userId} userIds={person.logins.map((one) => one.userId)} name={person.displayName} onRead={onRead} />}
    </>
  );
}

const ROLE_OF: Readonly<Record<string, string>> = { owner: "вход владельца", team_lead: "тимлид", chatter: "чаттер" };
const LOGIN_STATE: Readonly<Record<string, string>> = { invited: "ждёт регистрации", disabled: "отключён", deleted: "удалён" };

function TooLong() {
  return <Card><EmptyState title="Период длиннее 31 дня">Hub считает смены не больше чем за 31 день. Выберите период короче.</EmptyState></Card>;
}

/** «Работа» of one login: the login's card (`usePersonCard`), its role and state from the registry. */
function WorkTabHost({ login, onRead }: { login: RegistryLogin } & TabProps) {
  const { period } = usePeriod();
  const { page } = usePageFilter();
  const card = usePersonCard(login.userId, period, page, { username: login.username, role: login.role, state: login.state });
  useTabRead(onRead, card.read);
  if (card.tooLong) return <TooLong />;
  if (card.main === "failed") return <Card><ErrorState onRetry={card.refresh} /></Card>;
  return <WorkTab card={card} userId={login.userId} />;
}

/** «Продажи» of the person (`usePersonSold`, the same read `SalesTab` takes), no card of shifts. */
function SalesTabHost({ userId, userIds, name, onRead }: { userId: number; userIds: readonly number[]; name: string } & TabProps) {
  const { period } = usePeriod();
  const { read, window } = usePersonSold(userId, period);
  useTabRead(onRead, read.hub);
  if (window === null) return <TooLong />;
  return <SalesTab userId={userId} userIds={userIds} name={name} />;
}

/**
 * Who it is now, one line on every tab (packages/ui people/PersonMeta.tsx): the shift going on (it opens its review
 * for the owner) or the registry's state, then the role, the code, the pages, the slot, when any login was seen.
 */
function PersonMeta({ person }: { person: RegistryPerson }) {
  const { isOwner } = useMe();
  const { period } = usePeriod();
  const { page } = usePageFilter();
  const [search] = useSearchParams();
  const logins = liveLogins(person);
  // Who of the person is on shift now comes with «Работа» of the login it shows (`teamPersonShifts`), on every tab.
  const asked = Number(search.get("login"));
  const login = logins.find((one) => one.userId === asked) ?? defaultLogin(logins);
  const read = usePersonShifts(login?.userId ?? 0, period, page);
  const now = read.data?.now ?? { onShiftSince: null, onShiftUserId: null, lastShiftEnd: null, quietDays: 0 };
  const known = read.data !== undefined || read.isError || !read.isFetching;
  const shiftLogin = now.onShiftSince ? now.onShiftUserId : null;
  let status;
  if (now.onShiftSince && shiftLogin !== null && isOwner) {
    const { words } = statusOf({ state: "active", disabledAt: null, now });
    status = (
      <ShiftLink key="status" userId={shiftLogin} startedAt={now.onShiftSince} ongoing backLabel={person.displayName} className="people-meta__live" title="Открыть разбор идущей смены">
        <StatusDot tone="success" />
        {capitalized(words)}
      </ShiftLink>
    );
  } else if (now.onShiftSince) {
    const { words } = statusOf({ state: "active", disabledAt: null, now });
    status = <span key="status" className="people-meta__live"><StatusDot tone="success" />{capitalized(words)}</span>;
  } else if (!known && logins.length > 0) {
    status = <Skeleton key="status" width={110} />;
  }
  return <PersonMetaLine person={person} {...(status ? { status } : {})} />;
}
