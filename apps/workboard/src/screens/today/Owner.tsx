import { useMemo, useState, type ReactNode } from "react";
import { Link, useNavigate } from "react-router";
import {
  Activity,
  ArrowRight,
  ChevronRight,
  CircleAlert,
  CircleCheckBig,
  CircleDollarSign,
  Hourglass,
  Inbox,
  Package,
  Plus,
  RotateCw,
  UserRoundPlus,
  Users,
  type LucideIcon,
} from "lucide-react";
import { CalendarDays, FileCheck2, Flag, MessageCircle, Send } from "@agency_hub_core/ui/icons";
import {
  WAITING_GROUPS, waitingGroupOf, waitingToneOf, type CustomBoardOrder, type CustomOrderState, type WorkboardTodayResponse,
} from "@agency_hub_core/contracts";
import { WB_CLAIM_KIND, WB_TEAM_LINKS } from "@agency_hub_core/shared";
import { Avatar, Badge, Button, Card, EmptyState, LinkButton, Modal, Segmented, Skeleton, Tabs } from "@agency_hub_core/ui";
import { resolvePeriod } from "@agency_hub_core/ui/period";
import { waitedFor } from "@agency_hub_core/ui/waiting/kinds";
import { formatDuration, formatTimeOfDay } from "@agency_hub_core/look/format";
import { addDays, moscowDayOf } from "@agency_hub_core/look/moscow";
import { ruPlural } from "@agency_hub_core/look/plural";
import { personPath, shiftPath, useBackState } from "@/shared/links";
import { useMe } from "@/shared/useMe";
import { day, fmt, HMS, money, secs } from "@/shared/format";
import { IconRow, IconTile, type Tone } from "@/shared/ui/IconRow";
import { Spark } from "@/shared/ui/Spark";
import { reviewAhead } from "@/shared/reviewRead";
import { orderPath, prepareOrder } from "@/shared/rows/ahead";
import { useCustomBoard } from "@/shared/customBoard";
import { useNewcomers } from "@/shared/useNewcomers";
import { ClaimAnswer, useMyMatters } from "@/shared/waiting/MyMatters";
import { titleLink } from "@/shared/waiting/links";
import { useTeamShiftReports } from "@/shared/shifts/teamReports";
import { journalOf, useShiftsPeriod, type JournalShift } from "@/shared/shifts/teamShifts";
import { shiftsWindow } from "@/shared/shiftsWindow";
import "@/shared/ui/home.css";
import "./owner.css";

type Board = NonNullable<WorkboardTodayResponse["team"]>;
type Team = Board["teams"][number];
type InboxData = ReturnType<typeof useMyMatters>;

/** A card's way to the whole of what it shows a part of. */
function All({ to, children }: { to: string; children: ReactNode }) {
  return <LinkButton size="sm" variant="ghost" to={to}>{children}<ChevronRight size={16} /></LinkButton>;
}
const Nothing = ({ title }: { title: string }) => <EmptyState compact icon={CircleCheckBig} title={title} />;

const gapsOf = (d: Board) =>
  d.teams.filter((x) => !x.noSchedule).flatMap((t) => t.gaps.map((g) => ({ ...g, team: t.name })));
function minutes(value: string) {
  return Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
}
function blocks(team: Team, date: string) {
  const spans = (team.schedule ?? [])
    .filter((line) => line.day === date)
    .map((line) => ({ ...line, from: minutes(line.start), to: minutes(line.end) }));
  const edges = [...new Set([0, 1440, ...spans.flatMap((s) => [s.from, s.to])])].sort((a, b) => a - b);
  return edges.slice(0, -1).map((a, i) => ({
    from: a,
    to: edges[i + 1]!,
    members: spans.filter((s) => s.from <= a && s.to > a),
  }));
}
function ScheduleBoard({ data, at: stamp, showGaps }: { data: Board; at: string; showGaps: () => void }) {
  const navigate = useNavigate();
  const dateNow = moscowDayOf(stamp);
  const state = useBackState("Сегодня");
  const [detail, setDetail] = useState<Team | null>(null);
  const goToPerson = (id: number) => navigate(personPath(id, "", "schedule"), { state });
  const [d, setDay] = useState(0),
    date = addDays(dateNow, d);
  const gaps = gapsOf(data).filter((x) => x.day === date);
  const now = d === 0,
    at = formatTimeOfDay(stamp),
    position = Number(at.slice(0, 2)) * 60 + Number(at.slice(3)),
    marker = (100 * position) / 1440 + "%";
  const slot = gaps[0];
  const late = data.teams.flatMap((t) => t.absent.map((a) => ({ ...a, team: t.name })));
  return (
    <Card
      className="rSchedule wb-period-card"
      title="Смены команды"
      actions={
        <Segmented
          size="sm"
          value={d}
          label="День графика"
          options={["Сегодня", "Завтра", day(addDays(dateNow, 2))].map((label, value) => ({ value, label }))}
          onChange={setDay}
        />
      }
    >
      <div>
        <div className="scheduleRow scheduleAxis">
          <span>Команда</span>
          <div className="ticks">
            {[0, 4, 8, 12, 16, 20, 24].map((h) => (
              <span
                key={h}
                style={{
                  left: (h / 24) * 100 + "%",
                  visibility: now && Math.abs(h * 60 - position) < 90 ? "hidden" : undefined,
                }}
              >
                {String(h).padStart(2, "0")}
                <span className="minZero">:00</span>
              </span>
            ))}
            {now && (
              <b className="marker" style={{ left: marker }}>
                {at}
              </b>
            )}
          </div>
        </div>
        {data.teams.map((t, i) => (
          <div key={t.modelId} className="scheduleRow lane">
            <button className="pagelabel" onClick={() => setDetail(t)}>
              <span className={"pageAvatar " + ["tone-accent", "tone-blue", "tone-purple"][i % 3]}>
                {t.name
                  .split(" ")
                  .map((m) => m[0])
                  .join("")}
              </span>
              <span>
                {t.name}
                <small>
                  {!t.schedule || (t.noSchedule && !t.schedule.length) ? "Нет графика" : (t.leadName ?? "Без тимлида")}
                </small>
              </span>
            </button>
            {/* A column a block, each as wide as its part of the day: together they are the whole of it. */}
            <div className="scheduleTrack" style={{ gridTemplateColumns: blocks(t, date).map((b) => `minmax(0,${b.to - b.from}fr)`).join(" ") }}>
              {!t.schedule || (t.noSchedule && !t.schedule.length) ? (
                <button className="shiftBlock rNoSchedule" onClick={() => setDetail(t)}>
                  Нет графика
                </button>
              ) : (
                blocks(t, date).map((b) => {
                  const name = b.members.map((m) => m.name).join(" + "),
                    active = now && b.from <= position && b.to > position,
                    past = now && b.to <= position;
                  const working = active && b.members.some((n) => t.onShift.some((v) => v.userId === n.userId));
                  const miss = active && b.members.some((n) => t.absent.some((v) => v.userId === n.userId));
                  const label = (name || "Нет чаттера") + " · " + HMS(b.from) + "–" + HMS(b.to);
                  return (
                    <button
                      key={b.from}
                      aria-label={t.name + " · " + label}
                      title={label}
                      onClick={() => {
                        const worker = active && t.onShift.find((v) => v.userId === b.members[0]?.userId);
                        if (worker && b.members.length === 1)
                          navigate(shiftPath(worker.userId, worker.startedAt), { state });
                        else if (b.members.length === 1) goToPerson(b.members[0]!.userId);
                        else setDetail(t);
                      }}
                      className={
                        "shiftBlock " +
                        (miss ? "rMissing" : past ? "rPast" : !name ? "gapSlot" : working ? "rWorking" : "rFuture") +
                        (b.to - b.from <= 135 ? " narrow" : "")
                      }
                    >
                      {working && <i className="tone-dot" />}
                      {!name && !past && <Plus size={13} />}
                      <span>{name ? name.replace(/ \([^)]+\)/g, "") : past ? "Окно" : "Нет чаттера"}</span>
                      <span className="initial">{name ? name[0] : "·"}</span>
                    </button>
                  );
                })
              )}
              {now && <i className="nowLine" style={{ left: marker }} />}
            </div>
          </div>
        ))}
      </div>
      {now &&
        late.map((a) => (
          <button key={a.userId + a.team} className="rLate" onClick={() => goToPerson(a.userId)}>
            <Hourglass size={15} />
            <b>{a.name}</b>· {a.team} · нет активности с {a.start}
            <ChevronRight size={14} />
          </button>
        ))}
      <div className="scheduleFoot">
        <button className={slot ? "tone-accent" : "tone-good"} onClick={showGaps}>
          {slot ? (
            <>
              <CircleAlert size={16} />
              {gaps.length === 1
                ? slot.team + " · " + slot.start + "–" + slot.end + " без чаттера"
                : gaps.length + " " + ruPlural(gaps.length, "окно", "окна", "окон") + " без чаттера"}
            </>
          ) : (
            <>
              <FileCheck2 size={16} />
              {data.teams.every((t) => t.noSchedule) ? "График ещё не задан" : "На страницах с графиком всё закрыто"}
            </>
          )}
        </button>
        <All to="/shifts/schedule">Весь график</All>
      </div>
      {detail && (
        <Modal title={detail.name + " · " + day(date)} onClose={() => setDetail(null)} actions={<LinkButton to="/shifts/schedule">Открыть график</LinkButton>}>
          <div>
            {detail.schedule
              ?.filter((s) => s.day === date)
              .map((s) => (
                <IconRow
                  key={s.userId + ":" + s.start}
                  icon={Users}
                  title={s.name}
                  sub={s.start + "–" + s.end + " МСК"}
                  onClick={() => goToPerson(s.userId)}
                />
              ))}
          </div>
          {detail.noSchedule ? (
            <p>Постоянный график не задан.</p>
          ) : (
            detail.gaps
              .filter((g) => g.day === date)
              .map((g) => (
                <p key={g.start}>
                  {g.start}–{g.end} · Без чаттера
                </p>
              ))
          )}
        </Modal>
      )}
    </Card>
  );
}
function Overview({
  data,
  current,
  inbox,
  showGaps,
}: {
  data: Board;
  current: Map<number, JournalShift>;
  inbox: InboxData;
  showGaps: () => void;
}) {
  const go = useNavigate();
  const state = useBackState("Сегодня");
  const shifts = [...new Map(data.teams.flatMap((t) => t.onShift).map((s) => [s.userId, s])).values()];
  const gaps = gapsOf(data);
  const mini = [
    {
      title: "Окна",
      num: gaps.length,
      tone: "warn",
      help: "Окна в графике на три дня",
      run: showGaps,
    },
    {
      title: "Отчёты",
      num: inbox.list.data ? inbox.matters.filter(({ matter }) => waitingGroupOf(matter.kind) === "reports").length : "—",
      tone: "blue",
      help: "Проверить отчёты",
      run: () => go("/waiting#reports"),
    },
    {
      title: "На разбор",
      num: data.reviews.length,
      tone: "purple",
      help: "Разобрать вчерашние смены",
      run: () => document.getElementById("home-reviews")?.scrollIntoView({ block: "start" }),
    },
  ];
  return (
    <Card
      className="rOwnerPulse"
      title={<span className="flex items-center gap-2">На смене <Badge tone="success">{shifts.length}</Badge></span>}
      actions={<All to="/team">Состав</All>}
    >
      <div className="rLiveRows">
        {shifts.map((s) => {
          const row = current.get(s.userId),
            t = row?.quality;
          return (
            <button className="rLiveRow" key={s.userId} {...reviewAhead(s.userId, s.startedAt, true)} onClick={() => go(shiftPath(s.userId, s.startedAt), { state })}>
              <div>
                <b>{s.name}</b>
                <small>
                  {formatTimeOfDay(s.startedAt)}–сейчас{row?.pause && " · " + row.pause}
                </small>
                <ChevronRight size={15} />
              </div>
              <div>
                {row?.paceSeries && <Spark values={row.paceSeries} ink="var(--ui-series-1)" />}
                <span>
                  <b>{row?.pace != null ? fmt(row.pace, 1) : "—"}</b>
                  <small>ср. за 10 мин</small>
                </span>
                <span>
                  <b>{secs(t?.replyMedianSeconds)}</b>
                  <small>медиана</small>
                </span>
                <span>
                  <b>{t?.unansweredAtEnd ?? "—"}</b>
                  <small>ждут</small>
                </span>
              </div>
            </button>
          );
        })}
        {!shifts.length && <Nothing title="Нет активных смен" />}
      </div>
      <div className="rMiniStats">
        {mini.map((v) => (
          <button key={v.title} title={v.help} onClick={v.run}>
            <b className={"tone-" + v.tone}>{v.num}</b>
            <small>{v.title}</small>
          </button>
        ))}
      </div>
    </Card>
  );
}
const groupIcon: Record<string, [LucideIcon, Tone]> = {
  questions: [CircleDollarSign, "blue"],
  reports: [FileCheck2, "purple"],
  held: [Send, "warn"],
  customs: [Package, "purple"],
  asks: [MessageCircle, "blue"],
};

function Queue({ inbox }: { inbox: InboxData }) {
  const { list, matters, now } = inbox;
  const [picked, select] = useState("all");
  const tasks = matters.map(({ matter, since }) => ({ matter, since, group: waitingGroupOf(matter.kind) }));
  const groups = WAITING_GROUPS.filter((g) => tasks.some((task) => task.group === g.id));
  const group = groups.some((g) => g.id === picked) ? picked : "all";
  const all = "/waiting" + (group === "all" ? "" : "#" + group);
  const rows = group === "all" ? tasks : tasks.filter((t) => t.group === group);
  return (
    <Card
      className="rQueue"
      title={<span className="flex items-center gap-2">Ждут вас <Badge>{list.data ? tasks.length : "—"}</Badge></span>}
      actions={<All to={all}>Все задачи</All>}
    >
      <Tabs
        label="Какие задачи"
        items={[{ id: "all", title: "Все" }, ...groups].map(({ id, title }) => ({
          label: ({ questions: "Продажи", reports: "Отчёты", held: "Отправки" } as Record<string, string>)[id] ?? title,
          current: id === group,
          onSelect: () => select(id),
        }))}
      />
      {list.isPending && <Skeleton height={168} />}
      {list.isError && !list.data && (
        <Button size="sm" variant="ghost" icon={RotateCw} onClick={() => void list.refetch()}>Загрузить задачи ещё раз</Button>
      )}
      {rows.slice(0, WB_TEAM_LINKS.matters).map(({ matter: t, since, group: key }) => {
        const [Icon, tone] = groupIcon[key] ?? [Inbox, "accent"];
        const claim = t.kind === WB_CLAIM_KIND && typeof t.evidence.claimId === "number" ? t.evidence.claimId : null;
        const title = groups.find((g) => g.id === key)?.title;
        return (
          <div key={t.id} className="wb-row taskrow">
            <IconTile icon={Icon} tone={tone} small />
            <span className="wb-row__words">
              <b>{titleLink(t.link ?? "/workboard/waiting#" + key, t.title)}</b>
              <small>{[title, ...t.pageLabels, day(since)].filter(Boolean).join(" · ")}</small>
            </span>
            {claim !== null && (
              <span className="wb-native">
                <ClaimAnswer claimId={claim} />
              </span>
            )}
            <span className={"wb-row__aside" + (waitingToneOf(t.kind) ? " taskrow--late" : "")}>{waitedFor(since, now)}</span>
            <ChevronRight className="wb-row__go" size={16} />
          </div>
        );
      })}
      {list.data && !rows.length && <Nothing title="Здесь всё готово" />}
      {rows.length > WB_TEAM_LINKS.matters && (
        <Link className="rQueueRest" to={all}>
          Ещё {rows.length - WB_TEAM_LINKS.matters}
          <ArrowRight size={14} />
        </Link>
      )}
    </Card>
  );
}

const LIVE_ORDERS: readonly CustomOrderState[] = ["recorded", "paid", "checked", "at_model", "partly", "shot", "revision", "refused"];

/**
 * The board's three numbers (customs facts spec §13), each with its orders: in work (every live order), burning (Hub's
 * `burning` — a given order something still stands against too), shot and not given to the fan yet.
 */
function boardNumbers(orders: readonly CustomBoardOrder[]) {
  const live = orders.filter((order) => LIVE_ORDERS.includes(order.state));
  return {
    live,
    burning: orders.filter((order) => order.burning),
    shotNotGiven: live.filter((order) => order.facts.shot.value === "yes" && order.facts.given.value !== "yes"),
  };
}

function OrderStats() {
  const go = useNavigate();
  const board = useCustomBoard();
  const [show, pick] = useState<number | null>(null);
  const numbers = boardNumbers(board.data?.orders ?? []);
  const rows = [
    ["В работе", numbers.live, "blue"],
    ["К выдаче", numbers.shotNotGiven, "purple"],
    ["Горят", numbers.burning, "warn"],
  ] as const;
  const selected = show === null ? null : rows[show];
  return (
    <Card title="Кастомы" actions={<All to="/customs">К заказам</All>}>
      <div className="orderCounts">
        {rows.map(([label, items, tone], index) => (
          <button key={label} onClick={() => pick(index)} disabled={!board.data}>
            <strong className={"tone-" + tone}>{board.data ? items.length : "—"}</strong>
            <small>{label}</small>
          </button>
        ))}
      </div>
      {selected && (
        <Modal title={"Кастомы · " + selected[0]} onClose={() => pick(null)} actions={<LinkButton to="/customs">К заказам</LinkButton>}>
          <div>
            {selected[1].map((order) => (
              <IconRow
                key={order.code}
                title={order.code}
                sub={order.pageLabel}
                icon={Package}
                onClick={() => {
                  prepareOrder(order.code);
                  void go(orderPath(order.code));
                }}
              />
            ))}
            {!selected[1].length && <Nothing title="Таких заказов сейчас нет" />}
          </div>
        </Modal>
      )}
    </Card>
  );
}
function ReviewQueue({ data, journal }: { data: Board; journal: Map<string, JournalShift> }) {
  const go = useNavigate();
  const state = useBackState("Сегодня");
  return (
    <>
      {data.reviews.map((x) => {
        const s = journal.get(`${x.userId}:${x.startedAt}`),
          p = s?.quality;
        return (
          <button
            className="wb-row rReviewRow"
            key={x.startedAt + x.userId}
            {...reviewAhead(x.userId, x.startedAt, false)}
            onClick={() => go(shiftPath(x.userId, x.startedAt), { state })}
          >
            <Avatar name={x.name} tinted aria-hidden />
            <span className="wb-row__words">
              <b>{x.name}</b>
              <small>
                {formatTimeOfDay(x.startedAt)}–{formatTimeOfDay(x.endedAt)} · {formatDuration(x.workedMinutes)} · {x.pages.join(", ")}
              </small>
            </span>
            {s?.paceSeries && <Spark values={s.paceSeries} ink="var(--ui-series-1)" />}
            {p && (
              <span className="rArrive">
                <b>{secs(p.replyMedianSeconds)}</b>
                <small>Медиана</small>
              </span>
            )}
            <span className="rArrive">
              <b>{money(s?.salesNetMills)}</b>
              <small>Продажи</small>
            </span>
            <ChevronRight size={16} className="wb-row__go" />
          </button>
        );
      })}
      {!data.reviews.length && <Nothing title="Вчерашние смены разобраны" />}
    </>
  );
}

/** Its reads go at once, beside `workboardToday`: until the teams come (`team`, `now`), its place is kept. */
export default function Owner({ team: data, now }: { team: Board | undefined; now: string | undefined }) {
  const go = useNavigate();
  const { isOwner } = useMe();
  const inbox = useMyMatters(isOwner);
  const newcomers = useNewcomers();
  const [gaps, setGaps] = useState(false);
  // Live and yesterday stay on Moscow time when the sales table is looking at a different week.
  // On first load all three panels subscribe to the very same sales and numbers queries.
  const to = moscowDayOf(now ?? new Date().toISOString());
  const from = addDays(to, -6);
  const period = resolvePeriod({ kind: "range", from, to }, to);
  const window = shiftsWindow(period);
  const { sales, numbers } = useShiftsPeriod({ window, period, page: null, current: true });
  const { current, journal } = useMemo(() => {
    const current = new Map<number, JournalShift>();
    const journal = new Map<string, JournalShift>();
    if (sales.data) {
      for (const row of journalOf(sales.data, numbers.data)) {
        if (row.ongoing && !current.has(row.userId)) current.set(row.userId, row);
        journal.set(row.key, row);
      }
    }
    return { current, journal };
  }, [sales.data, numbers.data]);
  const reports = useTeamShiftReports({ window, person: null, page: null, only: "totals" });
  const totals = reports.data?.totals;
  const week = "?from=" + from + "&to=" + to;
  if (data === undefined || now === undefined) return <Skeleton height={352} radius={16} />;
  const no = data.teams.filter((t) => !t.leadName);
  const hours = gapsOf(data);
  return (
    <div className="wb-studio">
      <div className="wb-home-grid ownergrid" id="home-schedule">
        <ScheduleBoard data={data} at={now} showGaps={() => setGaps(true)} />
        <Overview data={data} current={current} inbox={inbox} showGaps={() => setGaps(true)} />
        <Queue inbox={inbox} />
        <div className="ownerRail">
          <OrderStats />
          <Card title="Команда" actions={<All to="/team">Состав</All>}>
            <IconRow
              icon={Flag}
              tone="warn"
              small
              title={no.length ? "Без тимлида" : "Тимлиды назначены"}
              sub={no.map((t) => t.name).join(", ") || "Все команды"}
              onClick={() => go("/team")}
            />
            <IconRow
              icon={UserRoundPlus}
              tone="blue"
              small
              title="Новички"
              sub={
                !newcomers.data
                  ? "Открыть список"
                  : newcomers.data.newcomers.map((p) => p.name + (p.start?.stuck ? " · задержка" : "")).join(", ") ||
                    "Сейчас новичков нет"
              }
              onClick={() => go("/team/newcomers")}
            />
          </Card>
          <Card title="Смены за неделю" actions={<All to={"/shifts/reports" + week}>Отчёты</All>}>
            <IconRow
              icon={FileCheck2}
              tone="good"
              small
              title={totals ? totals.handedIn + " из " + totals.expected + " сданы" : "Отчёты за 7 дней"}
              sub="Без текущих смен"
              onClick={() => go("/shifts/reports" + week)}
            />
          </Card>
        </div>
        <Card
          className="rYReview"
          id="home-reviews"
          title={<span className="flex items-center gap-2">Разобрать за вчера <Badge>{data.reviews.length}</Badge></span>}
          actions={<All to={"/shifts" + week}>Все смены</All>}
        >
          <ReviewQueue data={data} journal={journal} />
        </Card>
        <Card className="rWorkQuick" title="Сравнить смены">
          <IconRow
            icon={Activity}
            tone="accent"
            title="По дням"
            sub="Темп, медиана и продажи каждого чаттера"
            onClick={() => go("/shifts" + week)}
          />
          <IconRow
            icon={CalendarDays}
            tone="purple"
            title="График на неделю"
            sub="Все команды и свободные окна"
            onClick={() => go("/shifts/schedule")}
          />
        </Card>
      </div>
      {gaps && (
        <Modal title="Окна на ближайшие 72 часа" onClose={() => setGaps(false)} actions={<LinkButton to="/shifts/schedule">К графику</LinkButton>}>
          <div>
            {hours.map((g) => (
              <IconRow
                key={g.team + g.day + g.start}
                icon={CalendarDays}
                tone="warn"
                title={g.team}
                sub={day(g.day, true) + " · " + g.start + "–" + g.end + " МСК"}
                onClick={() => go("/shifts/schedule")}
              />
            ))}
            {!hours.length && (
              <EmptyState compact icon={CircleCheckBig} title="Свободных окон не найдено">Учитываются команды с постоянным графиком.</EmptyState>
            )}
          </div>
        </Modal>
      )}
    </div>
  );
}
