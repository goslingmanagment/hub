import { ChevronDown, UserPlus } from "lucide-react";
import { useState, type ReactNode } from "react";
import { Link } from "react-router";
import { Badge, Button, Card, EmptyState, ErrorState, PageLabels, Person, Skeleton, Table, toast, type Column, type PersonStatus, type SortState } from "@agency_hub_core/ui";
import { formatDay } from "@agency_hub_core/look/format";
import { hubPersonPath } from "@agency_hub_core/contracts";
import { lastSeenOf, liveLogins, slotSummary, unsettledNotes, type RegistryLogin, type RegistryPerson } from "@agency_hub_core/ui/people/registry";
import { whenWords } from "@agency_hub_core/ui/people/when";
import { capitalized, PERSON_ROLE_WORD, PERSON_STATE_WORD, ROLE_WORD } from "@agency_hub_core/ui/people/words";
import { useListState } from "@/components/layout/ListHistory";
import { QueryNotice } from "@agency_hub_core/ui/console/QueryNotice";
import { FindField } from "@/components/ui/FindField";
import { Initials } from "@/components/ui/Initials";
import { PageHeader } from "@/components/ui/PageHeader";
import { Segmented } from "@agency_hub_core/ui/console/Segmented";
import { InvitePerson } from "./InvitePerson";
import { LinkReveal, type RevealedLink } from "./LinkReveal";
import { ProposalRow } from "./PersonBlocks";
import { useCreatePerson, useOpenProposals, useTeamPeople } from "./registry";
import "./people.css";

/**
 * Hub «Люди» (products plan §2.2, §4.3): the registry of everyone — chatters, team leads, content managers,
 * contractors, agents, service records — one row per person whatever logins they hold: who they are, their role and
 * state, the pages they work, their logins and when any was last seen; what waits about them (the import's
 * disagreements, the agents' proposals). «Пригласить» makes a person with the invitation in one call. The team's work
 * (shifts, sales, quality) is Workboard «Команда»; each card links it.
 */
export function PeoplePage() {
  const registry = useTeamPeople();
  const proposals = useOpenProposals();
  const create = useCreatePerson();
  const [inviting, setInviting] = useState(false);
  const [revealed, setRevealed] = useState<RevealedLink | null>(null);

  const people = registry.data?.people ?? [];
  const [cut, setCut] = useListState<"team" | "invited" | "left" | "accounts">("cut", "team");
  const [query, setQuery] = useListState<string>("query", "");
  const [sort, setSort] = useListState<SortState | null>("sort", null);
  const term = query.trim().toLowerCase();
  const matches = term ? people.filter((person) => [
    person.displayName, person.code, PERSON_ROLE_WORD[person.role], PERSON_STATE_WORD[person.state],
    ...person.workingPages.flatMap((page) => [page.pageLabel, page.modelName]),
    ...liveLogins(person).map((login) => login.username),
    ...person.agentKeys.map((key) => key.name),
  ].join(" ").toLowerCase().includes(term)) : people;
  const humans = matches.filter((person) => person.kind === "human");
  const team = humans.filter((person) => person.state !== "left")
    .sort((a, b) => (STATE_ORDER[a.state] ?? 9) - (STATE_ORDER[b.state] ?? 9) || (ROLE_ORDER[a.role] ?? 9) - (ROLE_ORDER[b.role] ?? 9) || a.displayName.localeCompare(b.displayName, "ru"));
  const invited = team.filter((person) => person.state === "invited");
  const left = humans.filter((person) => person.state === "left").sort((a, b) => (b.leftOn ?? "").localeCompare(a.leftOn ?? ""));
  const agents = matches.filter((person) => person.kind === "agent");
  const services = matches.filter((person) => person.kind === "service");
  const unlinked = (registry.data?.unlinkedLogins ?? []).filter((login) => login.state !== "deleted" && login.username.toLowerCase().includes(term));
  const proposed = (proposals.data?.proposals ?? []).filter((one) => one.kind === "create");

  const accounts = agents.length + services.length + unlinked.length;
  const rows = cut === "invited" ? invited : cut === "team" ? team : [];
  const clear = () => { setQuery(""); setCut("team"); };
  const elsewhere = term ? ([
    { key: "team", label: "В команде", count: team.length },
    { key: "left", label: "Ушли", count: left.length },
    { key: "accounts", label: "Другие записи", count: accounts },
  ] as const).filter((group) => group.key !== cut && group.count > 0) : [];

  return (
    <>
      <PageHeader
        actions={<Button variant="primary" icon={UserPlus} onClick={() => setInviting(true)}>Пригласить</Button>}
        fresh={registry.dataUpdatedAt ? {
          at: registry.dataUpdatedAt,
          refreshing: registry.isFetching,
          onRefresh: () => {
            void registry.refetch();
            void proposals.refetch();
          },
        } : undefined}
      />
      {registry.isError && !registry.data ? (
        <Card><ErrorState onRetry={() => void registry.refetch()} retrying={registry.isFetching} /></Card>
      ) : (
        <div className="hub-people">
          <QueryNotice error={registry.isError} stale retry={registry.refetch} at={registry.dataUpdatedAt} />
          {proposed.length > 0 && (
            <details className="card hub-proposals">
              <summary>Предложения агентов <span className="hub-count">{proposed.length}</span><ChevronDown size={17} /></summary>
              <div className="card-body">
                <p className="hub-meta">После принятия человек появится в реестре. Приглашение и вход нужно оформить отдельно.</p>
                <ul className="access-list registry-items">{proposed.map((proposal) => <ProposalRow key={proposal.id} proposal={proposal} code={proposal.personCode} />)}</ul>
              </div>
            </details>
          )}
          {proposals.isError && <ErrorState onRetry={() => void proposals.refetch()} retrying={proposals.isFetching} />}
          <div className="hub-filters">
            {registry.data ? (
              <Segmented label="Состав реестра" value={cut} onChange={setCut} options={[
                { value: "team", label: "В команде", count: team.length },
                { value: "invited", label: "Приглашены", count: invited.length },
                { value: "left", label: "Ушли", count: left.length },
                { value: "accounts", label: "Другие записи", count: accounts },
              ]} />
            ) : <Skeleton width={260} />}
            {(cut === "team" || cut === "invited") && (
              <select className="select registry-sort" aria-label="Сортировка людей"
                value={SORTS.findIndex((item) => item.sort?.key === sort?.key && item.sort?.direction === sort?.direction)}
                onChange={(event) => setSort(SORTS[event.target.selectedIndex]!.sort)}>
                {SORTS.map((item, index) => <option key={item.label} value={index}>{item.label}</option>)}
              </select>
            )}
            <FindField label="Имя, роль, логин или страница" value={query} onChange={setQuery} />
          </div>
          {registry.data && (cut === "left" ? !left.length : cut === "accounts" ? !accounts : !rows.length) && (cut !== "team" || !!term) ? (
            <Card>
              <EmptyState title={term ? "Никого не нашли в этой группе" : "В этой группе пока пусто"}
                action={elsewhere.length ? (
                  <div className="flex flex-wrap justify-center gap-2">
                    {elsewhere.map((group) => (
                      <Button key={group.key} onClick={() => setCut(group.key)}>{group.label} · {group.count}</Button>
                    ))}
                  </div>
                ) : <Button onClick={clear}>Ко всей команде</Button>} />
            </Card>
          ) : cut === "team" || cut === "invited" ? (
            <Table
              label="Люди"
              className="registry-table"
              columns={COLUMNS}
              sort={sort}
              onLocalSortChange={setSort}
              rows={rows}
              rowKey={(person) => person.code}
              rowHref={(person) => hubPersonPath(person.code)}
              rowQuiet={(person) => person.state === "invited"}
              fit={false}
              align="first-line"
              loading={registry.data === undefined}
              skeletonRows={8}
              skeletonLines={2}
              empty={(
                <EmptyState title="В реестре пока никого" action={<Button variant="primary" icon={UserPlus} onClick={() => setInviting(true)}>Пригласить</Button>}>
                  Пригласите первого человека: он получит ссылку и сам придумает пароль.
                </EmptyState>
              )}
            />
          ) : cut === "left" ? (
            <Card title="Ушли">
              <div className="people-folded">
                {left.map((person) => <PersonLink key={person.code} person={person} hint={person.leftOn ? `в команде до ${formatDay(person.leftOn)}` : "день ухода не записан"} status="disabled" />)}
              </div>
            </Card>
          ) : (
            <div className="people-grid hub-others">
              {agents.length > 0 && (
                <Card title={<>Агенты <span className="hub-count">{agents.length}</span></>}>
                  <div className="people-folded">
                    {agents.map((person) => (
                      <PersonLink
                        key={person.code}
                        person={person}
                        to={hubPersonPath(person.code, "logins")}
                        hint={person.agentKeys.length === 0 ? "Ключей нет" :
                          `Активные ключи · ${person.agentKeys.filter((key) => key.state === "active").length} из ${person.agentKeys.length}`}
                      />
                    ))}
                  </div>
                </Card>
              )}
              {services.length > 0 && (
                <Card title={<>Служебные <span className="hub-count">{services.length}</span></>}>
                  <p className="access-text">Записи для служебных и пробных входов: проверки людей их не трогают.</p>
                  <div className="people-folded">
                    {services.map((person) => <PersonLink key={person.code} person={person} to={hubPersonPath(person.code, "logins")} hint={liveLogins(person).map((login) => login.username).join(", ") || "без входов"} />)}
                  </div>
                </Card>
              )}
              {unlinked.length > 0 && (
                <Card title={<>Входы без человека <span className="hub-count">{unlinked.length}</span></>}>
                  <p className="access-text">Входы Hub, которых нет ни у кого в реестре. Карточка входа открывает его вход и доступ к страницам.</p>
                  <div className="people-folded">
                    {unlinked.map((login) => <LoginLink key={login.userId} login={login} />)}
                  </div>
                </Card>
              )}
            </div>
          )}
        </div>
      )}
      {inviting && (
        <InvitePerson
          people={people}
          create={create}
          onClose={() => setInviting(false)}
          onCreated={(link) => {
            setInviting(false);
            setRevealed(link);
          }}
          onAdded={(created) => {
            setInviting(false);
            create.reset();
            toast.success(`${created.person.displayName} в реестре`);
          }}
        />
      )}
      {revealed && (
        <LinkReveal
          link={revealed}
          onClose={() => {
            // The secret leaves memory with the window.
            create.reset();
            setRevealed(null);
          }}
        />
      )}
    </>
  );
}

/** Working first, then set up, then waiting for the password. */
const STATE_ORDER: Readonly<Record<string, number>> = { working: 0, set_up: 1, invited: 2 };
const ROLE_ORDER: Readonly<Record<string, number>> = { owner: 0, team_lead: 1, chatter: 2, content_manager: 3, contractor: 4 };

/** «Чаттер · nika.t ждёт регистрации», «Тимлид · в сети 2 ч назад», «Подрядчик · без входа в Hub». */
function loginsWords(person: RegistryPerson): string {
  const logins = liveLogins(person);
  if (logins.length === 0) return "без входа в Hub";
  const waiting = logins.find((login) => login.state === "invited");
  if (waiting) return `${waiting.username} ждёт регистрации`;
  const seen = lastSeenOf(person);
  return `${logins.map((login) => login.username).join(", ")} · ${seen ? `в сети ${whenWords(seen)}` : "входов не было"}`;
}

const SORTS: { label: string; sort: SortState | null }[] = [
  { label: "По умолчанию", sort: null },
  { label: "Имя от А до Я", sort: { key: "who", direction: "asc" } },
  { label: "Имя от Я до А", sort: { key: "who", direction: "desc" } },
  { label: "Сначала недавние входы", sort: { key: "logins", direction: "desc" } },
  { label: "Сначала давние входы", sort: { key: "logins", direction: "asc" } },
];

const COLUMNS: Column<RegistryPerson>[] = [
  {
    key: "who",
    header: "Человек",
    grow: true,
    sortValue: (person) => person.displayName,
    cell: (person) => {
      const notes = unsettledNotes(person);
      const marks = notes > 0 || person.openProposals > 0 ? (
        <>
          {notes > 0 && <Badge tone="warning" className="registry-mark">расхождения: {notes}</Badge>}
          {person.openProposals > 0 && <Badge tone="info" className="registry-mark">{person.openProposals === 1 ? "предложение агента" : `предложения агентов: ${person.openProposals}`}</Badge>}
        </>
      ) : undefined;
      return (
        <span className="hub-person registry-who">
          <Initials name={person.displayName} />
          <span>
            {person.displayName} {marks}
            <small className="hub-meta">{PERSON_ROLE_WORD[person.role] ?? person.role} · {person.code}</small>
          </span>
        </span>
      );
    },
  },
  {
    key: "state",
    header: "Состояние",
    nowrap: true,
    cell: (person) => (
      <Badge tone={person.state === "working" ? "success" : person.state === "invited" ? "warning" : "info"} bare>
        {capitalized(PERSON_STATE_WORD[person.state] ?? person.state)}
      </Badge>
    ),
  },
  {
    key: "pages",
    header: "Страницы",
    cell: (person) => person.workingPages.length === 0 ? <span className="people-dash">—</span> : <PageLabels labels={person.workingPages.map((one) => one.pageLabel)} max={3} />,
  },
  {
    key: "slot",
    header: "График по Москве",
    nowrap: true,
    cell: (person) => slotSummary(person).main ?? <span className="people-dash">—</span>,
  },
  {
    key: "logins",
    header: "Входы",
    sortValue: lastSeenOf,
    sortFirst: "desc",
    cell: (person) => <span className="access-hint">{loginsWords(person)}</span>,
  },
];

/** A person's name that opens their card here. */
function PersonLink({ person, hint, status = "away", to }: { person: RegistryPerson; hint: ReactNode; status?: PersonStatus; to?: string }) {
  return (
    <Link to={to ?? hubPersonPath(person.code)} className="ui-quiet-link">
      <Person name={person.displayName} status={status} hint={hint} />
    </Link>
  );
}

/** A login no person holds: its own card (`/people/<userId>/logins`). */
function LoginLink({ login }: { login: RegistryLogin }) {
  const words = [
    ROLE_WORD[login.role],
    login.state === "invited" ? "ждёт регистрации" : login.state === "disabled" ? "доступ отключён" : login.lastSeenAt ? `в сети ${whenWords(login.lastSeenAt)}` : "входов не было",
  ].join(" · ");
  return (
    <Link to={hubPersonPath(login.userId, "logins")} className="ui-quiet-link">
      <Person name={login.username} status={login.state === "disabled" ? "disabled" : login.state === "invited" ? "invited" : "away"} hint={words} />
    </Link>
  );
}
