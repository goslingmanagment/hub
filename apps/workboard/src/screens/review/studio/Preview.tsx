import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useLocation, useSearchParams } from "react-router";
import { Activity, ChevronDown, ChevronUp, Inbox, Menu, MessageCircle, Search, Sparkles, Timer, TrendingUp, X } from "lucide-react";
import {
  shiftReviewSummary,
  type ShiftReviewChatLine,
  type ShiftReviewMatch,
  type TeamShiftReviewResponse,
  type TeamShiftReviewSummaryResponse,
} from "@agency_hub_core/contracts";
import { Skeleton } from "@agency_hub_core/ui";
import { usePeopleIndex } from "@/shared/people";
import type { BackTarget } from "@/shared/links";
import { useMe } from "@/shared/useMe";
import { atSecond, clock, day, exactTime, fmt, money, plural } from "@/studio/format";
import { Tabs } from "@/studio/ui";
import { reviewChatQuery, reviewSearchQuery, shiftOf } from "../data";
import { alias, tabFrom } from "./conversation";
import { ReviewHeader, ShiftReport } from "./Header";
import { figuresOf, utteranceOf } from "./project";
import { hourly, inShift, MetricCell, ShiftSales } from "./Sections";
import { fallback, Marks, origin, sender } from "./Transcript";
import type { Shift, Tab } from "./types";
import "./review.css";
import "./desk.css";
import "./studio.css";

type Props = {
  summary: TeamShiftReviewSummaryResponse;
  /** The whole review, once it is there and the reader is held here: the summary is then cut from it, as fresh as it is. */
  review: TeamShiftReviewResponse | undefined;
  userId: number;
  at: string;
  back: BackTarget;
  /** The reader is typing or searching: the whole review waits, so nothing is lost under their hands. */
  hold: (held: boolean) => void;
  /** The whole review did not come. */
  failed: boolean;
  retry: () => void;
};

/**
 * «Разбор смены» before its conversations are there: the shift's numbers, sales, report and chats of the summary, and a
 * conversation read when it is opened. Everything chosen is in the address, where the whole review takes it from.
 */
export default function ReviewPreview({ summary, review, userId, at, back, hold, failed, retry }: Props) {
  const data = useMemo(() => (review ? shiftReviewSummary(review) : summary), [review, summary]);
  const shift = useMemo(() => shiftOf(data), [data]);
  const me = useMe();
  const people = usePeopleIndex();
  const own = me.user?.id === shift.userId;
  const name = people.nameOf(shift.userId, shift.username);
  const s = useMemo(() => figuresOf(data, shift, name), [data, shift, name]);
  const [query, writeQuery] = useSearchParams();
  const location = useLocation();
  const [notes, setNotes] = useState(false);
  const [words, setWords] = useState(() => query.get("q") ?? "");
  const tab = tabFrom(query);
  const held = notes || tab === "report" || (tab === "chats" && words.trim() !== "");
  useEffect(() => hold(held), [hold, held]);
  useEffect(() => () => hold(false), [hold]);
  useEffect(() => {
    document.title = name + " · " + day(s.reportDate) + " — Разбор смены — Workboard";
  }, [name, s.reportDate]);
  const go = (change: Record<string, string | null>) => {
    const next = new URLSearchParams(query);
    for (const [key, value] of Object.entries(change)) {
      if (value === null) next.delete(key);
      else next.set(key, value);
    }
    writeQuery(next, { replace: true, preventScrollReset: true, state: location.state as unknown });
  };
  const move = (to: Tab) => go({ review: to });
  const open = (chat: string, msg: string | null) => go({ review: "chats", chat, msg });
  const known = useMemo(() => new Set(data.chats.map((chat) => chat.key)), [data.chats]);
  return (
    <div className="wb-content wb-studio review-workspace">
      <div className="rReview" aria-busy={!failed && !review}>
        <ReviewHeader shift={shift} s={s} own={own} back={back} notes={notes} setNotes={setNotes} report={() => move("report")} />
        <div className="review-toolbar">
          <Tabs<Tab>
            label="Раздел смены"
            active={tab}
            onChange={move}
            items={[
              ["pulse", "Обзор"],
              ["chats", <>Переписки<span className="cNum">{data.chats.length}</span></>],
              ["quality", "Качество"],
              ["sales", "Продажи · " + s.sales.length],
              ["report", "Отчёт"],
            ]}
          />
        </div>
        {failed && !review && (
          <button className="all" onClick={retry}>
            График и подробный разбор не загрузились. Повторить
          </button>
        )}
        {tab === "pulse" && (
          <>
            <Figures data={data} s={s} go={move} />
            {!failed && <Skeleton height={310} radius={16} width="100%" />}
          </>
        )}
        {tab === "quality" && !failed && (
          <div className="rTwin">
            <Skeleton height={310} radius={16} width="100%" />
            <Skeleton height={310} radius={16} width="100%" />
          </div>
        )}
        {tab === "chats" && (
          <Chats data={data} s={s} userId={userId} at={at} chat={query.get("chat")} msg={query.get("msg")}
            words={words} setWords={setWords} open={open} close={() => go({ chat: null, msg: null })} />
        )}
        {tab === "sales" && (
          <ShiftSales
            s={s}
            chatOf={(sale) => sale.chatKey !== null && known.has(sale.chatKey) && inShift(sale.at, s)}
            find={(sale) => open(sale.chatKey!, null)}
            description={<Skeleton height={120} radius={8} width="100%" />}
          />
        )}
        {tab === "report" && <ShiftReport shift={shift} s={s} notes={!notes} sales={() => move("sales")} />}
      </div>
    </div>
  );
}

/** The overview's four numbers, in their places: the pace and the lines, counted minute by minute, come with the whole review. */
function Figures({ data, s, go }: { data: TeamShiftReviewSummaryResponse; s: Shift; go: (tab: Tab) => void }) {
  const { totals } = data;
  return (
    <div className="card rStrip">
      <MetricCell icon={Activity} label="Темп за 10 мин" value="…"
        caption={fmt(totals.messages) + " " + plural(totals.messages, "личное сообщение", "личных сообщения", "личных сообщений")}
        series={[]} k="pace" now={null} before={null} ink="var(--plot)" onClick={() => go("chats")} />
      <MetricCell icon={Timer} label="Медиана ответа" value={exactTime(totals.replyMedianSeconds)}
        caption={fmt(totals.replies) + " " + plural(totals.replies, "ответ", "ответа", "ответов")}
        series={[]} k="reply" now={totals.replyMedianSeconds} before={null} ink="var(--purple)" onClick={() => go("quality")} />
      <MetricCell icon={MessageCircle} label={s.ongoing ? "Сейчас ждут" : "Без ответа к концу"} value={fmt(totals.unanswered)}
        caption={fmt(data.chats.length) + " " + plural(data.chats.length, "чат", "чата", "чатов") + " в смене"}
        series={[]} k="waiting" now={totals.unanswered} before={null} ink="var(--mint)" onClick={() => go("chats")} />
      <MetricCell icon={TrendingUp} label="Продажи в час" value={money(hourly(s))} caption={money(s.salesNetMills) + " за смену"}
        k="hour" now={hourly(s)} before={null} ink="var(--amber)" onClick={() => go("sales")} />
    </div>
  );
}

/** Conversations first, then the fans who only wrote, then those only written to. */
const weight = (chat: ShiftReviewChatLine) => (chat.mine > 0 && chat.fan > 0 ? 3 : chat.fan > 0 ? 2 : chat.mine > 0 ? 1 : 0);

const labelOf = (chat: ShiftReviewChatLine, ix: number) => chat.fanDisplayName || chat.fanUsername || alias(ix + 1);

/** A word is looked for when the typing pauses. */
function useSettled(value: string): string {
  const [settled, settle] = useState(value);
  useEffect(() => {
    const id = window.setTimeout(() => settle(value), value === "" ? 0 : 250);
    return () => window.clearTimeout(id);
  }, [value]);
  return settled;
}

function Chats({ data, s, userId, at, chat, msg, words, setWords, open, close }: {
  data: TeamShiftReviewSummaryResponse;
  s: Shift;
  userId: number;
  at: string;
  chat: string | null;
  msg: string | null;
  words: string;
  setWords: (words: string) => void;
  open: (chat: string, msg: string | null) => void;
  close: () => void;
}) {
  const rows = useMemo(
    () => data.chats.map((line, ix) => ({ line, name: labelOf(line, ix), ix })).sort((a, b) => weight(b.line) - weight(a.line) || a.ix - b.ix),
    [data.chats],
  );
  const byKey = useMemo(() => new Map(rows.map((row) => [row.line.key, row])), [rows]);
  const typed = words.trim();
  const q = useSettled(typed).slice(0, 200);
  const search = useQuery(reviewSearchQuery(userId, at, q));
  const found = typed !== "" && q === typed.slice(0, 200) ? search.data : undefined;
  const chosen = chat === null ? undefined : byKey.get(chat);
  const hits = found ? found.chats.length + found.found.length : 0;
  const all = found ? found.chatsTotal + found.total : 0;
  return (
    <section className={"card cDesk" + (chosen ? " cReading" : "")} aria-label="Переписки смены">
      <div className="cLayout">
        <aside className="cRoster" aria-label="Список диалогов">
          <div className="cRosterTools">
            <label className="cSearch">
              <Search size={15} />
              <input aria-label="Найти сообщение" placeholder="Фан или слова" value={words} maxLength={200}
                autoComplete="off" autoCapitalize="off" spellCheck={false}
                onChange={(event) => setWords(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key !== "Escape") return;
                  event.preventDefault();
                  setWords("");
                }} />
              {words !== "" && (
                <button type="button" aria-label="Очистить поиск" onClick={() => setWords("")}>
                  <X size={13} />
                </button>
              )}
            </label>
          </div>
          <div className="cListContext">
            <span role="status">
              {typed === "" ? "Все чаты · " + rows.length
                : search.isError ? "Поиск не ответил"
                  : !found ? "Ищем…"
                    : hits < all ? `Найдено ${all}, показаны ${hits}` : "Найдено · " + all}
            </span>
            {typed !== "" && search.isError && <button onClick={() => void search.refetch()}>Повторить</button>}
          </div>
          <div className="cThreadList" aria-label="Чаты смены">
            {typed === "" ? rows.map(({ line, name }) => (
              <Entry key={line.key} active={line.key === chat} onOpen={() => open(line.key, null)} name={name} page={line.pageLabel}
                at={line.lastAt} text={line.fan + " вх. · " + line.mine + " исх."}
                note={line.ppvBought > 0 ? "Куплено PPV · " + line.ppvBought : line.mine === 0 && line.others > 0 ? "У коллеги" : null} />
            )) : found && (
              <>
                {found.chats.map((hit) => {
                  const row = byKey.get(hit.chat);
                  return row && (
                    <Entry key={"chat-" + hit.chat} active={hit.chat === chat && msg === null} onOpen={() => open(hit.chat, null)} name={row.name}
                      page={row.line.pageLabel} at={row.line.lastAt} text={<Found text={hit.text} match={hit.match} />} note={null} />
                  );
                })}
                {found.found.map((hit) => {
                  const row = byKey.get(hit.chat);
                  return row && (
                    <Entry key={hit.chat + "-" + hit.ref} active={hit.chat === chat && hit.ref === msg} onOpen={() => open(hit.chat, hit.ref)}
                      name={row.name} page={row.line.pageLabel} at={hit.at} text={<Found text={hit.excerpt} match={hit.match} />}
                      note={hit.inShift ? null : "До смены"} />
                  );
                })}
                {hits === 0 && (
                  <div className="cNothing">
                    <Inbox />
                    <b>Совпадений нет</b>
                    <span>Поиск идёт по фанам, страницам и сообщениям этой смены.</span>
                  </div>
                )}
              </>
            )}
          </div>
        </aside>
        {chosen ? (
          <Talk key={chosen.line.key + "|" + (msg ?? "")} userId={userId} at={at} s={s} line={chosen.line} name={chosen.name} msg={msg} back={close} />
        ) : (
          <div className="cNothing cNoDialog">
            <MessageCircle />
            <strong>Выберите чат</strong>
            <span>Переписка откроется здесь.</span>
          </div>
        )}
      </div>
    </section>
  );
}

function Found({ text, match }: { text: string; match: ShiftReviewMatch }) {
  return <>{text.slice(0, match.from)}<mark>{text.slice(match.from, match.to)}</mark>{text.slice(match.to)}</>;
}

function Entry({ active, onOpen, name, page, at, text, note }: {
  active: boolean;
  onOpen: () => void;
  name: string;
  page: string;
  at: string | null;
  text: ReactNode;
  note: string | null;
}) {
  return (
    <button className="cListRow" aria-current={active ? "true" : undefined} onClick={onOpen}>
      <span className="cListText">
        <span>
          <b>{name}</b>
          <span>{page}</span>
          {at !== null && <time>{clock(at)}</time>}
        </span>
        <em>{text}</em>
        {note !== null && <small><span>{note}</span></small>}
      </span>
    </button>
  );
}

/** One conversation by runs: the rest is asked for by «Раньше» and «Дальше». */
function Talk({ userId, at, s, line, name, msg, back }: {
  userId: number;
  at: string;
  s: Shift;
  line: ShiftReviewChatLine;
  name: string;
  msg: string | null;
  back: () => void;
}) {
  const chat = useInfiniteQuery(reviewChatQuery(userId, at, line.key, msg));
  const messages = useMemo(() => (chat.data?.pages ?? []).flatMap((run) => run.chat.messages).map((message) => utteranceOf(message)), [chat.data]);
  const total = chat.data?.pages[0]?.total ?? 0;
  const box = useRef<HTMLDivElement>(null);
  const first = messages[0]?.ref;
  // What is added above pushes nothing: the distance to the end is the same after it.
  const fromEnd = useRef<number | null>(null);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || first === undefined) return;
    if (fromEnd.current !== null) {
      el.scrollTop = el.scrollHeight - fromEnd.current;
      fromEnd.current = null;
      return;
    }
    const target = el.querySelector<HTMLElement>(".cAct");
    if (target) el.scrollTop += target.getBoundingClientRect().top - el.getBoundingClientRect().top - Math.min(el.clientHeight * 0.24, 104);
  }, [first]);
  const above = () => {
    const el = box.current;
    fromEnd.current = el ? el.scrollHeight - el.scrollTop : null;
    void chat.fetchPreviousPage();
  };
  const again = () => {
    if (chat.isFetchPreviousPageError) above();
    else void (chat.isFetchNextPageError ? chat.fetchNextPage() : chat.refetch());
  };
  return (
    <section className="cDialog cMobileOpen" aria-label="Переписка">
      <header className="cDialogHead">
        <button className="cIco cMobileBack" onClick={back} aria-label="К списку чатов">
          <Menu />
        </button>
        <div className="cThreadTitle">
          <strong>{name}</strong>
          <span>{line.pageLabel} · {line.platform === "onlyfans" ? "OnlyFans" : "Fansly"}</span>
        </div>
      </header>
      <div className="cThreadStatus">
        <span>{line.fan} вх. · {line.mine} исх.{total > messages.length ? ` · показано ${messages.length} из ${total}` : ""}</span>
      </div>
      <div ref={box} className="cMessages" tabIndex={0} aria-label="Сообщения диалога" aria-busy={chat.isPending}>
        {chat.isPending && [220, 320, 180, 360].map((width) => <Skeleton key={width} width={width} height={48} radius={12} />)}
        {chat.isError && (
          <div className="cNoMessages">
            Переписка не загрузилась. <button className="cInline" onClick={again}>Повторить</button>
          </div>
        )}
        {chat.isSuccess && messages.length === 0 && <div className="cNoMessages">Сообщений за смену нет.</div>}
        {chat.hasPreviousPage && (
          <button className="cExpand" disabled={chat.isFetching} onClick={above}>
            <ChevronUp />
            {chat.isFetchingPreviousPage ? "Загружаем…" : "Раньше"}
          </button>
        )}
        {messages.map((m, ix) => {
          const prev = messages[ix - 1];
          const mine = m.side !== "fan";
          const detail = origin(m);
          return (
            <Fragment key={m.ref}>
              {!prev && m.before && <div className="cDivider">Перед сменой · {day(m.at)}</div>}
              {prev?.before && !m.before && <div className="cDivider">Начало смены · {clock(s.startedAt)}</div>}
              <article className={"cBubble" + (mine ? " cOut" : " cIn") + (m.ref === msg ? " cAct" : "")}>
                <div className="cBubbleBody">
                  <div className="cMsgHead">
                    <b>{sender(m, s)}</b>
                    {detail && detail !== sender(m, s) && (
                      <span className={m.origin === "ai" ? "cAiTag" : ""}>
                        {m.origin === "ai" && <Sparkles />}
                        {detail}
                      </span>
                    )}
                    <span className="cAt">{atSecond(m.at)}</span>
                  </div>
                  <div className="cSpeech">
                    {m.text && <span dir="auto" translate="no">{m.text}</span>}
                    <Marks m={m} />
                    {!m.text && !m.media && m.price === undefined && !m.tip && !m.deleted && <em>{fallback(m)}</em>}
                  </div>
                </div>
              </article>
            </Fragment>
          );
        })}
        {chat.hasNextPage && (
          <button className="cExpand" disabled={chat.isFetching} onClick={() => void chat.fetchNextPage()}>
            <ChevronDown />
            {chat.isFetchingNextPage ? "Загружаем…" : "Дальше"}
          </button>
        )}
      </div>
    </section>
  );
}
