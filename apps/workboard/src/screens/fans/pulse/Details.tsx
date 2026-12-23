import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUpRight, Check, ChevronLeft, ChevronRight, Clock3, LockKeyhole, MessageCircle, ShieldCheck } from "lucide-react";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { Modal } from "@agency_hub_core/ui";
import { fanCardHref } from "@/shared/links";
import type { FanPulseList } from "@agency_hub_core/contracts";
import { day, usd, when } from "../sources/model.js";
import { ActivityBars } from "./Roster.js";
import { FanContext } from "./FanContext.js";
import { TeamDate } from "./TeamDate.js";
import { Transcript } from "./Transcript.js";
import { accountLabel, action, cues, elapsed, inRadar, lanes, reasons, resumeOn, shortName, signalLabel, subject, type Mark, type Row } from "./model.js";
import { historyQuery, pageKey } from "./pageData.js";

type Context = { user: number; board: FanPulseList; row: Row; mask: boolean };

function useConversation({ board, row, user, mask }: Context, ahead: Row | undefined) {
  const { pageLabel } = board.page;
  const client = useQueryClient();
  const history = useInfiniteQuery({ ...historyQuery(user, pageLabel, row), enabled: row.hasChat && !mask });
  // The next fan's conversation comes while this one is read: once, and never before this one is here.
  const next = !mask && (history.isSuccess || !row.hasChat) && ahead?.hasChat ? ahead : undefined;
  useEffect(() => {
    if (next) void client.prefetchInfiniteQuery(historyQuery(user, pageLabel, next));
  }, [client, user, pageLabel, next?.member]);
  const pages = !mask && row.hasChat && !history.isError && !history.isPaused ? history.data?.pages : undefined;
  const messages = useMemo(() => pages?.slice().reverse().flatMap((p) => p.messages), [pages]);
  const newer = !!pages?.[0]?.messages.some((m) => m.kind !== "mass" && m.at > board.asOf);
  useEffect(() => {
    if (newer) void client.invalidateQueries({ queryKey: pageKey(user, pageLabel) }, { cancelRefetch: false });
  }, [newer, client, user, pageLabel]);
  return { history, messages, newer };
}
type Conversation = ReturnType<typeof useConversation>;

type Target = { id: string };

function History({ row, history, messages, target }: Conversation & { row: Row; target?: Target }) {
  if (history.isError || history.isPaused) return <div className="fp-blank" role="status">Не удалось подтвердить доступ к переписке
    <button onClick={() => void history.refetch()}>Проверить ещё раз</button></div>;
  if (!messages) return <div className="fp-blank" role="status">Загружаем историю…</div>;
  if (!messages.length) return <div className="fp-blank">Сохранённых сообщений нет</div>;
  return <Transcript name={row.name} messages={messages} target={target} hasMore={history.hasNextPage}
    busy={history.isFetching} loadingMore={history.isFetchingNextPage} loadMore={() => void history.fetchNextPage()} />;
}

const hours = (n: number) => String(n % 24).padStart(2, "0") + ":00";
function Breakdown({ row: r, board }: Context) {
  const m = r.metrics;
  return <div className="fp-facts">
    <strong>Ритм общения</strong>
    <p>Интервалы между последними днями с входящими за 90 дней от последней реплики. Считаем дни по Москве.</p>
    <div className="fp-gaps">{r.gaps.length ? r.gaps.map((gap, i) => <span key={i}>{gap} д</span>) : "Нет интервалов"}</div>
    <dl>
      <dt>Медиана паузы</dt><dd>{r.median ? r.median + " д" : "Мало истории"}</dd>
      <dt>С последней реплики</dt><dd>{elapsed(board.asOf, r.lastIn)}</dd>
      <dt>Проверка от $250</dt><dd>{when(r.reviewAt)}</dd>
      <dt>Дни общения за 28 дн.</dt><dd>{m.active28}</dd>
      <dt>Дней в расчёте ритма</dt><dd>{m.days}</dd>
      <dt>Верхняя четверть пауз от</dt><dd>{m.upper ? m.upper + " д" : "—"}</dd>
      <dt>Характер ритма</dt><dd>{!r.median ? "Мало данных" : m.regular ? "Ровный" : "Неровный"}</dd>
      <dt>Ранний / обычный / бережный</dt><dd>{r.median ? [m.earlyDays, m.baseDays, m.careDays].join(" / ") + " д" : "—"}</dd>
      <dt>Порог по ритму</dt><dd>{r.median ? m.contactDays + " д" : "—"}</dd>
      <dt>Сам начинал беседу по неделям</dt><dd>{m.starts.join(" → ")}</dd>
      <dt>Привычное время, МСК</dt><dd>{m.hour === null ? "Нет окна" : hours(m.hour) + "–" + hours(m.hour + 4)}</dd>
      {m.hour !== null && <><dt>Сам начинал в это время</dt><dd>{m.hourHits} из {m.startDays} дн.</dd></>}
      <dt>Обычный срок ответа команды</dt><dd>{m.usualReplyMinutes ? m.usualReplyMinutes + " мин" : "Мало данных"}</dd>
      <dt>Пауза перед успешным возвратом</dt><dd>{m.returnGapHours === null ? "Мало данных" : m.returnGapHours + " ч"}</dd>
      <dt>Время до ответа фана</dt><dd>{m.replyHours === null ? "—" : m.replyHours + " ч"}</dd>
      <dt>Покупки и чаевые за 60 дн.</dt><dd>{m.payDays} дн.</dd>
      <dt>Последняя покупка или типс</dt><dd>{when(m.lastPurchase)}</dd>
      <dt>Медиана пауз в покупках</dt><dd>{r.payMedian ? r.payMedian + " д" : "Мало истории"}</dd>
      <dt>Сигнал снижения трат</dt><dd>{m.payThreshold ? "От " + m.payThreshold + " д" : "Мало данных"}</dd>
      <dt>Личных обращений после фана</dt><dd>{r.attempts}</dd>
      <dt>Сообщений / из них с вопросом</dt><dd>{r.personalMessages} / {r.personalQuestions}</dd>
      {r.fundraiser && <><dt>Ссылка на сбор</dt><dd>{when(r.fundraiser.at)}</dd></>}
      <dt>Статус</dt><dd>{accountLabel[r.account]}</dd>
      <dt>Проверка аккаунта</dt><dd>{when(r.checkedAt)}</dd>
    </dl>
    <p>Риск отмечаем после трёх суток тишины, если пауза длиннее обычной. Для трат от $250 проверяем с 48 часов, учитывая ритм фана и последний ответ команды.</p>
    <p>Начало беседы считаем после шести часов тишины, по одному разу за день. Три полные недели показаны от старой к новой. Часы подсказываем, когда в одно окно попало не меньше половины начал за восемь и более дней.</p>
    <p>Для ритма покупок берём до 120 дней от последней покупки или чаевых. Нужно хотя бы четыре дня покупок за последние 60 дней. Продления в ритм не входят.</p>
    <p>Учитываем личные сообщения за 175 дней на этой странице, без массовых рассылок, автоматических приветствий и ссылок на сборы.
      После ссылки отделяем новую инициативу команды от той же беседы интервалом в шесть часов. На вопрос фана можно ответить сразу.
      {r.partial && " Есть ограничения в глубине истории. Последние реплики проверяются отдельно."}</p>
  </div>;
}

const first = { quiet: "Личных реплик не было", team: "Разговор начала команда", fan: "Первой была реплика фана", ambiguous: "Порядок не подтверждён" };
const outcome = { care: "Личное без продажи", answer: "Ответить", check: "Проверить", pause: "Пауза", later: "Сверить позже", reader: "Читает без диалога" };
const prior = { now: "Вернуть", team: "У команды", answer: "Ответить", check: "Проверить", skip: "Пропустить" };
const disposition = { hold: "Пауза", done: "Завершено", check: "Проверить", answer: "Ответить", team: "У команды", live: "Общение идёт", back: "Вернуть" };
const advice = {
  occasion: "Выбранный повод фану не подходит. Не возвращайтесь к нему.",
  thanks: "В прошлом разборе благодарность уже отмечена.",
  ...Object.fromEntries(["consent", "budget", "space", "attachment", "complaint", "approval", "promise"].map((k) => [k, reasons[k as Row["reason"]]])),
} as Record<NonNullable<Row["caution"]>, string>;

function Past({ row: r, mask }: Context) {
  const check = r.review;
  if (!check) return null;
  const cut = check.checkpoint;
  return <section className="fp-past">
    <strong>{cut ? "После среза" : "Прошлый разбор"} <small>{when(cut?.at ?? check.at)}</small></strong>
    {cut ? <>
      <p>{prior[cut.prior]}{cut.outcome ? " → " + outcome[cut.outcome] : " · исходная очередь"}</p>
      <b>{first[cut.first]}</b>
      <dl>
        {cut.fundraiser && <><dt>Ссылка на сбор</dt><dd>{when(cut.fundraiser)}</dd></>}
        <dt>Фан</dt><dd>{when(cut.fan)}</dd>
        <dt>{mask ? "Команда" : cut.author ?? "Команда"}</dt><dd>{when(cut.team)}</dd>
      </dl>
      <p>{inRadar(r) ? "Остаётся в риске" : "Сейчас вне группы риска"}. Порядок реплик не определяет, кому засчитать возврат.</p>
    </> : <p>{disposition[check.disposition]}</p>}
    <small>{check.changed ? "После разбора появились изменения. Решение выше учитывает текущие данные."
      : check.expired ? "Разбор старше суток. Сверьте тему заново." : "Новых событий после проверки нет."}</small>
  </section>;
}

function showTopic(r: Row) {
  return r.lane === "personal" || r.lane === "return" || ["checkIn", "followUp", "budgetTopic", "returning"].includes(r.reason);
}

function Fundraiser({ row, mask }: Context) {
  const post = row.fundraiser;
  if (!post || !post.afterDialogue && row.dispatch !== "post" && !post.similarTask) return null;
  const confirmed = row.dispatch === "post" && row.dispatchedAt === post.at;
  return <section className="fp-fundraiser">
    <div><span>Лично · {mask ? "Команда" : row.author ?? "Страница"}</span><b>{when(row.lastOut)}</b></div>
    <div title={confirmed ? "Отправка из задания подтверждена в чате" : undefined}>
      <span>{confirmed && <ShieldCheck size={14} aria-label="Подтверждено в чате"/>}Сбор · {mask ? "Команда" : post.by ?? "Страница"}</span>
      <b>{when(post.at)}</b>
    </div>
  </section>;
}

function ResponseHistory({ row: r, board }: Context) {
  const active = r.metrics.active28;
  const sample = board.calibration?.restarts?.[active >= 5 ? "frequent" : active >= 2 ? "occasional" : "sparse"];
  const similar = active >= 5 ? "от 5 дней" : active >= 2 ? "2–4 дня" : "0–1 день";
  if (!r.lastIn || !r.lastOut || r.lastIn >= r.lastOut || Date.parse(board.asOf) - Date.parse(r.lastIn) >= 21 * 86_400_000
    || !sample || sample.attempts < 12 || sample.members < 8) return null;
  return <details className="fp-response">
    <summary>Отклик в похожих чатах · {Math.round(100 * sample.replies / sample.attempts)}%</summary>
    <p>На этой странице за 60 дней фаны отвечали в течение 48 ч после {sample.replies} из {sample.attempts} личных обращений.
      В группе {sample.members} фанов, писавших {similar} из 28 перед обращением.
      Учитываем паузы от 2 до 21 дня после нашей реплики. Это статистика группы.</p>
  </details>;
}

function Summary(props: Context & Conversation & { open: (id: string) => void }) {
  const { row: r, board: b, mask, open, messages, newer } = props;
  const m = r.metrics;
  const cue = !mask && r.hasChat && r.cue ? cues[r.cue] : null;
  // A time is a jump target only when it identifies a single archived line in this thread.
  const lineAt = (kind: "fan" | "us", at: string | null) => {
    if (!at) return null;
    const matches = messages?.filter((line) => line.kind === kind && line.at === at);
    return matches?.length === 1 ? matches[0] : undefined;
  };
  const sourceAt = r.reminder?.at ?? r.topicAt;
  const weekend = r.reminder?.kind === "weekend";
  const source = lineAt(weekend ? "us" : "fan", sourceAt);
  const trigger = resumeOn(r);
  const previous = lineAt("us", r.lastQuestion);
  function moment(kind: "fan" | "us", at: string | null) {
    const line = lineAt(kind, at);
    return line ? <button className="fp-jump" onClick={() => open(line.id)} title="Показать в переписке">
      <MessageCircle size={13} />{when(at)}</button> : when(at);
  }
  return <div className="fp-facts">
    {newer ? <div role="status" className="fp-reason">В чате есть новые сообщения. Обновляем очередь…</div>
    : <section className="fp-reason" data-lane={r.lane}>
      <strong>{action(r)} <small>{lanes[r.lane] !== action(r) && lanes[r.lane]}</small></strong>
      {weekend ? <p>Мы предложили вернуться к разговору в выходные. Проверьте, осталась ли договорённость в силе.</p>
      : r.reminder ? <p>{r.reminder.kind === "request"
        ? "Фан просил связаться с ним " : "Фан упомянул день выплаты "} <b>{day(r.reminder.due)}</b>.
        {r.reminder.kind === "payday" && " Это не подтверждение заказа."} Проверьте договорённость в переписке.</p>
      : cue ? <>
        <p className="fp-suggestion">{cue.next}</p>
        {r.reason === "afterSupport" && <p>{reasons.afterSupport}</p>}
        {r.reason === "followUp" && <p>{previous?.text
          ? <>Прошлый вопрос без ответа<button className="fp-quote" title="Показать в переписке" onClick={() => open(previous.id)}><q>{previous.text}</q></button></>
          : "Прошлый вопрос остался без ответа. Не повторяйте его."}</p>}
        {r.reason === "checkIn" && <p>Последней была короткая реакция. Обычная пауза уже прошла.</p>}
        {m.hour !== null && <p>Чаще начинал разговор в {hours(m.hour)}–{hours(m.hour + 4)} МСК</p>}
      </> : <p>{reasons[r.reason]}</p>}
      {r.reconnect && <p>Фан молчит {elapsed(b.asOf, r.lastIn)}{r.median ? ", обычно " + r.median + " д" : ""}.
        Писал в {m.active28} из последних 28 дней.</p>}
      {!mask && (r.reminder || cue) && (source?.text
        ? <button className="fp-quote fp-source" title="Показать в переписке" onClick={() => open(source.id)}>
          <b>{weekend ? "Мы" : "Фан"} · {when(sourceAt)}</b>{source.text}</button>
        : <p>{weekend ? "Наша реплика" : "Реплика фана"} · {when(sourceAt)} МСК. Сверьте её в истории.</p>)}
      {trigger && <p><b>{trigger}</b></p>}
      {r.reason === "repeat" && <p>После последней реплики фана · личных сообщений {r.personalMessages},
        из них с вопросом {r.personalQuestions}. {r.attempts > 1 && "Отдельных обращений · " + r.attempts + "."}</p>}
      {r.caution && r.caution !== r.reason && <p>{advice[r.caution]}</p>}
      {r.lane === "check" && (r.dispatch === "sent" || r.dispatch === "pending") && <p>Сначала сверьте диалог с заданием.</p>}
      {(r.dispatch === "record" || r.fundraiser?.similarTask) && r.lastTaskAt && <p>
        {r.fundraiser?.similarTask
          ? "Сбор и чаттер совпали, текст отличается. Сначала сверьте историю."
          : r.lastOut && Math.abs(Date.parse(r.lastOut) - Date.parse(r.lastTaskAt)) <= 60_000
          ? "В ту же минуту команда писала в этот чат. Связь сообщения с заданием не подтверждена."
          : "Для задания нет точного совпадения с сообщением в архиве."}
        {" "}Отметка · {when(r.lastTaskAt)} МСК. Не повторяйте задание.
      </p>}
      {r.nextCheck && <p><b>{r.nextCheck <= b.asOf ? "Срок проверки" : "Вернётся на проверку"} · {when(r.nextCheck)} МСК</b></p>}
      {r.reconnect && <ResponseHistory {...props} />}
      {!cue && showTopic(r) && (r.verifiedTopic || !mask && r.topic) && <p>{r.verifiedTopic && "Тема проверена за последние сутки. "}
        {!mask && r.topic && "Возможная тема · " + subject[r.topic].toLowerCase() + "."}</p>}
      {r.queue && <p>{mask ? "Активное задание" : r.queue.name} · {r.queue.mine ? "У вас" : mask ? "Команда" : r.queue.by || "Общая очередь"}</p>}
    </section>}
    {!mask && !newer && r.hasChat && r.account === "seen" && r.reason !== "access" && messages &&
      <TeamDate key={r.teamDate?.revision ?? 0} row={r} user={props.user} board={b} />}
    <div className="fp-summary-numbers">
      <span>Всего<b>{usd(r.grossMills)}</b></span>
      <span>За 30 дней<b>{usd(m.spend30Mills)}</b></span>
      <span title={when(r.seenAt)}>Был в сети<b>{elapsed(b.asOf, r.seenAt)}</b></span>
    </div>
    <strong>Последний контакт <small>МСК</small></strong>
    <dl>
      <dt>Фан</dt><dd>{moment("fan", r.lastIn)}</dd>
      <dt>{mask ? "Команда" : r.author ?? "Со страницы"}{r.lastByMe && r.lastByMe === r.lastOut && " · вы"}</dt><dd>{moment("us", r.lastOut)}</dd>
      {r.lastByMe && r.lastByMe !== r.lastOut && <><dt>Я писал лично</dt><dd>{moment("us", r.lastByMe)}</dd></>}
      {m.pendingSince && m.pendingSince !== r.lastIn && <><dt>Начало последнего хода фана</dt><dd>{moment("fan", m.pendingSince)}</dd></>}
      {r.lastQuestion && <><dt>Вопрос без ответа</dt><dd>{moment("us", r.lastQuestion)}</dd></>}
      <dt>Пауза{r.median ? " / обычно" : ""}</dt><dd>{elapsed(b.asOf, r.lastIn)}{r.median ? " / " + r.median + " д" : ""}</dd>
      {m.hour !== null && !cue && <><dt>Чаще начинает разговор</dt><dd>{hours(m.hour)}–{hours(m.hour + 4)}</dd></>}
    </dl>
    <Fundraiser {...props} />
    {m.declining && <p>Фан стал реже начинать разговор сам · {m.starts.join(" → ")} дней за три полные недели.</p>}
    {r.lastTip && Date.parse(b.asOf) - Date.parse(r.lastTip) <= 30 * 86_400_000 && <p className="fp-support">Чаевые {m.lastTipMills !== null ? usd(m.lastTipMills) : ""} · {when(r.lastTip)}.
      {r.acknowledged ? " Благодарность в чате · " + when(r.acknowledgedAt) + "."
        : r.tipReplyAt ? " После чаевых команда ответила · " + when(r.tipReplyAt) + ". Сверьте, за что были чаевые."
          : r.partial || r.reason === "history" ? " Часть истории недоступна. Сверьте ответ в переписке." : " После чаевых личного ответа пока не видно."}</p>}
    {r.supportAt && <p>Взнос в сбор подтверждён · {when(r.supportAt)}</p>}
    {!mask && r.hasChat && messages && <FanContext row={r} user={props.user} pageLabel={b.page.pageLabel} />}
    {r.review?.checkpoint && <Past {...props}/>}
    <strong>Оплаты и задания <small>МСК</small></strong>
    <dl>
      {r.lastTaskAt && <><dt>Отметка в очереди</dt><dd>{when(r.lastTaskAt)}</dd></>}
      {r.dispatchedAt && <><dt>{r.dispatch === "post" ? "Сбор" : "Личное"} · {mask ? "Команда" : r.dispatchedBy ?? "Страница"}</dt><dd>{when(r.dispatchedAt)}</dd></>}
      <dt>За предыдущие 30 дней</dt><dd>{usd(m.prior30Mills)}</dd>
      <dt>Последняя оплата</dt><dd>{when(r.lastPaid)}</dd>
      {r.lastTip && <><dt>Чаевые</dt><dd>{when(r.lastTip)}</dd></>}
    </dl>
    <strong>{r.recentReturn ? "Вернулся после паузы" : signalLabel[r.signal]}</strong>
    <div className="fp-rhythm"><ActivityBars row={r} /><div><b>{r.daily.reduce((sum, n) => sum + n, 0)}</b> входящих за 14 дней</div></div>
    <p>{r.median ? "Обычно пишет с интервалом " + r.median + " д. " : ""}
      {r.lastIn ? "Сейчас прошло " + elapsed(b.asOf, r.lastIn) + "." : "Свежих входящих нет."}</p>
    {r.restarts > 0 && <p>После пауз от 48 ч отвечал за двое суток в {r.answered} из {r.restarts} случаев. Учитываем только однозначные диалоги.</p>}
    {!r.review?.checkpoint && <Past {...props}/>}
    {r.partial && <small>Учтена доступная часть архива. Ранние сообщения могут отсутствовать.</small>}
  </div>;
}

type ReaderProps = Context & {
  mark: Mark | undefined; setMark: (mark: Mark) => void; close: () => void; step: (step: -1 | 1) => void;
  index: number; count: number;
  /** Who comes next on the reader's way. */
  ahead: Row | undefined;
};

const onePane = "(max-width: 860px)";
function onResize(update: () => void) {
  const media = window.matchMedia(onePane);
  media.addEventListener("change", update);
  return () => media.removeEventListener("change", update);
}

function Reader(props: ReaderProps) {
  const { row, mask, board, mark, setMark } = props;
  const conversation = useConversation(props, props.ahead);
  const canRead = !mask && row.hasChat;
  const [pane, setPane] = useState<"chat" | "fan" | "facts">(canRead ? "chat" : "fan");
  const narrow = useSyncExternalStore(onResize, () => window.matchMedia(onePane).matches);
  const [target, setTarget] = useState<Target>();
  const open = (id: string) => { setTarget({ id }); setPane("chat"); };
  return <div className="fp-reader" data-narrow={narrow || undefined} data-summary-only={!canRead || undefined}>
    {canRead && <div className="fp-conversation" inert={narrow && pane !== "chat"}>
      <History row={row} {...conversation} target={target} />
      <div className="fp-chat-foot"><LockKeyhole size={14} />Только чтение · МСК
        {row.partial && <span>Часть истории может отсутствовать</span>}
      </div>
    </div>}
    <div className="fp-tabs" role="group" aria-label="Разделы карточки">
      {canRead && narrow && <button aria-pressed={pane === "chat"} onClick={() => setPane("chat")}>Чат</button>}
      <button aria-pressed={pane === "fan" || (!narrow && pane === "chat")} onClick={() => setPane("fan")}>О фане</button>
      <button aria-pressed={pane === "facts"} onClick={() => setPane("facts")}>Расчёт</button>
      {!mask && <a className="fp-profile" target="_blank" rel="noopener noreferrer" title="Открыть карточку фана"
        href={fanCardHref(board.page.pageLabel, board.page.platform, row.ref)}>Карточка <ArrowUpRight size={15}/></a>}
    </div>
    <aside className="fp-scroll" inert={pane === "facts" || (narrow && pane === "chat")} aria-label="Информация о фане" tabIndex={0}>
      {!canRead && <p className="fp-no-chat">{mask ? "Имена и переписка скрыты" : "Переписка недоступна"}</p>}
      <Summary {...props} {...conversation} open={open}/>
    </aside>
    {pane === "facts" && <aside className="fp-scroll" aria-label="Расчёт" tabIndex={0}><Breakdown {...props}/></aside>}
    <div className="fp-marks">
      <button className="wb-hot" onClick={() => setMark("seen")} aria-pressed={mark === "seen"}>
        {mark === "seen" ? <ShieldCheck size={16}/> : <Check size={16}/>}{mark === "seen" ? "Просмотрено" : "Просмотрел"}</button>
      <button aria-pressed={mark === "later"} onClick={() => setMark("later")}><Clock3 size={15}/>{mark === "later" ? "Вернуть" : "Позже"}</button>
      <small>Отметки только в этой вкладке</small>
    </div>
  </div>;
}

export function Details(props: ReaderProps) {
  const { row, mask, board, step, close, index, count } = props;
  const name = shortName(row, mask);
  const canRead = !mask && row.hasChat;
  return <Modal className="fp-chat" size="wide" onClose={close} closeLabel={canRead ? "Закрыть чат" : "Закрыть карточку"} title={<>
    <span className="fp-name">
      <span className="fp-face" data-swatch={row.member % 6} aria-hidden>{mask ? "·" : name.trim().slice(0, 1).toLocaleUpperCase() || "?"}</span>
      <span><span className="ui-sr-only">{canRead ? "Чат с " : "Карточка фана "}</span><strong>{name}</strong>
        <small>{!mask && row.handle && <span>@{row.handle} · </span>}@{board.page.account} · {row.subscribed ? "Подписан" : "Без подписки"}</small></span>
    </span>
    <span className="fp-prev">
      <button aria-label="Предыдущий фан" disabled={index === 0} onClick={() => step(-1)}><ChevronLeft size={18}/></button>
      <span>{index + 1} из {count}</span>
      <button aria-label="Следующий фан" disabled={index >= count - 1} onClick={() => step(1)}><ChevronRight size={18}/></button>
    </span>
  </>}>
    <Reader key={row.member + ":" + canRead} {...props} />
  </Modal>;
}
