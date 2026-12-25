import { useMemo, useState } from "react";
import { useNavigate } from "react-router";
import {
  Activity,
  ArrowRight,
  CalendarDays,
  ChevronRight,
  CircleAlert,
  CircleDollarSign,
  FileCheck2,
  Flag,
  Hourglass,
  Inbox,
  MessageCircle,
  Package,
  Plus,
  Send,
  UserRoundPlus,
  Users,
  type LucideIcon,
} from "lucide-react";
import {
  WAITING_GROUPS, waitingGroupOf, waitingToneOf, type CustomBoardOrder, type CustomOrderState, type WorkboardTodayResponse,
} from "@agency_hub_core/contracts";
import { Modal, Skeleton } from "@agency_hub_core/ui";
import { resolvePeriod } from "@agency_hub_core/ui/period";
import { waitedFor } from "@agency_hub_core/ui/waiting/kinds";
import { formatDuration, formatTimeOfDay } from "@agency_hub_core/look/format";
import { addDays, moscowDayOf } from "@agency_hub_core/look/moscow";
import { ruPlural } from "@agency_hub_core/look/plural";
import { personPath, shiftPath, useBackState } from "@/shared/links";
import { useMe } from "@/shared/useMe";
import { All, Badge, Empty, Glyph, Head, Jump, Seg, Tabs, type Tone } from "@/shared/ui/ui";
import { day, fmt, HMS, money, secs } from "@/shared/format";
import { Spark } from "@/shared/ui/Spark";
import { useCustomBoard } from "@/shared/customBoard";
import { useNewcomers } from "@/shared/useNewcomers";
import { CLAIM_KIND, ClaimAnswer, useMyMatters } from "@/shared/waiting/MyMatters";
import { titleLink } from "@/shared/waiting/links";
import { useTeamShiftReports } from "@/shared/shifts/teamReports";
import { journalOf, useShiftsPeriod, type JournalShift } from "@/shared/shifts/teamShifts";
import { shiftsWindow } from "@/shared/shiftsWindow";
import "./owner.css";

type Board = NonNullable<WorkboardTodayResponse["team"]>;
type Team = Board["teams"][number];
type InboxData = ReturnType<typeof useMyMatters>;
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
    <section className="card schedule rSchedule">
      <Head
        title="Смены команды"
        extra={
          <Seg<number>
            value={d}
            label="День графика"
            opts={Array.from(
              { length: 3 },
              (_, n) => [n, n === 0 ? "Сегодня" : n === 1 ? "Завтра" : day(addDays(dateNow, n))] as const,
            )}
            onChange={setDay}
          />
        }
      />
      <div className="calendar">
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
              <span className={"pageAvatar " + ["peach", "blue", "purple"][i % 3]}>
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
            <div className="track" style={{ gridTemplateColumns: blocks(t, date).map((b) => `minmax(0,${b.to - b.from}fr)`).join(" ") }}>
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
                        (miss ? "rMissing" : past ? "past" : !name ? "gapSlot" : working ? "working" : "future") +
                        (b.to - b.from <= 135 ? " narrow" : "")
                      }
                    >
                      {working && <i className="dot" />}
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
        <button className={slot ? "attention" : "covered"} onClick={showGaps}>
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
        <All onClick={() => navigate("/shifts/schedule")}>Весь график</All>
      </div>
      {detail && (
        <Modal title={detail.name + " · " + day(date)} onClose={() => setDetail(null)}>
          <div className="wb-studio">
            <div className="rStack">
              {detail.schedule
                ?.filter((s) => s.day === date)
                .map((s) => (
                  <Jump
                    key={s.userId + ":" + s.start}
                    icon={Users}
                    title={s.name}
                    sub={s.start + "–" + s.end + " МСК"}
                    onClick={() => goToPerson(s.userId)}
                  />
                ))}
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
              <All onClick={() => navigate("/shifts/schedule")}>Открыть график</All>
            </div>
          </div>
        </Modal>
      )}
    </section>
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
      tone: "amber",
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
    <section className="card overview rOwnerPulse">
      <Head
        title="На смене"
        after={
          <Badge tone="mint" dot>
            {shifts.length}
          </Badge>
        }
        extra={<All onClick={() => go("/team")}>Состав</All>}
      />
      <div className="rLiveRows">
        {shifts.map((s) => {
          const row = current.get(s.userId),
            t = row?.quality;
          return (
            <button className="rLiveRow" key={s.userId} onClick={() => go(shiftPath(s.userId, s.startedAt), { state })}>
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
        {!shifts.length && <Empty title="Нет активных смен" />}
      </div>
      <div className="rMiniStats">
        {mini.map((v) => (
          <button key={v.title} title={v.help} onClick={v.run}>
            <b className={v.tone}>{v.num}</b>
            <small>{v.title}</small>
          </button>
        ))}
      </div>
    </section>
  );
}
const groupIcon: Record<string, [LucideIcon, Tone]> = {
  questions: [CircleDollarSign, "blue"],
  reports: [FileCheck2, "purple"],
  held: [Send, "amber"],
  customs: [Package, "purple"],
  asks: [MessageCircle, "blue"],
};

function Queue({ inbox }: { inbox: InboxData }) {
  const { list, matters, now } = inbox;
  const [picked, select] = useState("all");
  const go = useNavigate();
  const tasks = matters.map(({ matter, since }) => ({ matter, since, group: waitingGroupOf(matter.kind) }));
  const groups = WAITING_GROUPS.filter((g) => tasks.some((task) => task.group === g.id));
  const group = groups.some((g) => g.id === picked) ? picked : "all";
  const all = () => go("/waiting" + (group === "all" ? "" : "#" + group));
  const rows = group === "all" ? tasks : tasks.filter((t) => t.group === group);
  return (
    <section className="card rQueue queue">
      <Head
        title="Ждут вас"
        after={<span className="count">{list.data ? tasks.length : "—"}</span>}
        extra={<All onClick={() => all()}>Все задачи</All>}
      />
      <Tabs
        items={[
          ["all", "Все"],
          ...groups.map(
            (g) =>
              [
                g.id,
                ({ questions: "Продажи", reports: "Отчёты", held: "Отправки" } as Record<string, string>)[g.id] ?? g.title,
              ] as const,
          ),
        ]}
        active={group}
        onChange={select}
      />
      {list.isPending && <Skeleton height={168} />}
      {list.isError && !list.data && (
        <button className="all" onClick={() => void list.refetch()}>
          Загрузить задачи ещё раз
        </button>
      )}
      {rows.slice(0, 5).map(({ matter: t, since, group: key }) => {
        const [Icon, tone] = groupIcon[key] ?? [Inbox, "peach"];
        const claim = t.kind === CLAIM_KIND && typeof t.evidence.claimId === "number" ? t.evidence.claimId : null;
        const title = groups.find((g) => g.id === key)?.title;
        return (
          <div key={t.id} className="listrow taskrow">
            <Glyph icon={Icon} tone={tone} small />
            <span className="itemtitle">
              <b>{titleLink(t.link ?? "/workboard/waiting#" + key, t.title)}</b>
              <small>{[title, ...t.pageLabels, day(since)].filter(Boolean).join(" · ")}</small>
            </span>
            {claim !== null && (
              <span className="wb-native">
                <ClaimAnswer claimId={claim} />
              </span>
            )}
            <span className={"when " + (waitingToneOf(t.kind) ? "peach" : "")}>{waitedFor(since, now)}</span>
            <ChevronRight className="chev" size={16} />
          </div>
        );
      })}
      {list.data && !rows.length && <Empty title="Здесь всё готово" />}
      {rows.length > 5 && (
        <button className="remaining" onClick={() => all()}>
          Ещё {rows.length - 5}
          <ArrowRight size={14} />
        </button>
      )}
    </section>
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
    ["Горят", numbers.burning, "amber"],
  ] as const;
  const selected = show === null ? null : rows[show];
  return (
    <section className="card ordersMini">
      <Head title="Кастомы" extra={<All onClick={() => go("/customs")}>К заказам</All>} />
      <div className="orderCounts">
        {rows.map(([label, items, tone], index) => (
          <button key={label} onClick={() => pick(index)} disabled={!board.data}>
            <strong className={tone}>{board.data ? items.length : "—"}</strong>
            <small>{label}</small>
          </button>
        ))}
      </div>
      {selected && (
        <Modal title={"Кастомы · " + selected[0]} onClose={() => pick(null)}>
          <div className="wb-studio">
            {selected[1].map((order) => (
              <Jump
                key={order.code}
                title={order.code}
                sub={order.pageLabel}
                icon={Package}
                onClick={() => go("/customs/" + order.code)}
              />
            ))}
            {!selected[1].length && <Empty title="Таких заказов сейчас нет" />}
            <All onClick={() => go("/customs")}>К заказам</All>
          </div>
        </Modal>
      )}
    </section>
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
            className="listrow rReviewRow"
            key={x.startedAt + x.userId}
            onClick={() => go(shiftPath(x.userId, x.startedAt), { state })}
          >
            <span className="avatar blue">{x.name.slice(0, 1)}</span>
            <span className="itemtitle">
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
            <ChevronRight size={16} className="chev" />
          </button>
        );
      })}
      {!data.reviews.length && <Empty title="Вчерашние смены разобраны" />}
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
  const openReports = () => go("/shifts/reports?from=" + from + "&to=" + to);
  if (data === undefined || now === undefined) return <Skeleton height={352} radius={16} />;
  const no = data.teams.filter((t) => !t.leadName);
  const hours = gapsOf(data);
  return (
    <div className="wb-studio">
      <div className="homegrid ownergrid" id="home-schedule">
        <ScheduleBoard data={data} at={now} showGaps={() => setGaps(true)} />
        <Overview data={data} current={current} inbox={inbox} showGaps={() => setGaps(true)} />
        <Queue inbox={inbox} />
        <div className="ownerRail">
          <OrderStats />
          <section className="card leads">
            <Head title="Команда" extra={<All onClick={() => go("/team")}>Состав</All>} />
            <Jump
              icon={Flag}
              tone="amber"
              small
              title={no.length ? "Без тимлида" : "Тимлиды назначены"}
              sub={no.map((t) => t.name).join(", ") || "Все команды"}
              onClick={() => go("/team")}
            />
            <Jump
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
          </section>
          <section className="card">
            <Head title="Смены за неделю" extra={<All onClick={openReports}>Отчёты</All>} />
            <Jump
              icon={FileCheck2}
              tone="mint"
              small
              title={totals ? totals.handedIn + " из " + totals.expected + " сданы" : "Отчёты за 7 дней"}
              sub="Без текущих смен"
              onClick={openReports}
            />
          </section>
        </div>
        <section className="card rYReview" id="home-reviews">
          <Head
            title="Разобрать за вчера"
            after={<Badge>{data.reviews.length}</Badge>}
            extra={<All onClick={() => go("/shifts?from=" + from + "&to=" + to)}>Все смены</All>}
          />
          <ReviewQueue data={data} journal={journal} />
        </section>
        <section className="card rWorkQuick">
          <Head title="Сравнить смены" />
          <Jump
            icon={Activity}
            tone="peach"
            title="По дням"
            sub="Темп, медиана и продажи каждого чаттера"
            onClick={() => go("/shifts?from=" + from + "&to=" + to)}
          />
          <Jump
            icon={CalendarDays}
            tone="purple"
            title="График на неделю"
            sub="Все команды и свободные окна"
            onClick={() => go("/shifts/schedule")}
          />
        </section>
      </div>
      {gaps && (
        <Modal title="Окна на ближайшие 72 часа" onClose={() => setGaps(false)}>
          <div className="wb-studio">
            {hours.map((g) => (
              <Jump
                key={g.team + g.day + g.start}
                icon={CalendarDays}
                tone="amber"
                title={g.team}
                sub={day(g.day, true) + " · " + g.start + "–" + g.end + " МСК"}
                onClick={() => go("/shifts/schedule")}
              />
            ))}
            {!hours.length && <Empty title="Свободных окон не найдено" text="Учитываются команды с постоянным графиком." />}
            <All onClick={() => go("/shifts/schedule")}>К графику</All>
          </div>
        </Modal>
      )}
    </div>
  );
}
