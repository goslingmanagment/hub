import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, ArrowUpRight, Check, ChevronLeft, ChevronRight, Clock3, EyeOff, MessageCircle, ShieldCheck } from "lucide-react";
import { useEffect, useLayoutEffect, useRef } from "react";
import { useFocusScope } from "@agency_hub_core/ui";
import { kernel } from "@/shared/hub";
import { fanCardHref } from "@/shared/links";
import type { FanPulseList } from "@agency_hub_core/contracts";
import { clock, day, usd, when } from "../sources/model.js";
import { accountLabel, action, cues, elapsed, inRadar, lanes, lastIsFan, reasons, shortName, signalLabel, subject, type Mark, type Row } from "./model.js";
import { pageQuery } from "./pageData.js";

type Context = { user: number; board: FanPulseList; row: Row; mask: boolean };

export function ActivityBars({ row }: { row: Row }) {
  const max = Math.max(1, ...row.daily);
  return <span className="fp-bars" role="img" aria-label={"Входящие за 14 дней по дням " + row.daily.join(", ")}>
    {row.daily.map((v, i) => <i key={i} style={{ height: Math.max(8, v * 100 / max) + "%" }} data-empty={v === 0 || undefined} />)}
  </span>;
}

function useConversation({ board, row, user, mask }: Context, visible: boolean) {
  const { pageLabel } = board.page;
  const client = useQueryClient();
  const history = useInfiniteQuery({
    enabled: visible && row.hasChat && !mask,
    queryKey: ["fanPulseHistory", user, pageLabel, row.member, row.version],
    queryFn: ({ pageParam, signal }) => kernel.fanPulseHistory({
      params: { pageLabel, member: String(row.member) }, query: pageParam ? { before: pageParam } : {},
    }, { signal }),
    initialPageParam: null as string | null, getNextPageParam: (last) => last.before,
    retry: false, gcTime: 0, staleTime: 30_000, refetchOnWindowFocus: "always",
  });
  const latest = history.data?.pages[0]?.messages;
  const newer = !mask && !!latest?.some((m) => m.kind !== "mass" && m.at > board.asOf);
  useEffect(() => {
    if (newer) void client.invalidateQueries({ queryKey: pageQuery(user, pageLabel).queryKey, exact: true }, { cancelRefetch: false });
  }, [newer, client, user, pageLabel]);
  return { history, newer };
}
type Conversation = ReturnType<typeof useConversation>;

function History({ row, history, preview }: Context & Conversation & { preview?: () => void }) {
  const reader = useRef<HTMLDivElement>(null);
  const position = useRef<number | null>(null);
  const pages = history.data?.pages;
  useLayoutEffect(() => {
    const box = reader.current;
    if (!box || !pages) return;
    if (position.current !== null || box.scrollTop === 0 && pages.length === 1) {
      box.scrollTop = box.scrollHeight - (position.current ?? 0);
      position.current = null;
    }
  }, [pages]);
  if (history.isError || history.isPaused) return <div className="fp-blank" role="status">Не удалось подтвердить доступ к переписке
    <button onClick={() => void history.refetch()}>Проверить ещё раз</button></div>;
  if (!pages) return <div className="fp-blank">Загружаем историю…</div>;
  const messages = [...pages].reverse().flatMap((p) => p.messages);
  if (!messages.length) return <div className="fp-blank">Сохранённых сообщений нет</div>;
  if (preview) {
    const direct = messages.filter((m) => m.kind === "fan" || m.kind === "us" || m.kind === "tip");
    const tail = direct.slice(-3);
    const source = !row.cue && row.shift && row.topicAt && row.topic && showTopic(row)
      ? direct.find((m) => m.kind === "fan" && m.at === row.topicAt) : null;
    return <div className="fp-preview">
      <strong>Личный разговор <button onClick={preview}>Вся история →</button></strong>
      {source && row.topic && !tail.includes(source) && <article className="fp-topic">
        <header><b>{subject[row.topic]} · фан</b><time>{when(source.at)}</time></header>
        <p>{source.text}</p>
      </article>}
      {!tail.length && <p>В последних сообщениях нет личных реплик.</p>}
      {tail.map((m) => <article key={m.id} data-team={m.kind === "us" || undefined} className={m === source ? "fp-topic" : undefined}>
        <header><b>{m.kind === "tip" ? "Чаевые" : m.kind === "us" ? m.sender ?? "Команда" : "Фан"}
          {m === source && row.topic && " · " + subject[row.topic]}</b>
          <time>{when(m.at)}</time></header>
        <p>{m.text || (m.media ? "Вложений · " + m.media : "Без текста")}</p>
      </article>)}
    </div>;
  }
  return <div className="fp-messages" ref={reader} tabIndex={0} aria-label="Переписка">
    {history.hasNextPage && <button className="fp-earlier" disabled={history.isFetching} onClick={() => {
      const box = reader.current;
      if (box) position.current = box.scrollHeight - box.scrollTop;
      void history.fetchNextPage();
    }}>{history.isFetchingNextPage ? "Загрузка…" : "Показать более ранние"}</button>}
    {messages.map((m, i) => {
      const mine = m.kind === "us" || m.kind === "mass" || m.kind === "fundraiser";
      const from = m.kind === "mass" ? "Рассылка" : m.kind === "fundraiser" ? "Сбор · " + (m.sender ?? "Страница")
        : mine ? m.sender ?? "Страница" : m.kind === "tip" ? "Чаевые" : row.name;
      const hidden = m.kind === "deleted" || m.kind === "pending";
      return <div key={m.id}>
        {(i === 0 || day(m.at) !== day(messages[i - 1]!.at)) && <time>{day(m.at)} · МСК</time>}
        {hidden ? <time>{m.kind === "deleted" ? "Удалено" : "Сообщение ещё загружается"} · {clock(m.at)}</time>
          : <article data-mine={mine || undefined}>
            <header><b>{from}</b><span>{clock(m.at)}</span></header>
            {m.text || (!m.media && "Без текста")}
            {(m.media > 0 || !!m.priceMills) && <footer>{[m.media ? "Вложений · " + m.media : null,
              m.priceMills ? usd(m.priceMills) : null].filter(Boolean).join(" · ")}</footer>}
          </article>}
      </div>;
    })}
  </div>;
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

function Summary(props: Context & Conversation & { open: () => void }) {
  const { row: r, board: b, mask, open, history, newer } = props;
  const m = r.metrics;
  const cue = !mask && r.cue ? cues[r.cue] : null;
  // The list carries no chat text. Quote only a unique line in the open, authorized thread.
  const messages = cue && !history.isError && !history.isPaused ? history.data?.pages.flatMap((p) => p.messages) : null;
  const lineAt = (kind: "fan" | "us", at: string | null) => {
    const matches = messages?.filter((line) => line.kind === kind && line.at === at);
    return matches?.length === 1 ? matches[0]?.text : null;
  };
  const source = lineAt("fan", r.topicAt);
  const previous = lineAt("us", r.lastQuestion);
  return <div className="fp-facts">
    {newer ? <div role="status" className="fp-reason">В чате есть новые сообщения. Обновляем очередь…</div>
    : <section className="fp-reason" data-lane={r.lane}>
      <strong>{action(r)} <small>{lanes[r.lane] !== action(r) && lanes[r.lane]}</small></strong>
      {cue ? <>
        <p className="fp-suggestion">{cue.next}</p>
        {r.reason === "followUp" && <p>{previous
          ? <>Прошлый вопрос без ответа<q>{previous}</q></>
          : "Прошлый вопрос остался без ответа. Не повторяйте его."}</p>}
        {r.reason === "checkIn" && <p>Последней была короткая реакция. Обычная пауза уже прошла.</p>}
        {m.hour !== null && <p>Чаще начинал разговор в {hours(m.hour)}–{hours(m.hour + 4)} МСК</p>}
        {source && <blockquote><b>Фан · {when(r.topicAt)}</b>{source}</blockquote>}
      </> : <p>{reasons[r.reason]}</p>}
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
      {!cue && r.nextCheck && <p><b>{r.nextCheck <= b.asOf ? "Срок сверки наступил" : "Следующая сверка"} · {when(r.nextCheck)} МСК</b></p>}
      {!cue && showTopic(r) && (r.verifiedTopic || !mask && r.topic) && <p>{r.verifiedTopic && "Тема проверена за последние сутки. "}
        {!mask && r.topic && "Возможная тема · " + subject[r.topic].toLowerCase() + "."}</p>}
      {r.queue && <p>{mask ? "Активное задание" : r.queue.name} · {r.queue.mine ? "У вас" : mask ? "Команда" : r.queue.by || "Общая очередь"}</p>}
    </section>}
    <Fundraiser {...props} />
    <div className="fp-summary-numbers">
      <span>Пауза<b>{elapsed(b.asOf, r.lastIn)}</b></span>
      <span>Обычно<b>{r.median ? r.median + " д" : "—"}</b></span>
      <span>За 30 дней<b>{usd(m.spend30Mills)}</b></span>
    </div>
    {m.declining && <p>Фан стал реже начинать разговор сам · {m.starts.join(" → ")} дней за три полные недели.</p>}
    {r.lastTip && Date.parse(b.asOf) - Date.parse(r.lastTip) <= 30 * 86_400_000 && <p className="fp-support">Чаевые {m.lastTipMills !== null ? usd(m.lastTipMills) : ""} · {when(r.lastTip)}.
      {r.acknowledged ? " Благодарность в чате · " + when(r.acknowledgedAt) + "."
        : r.tipReplyAt ? " После чаевых команда ответила · " + when(r.tipReplyAt) + ". Сверьте, за что были чаевые."
          : r.partial || r.reason === "history" ? " Часть истории недоступна. Сверьте ответ в переписке." : " После чаевых личного ответа пока не видно."}</p>}
    {r.supportAt && <p>Взнос в сбор подтверждён · {when(r.supportAt)}</p>}
    {!mask && r.hasChat && <History {...props} preview={open}/>}
    {r.review?.checkpoint && <Past {...props}/>}
    <strong>Последний личный обмен <small>МСК</small></strong>
    <dl>
      <dt>Фан</dt><dd>{when(r.lastIn)}</dd>
      <dt>{mask ? "Команда" : r.author ?? "Со страницы"}</dt><dd>{when(r.lastOut)}</dd>
      {r.lastByMe && <><dt>Я писал лично</dt><dd>{when(r.lastByMe)}</dd></>}
      {m.pendingSince && <><dt>Начало последнего хода фана</dt><dd>{when(m.pendingSince)}</dd></>}
      {r.lastQuestion && <><dt>Вопрос без ответа</dt><dd>{when(r.lastQuestion)}</dd></>}
      {r.lastTaskAt && <><dt>Отметка в очереди</dt><dd>{when(r.lastTaskAt)}</dd></>}
      {r.dispatchedAt && <><dt>{r.dispatch === "post" ? "Сбор" : "Личное"} · {mask ? "Команда" : r.dispatchedBy ?? "Страница"}</dt><dd>{when(r.dispatchedAt)}</dd></>}
      <dt>За предыдущие 30 дней</dt><dd>{usd(m.prior30Mills)}</dd>
      <dt>Оплата</dt><dd>{when(r.lastPaid)}</dd>
      {r.lastTip && <><dt>Чаевые</dt><dd>{when(r.lastTip)}</dd></>}
      {r.seenAt && <><dt>Был в сети</dt><dd>{when(r.seenAt)}</dd></>}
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

const tabs = { review: "Разбор", history: "История", facts: "Расчёт" };
export type DetailTab = keyof typeof tabs;
export function Details(props: Context & {
  tab: DetailTab; choose: (value: DetailTab) => void;
  mark: Mark | undefined; setMark: (mark: Mark) => void; close: () => void; step: (step: number) => void;
  index: number; count: number; overlay: boolean;
}) {
  const { row, mask, board, step, close, index, count, mark, setMark, overlay } = props;
  const panel = useRef<HTMLElement>(null);
  useFocusScope(panel, overlay);
  const { tab, choose } = props;
  const history = tab === "history";
  const active = history && !row.hasChat ? "review" : tab;
  const conversation = useConversation(props, active !== "facts");
  const { pageLabel, platform } = board.page;
  return <aside ref={panel} className="fp-details" aria-label="Карточка спендера"
    role={overlay ? "dialog" : undefined} aria-modal={overlay || undefined} tabIndex={overlay ? -1 : undefined}
    onKeyDown={(e) => { if (overlay && e.key === "Escape") close(); }}>
    <div className="fp-prev">
      <button onClick={close}><ArrowLeft size={16}/>К списку</button>
      {overlay && <small>{pageLabel}</small>}
      <span>{index + 1} из {count}</span>
      <button aria-label="Предыдущий фан" disabled={index === 0} onClick={() => step(-1)}><ChevronLeft size={18}/></button>
      <button aria-label="Следующий фан" disabled={index >= count - 1} onClick={() => step(1)}><ChevronRight size={18}/></button>
    </div>
    <div className="fp-title">
      <div><h2>{shortName(row, mask)}</h2>
        <span>{!mask && row.handle && "@" + row.handle + " · "}{row.subscribed ? "Подписан" : "Без подписки"}</span></div>
      {!mask && <a aria-label="Открыть карточку фана" title="Открыть карточку фана" target="_blank" rel="noopener noreferrer"
        href={fanCardHref(pageLabel, platform, row.ref)}><ArrowUpRight size={19}/></a>}
      <div><b>{usd(row.grossMills)}</b><span>За всё время</span></div>
    </div>
    <div className="fp-tabs" role="group" aria-label="Разделы карточки">
      {(Object.keys(tabs) as DetailTab[]).map((key) => <button key={key} aria-pressed={key === active}
        disabled={key === "history" && !row.hasChat} onClick={() => choose(key)}>
        {key === "history" && <MessageCircle size={15}/>}{tabs[key]}</button>)}
    </div>
    <div className="fp-scroll" key={row.member + active}>
      {active === "history" ? mask ? <div className="fp-blank"><EyeOff size={20}/>Текст скрыт</div> : <History {...props} {...conversation}/>
        : active === "facts" ? <Breakdown {...props}/> : <Summary {...props} {...conversation} open={() => choose("history")}/>}
    </div>
    <div className="fp-marks">
      <button className="wb-hot" onClick={() => setMark("seen")} aria-pressed={mark === "seen"}>
        {mark === "seen" ? <ShieldCheck size={16}/> : <Check size={16}/>}{mark === "seen" ? "Просмотрено" : "Просмотрел"}</button>
      <button aria-pressed={mark === "later"} onClick={() => setMark("later")}><Clock3 size={15}/>{mark === "later" ? "Вернуть" : "Позже"}</button>
      <small>Только в этой вкладке · {lastIsFan(row) ? "последним писал фан" : "без отправки сообщений"}</small>
    </div>
  </aside>;
}
