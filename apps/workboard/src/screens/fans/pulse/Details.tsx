import { useInfiniteQuery } from "@tanstack/react-query";
import { ArrowLeft, ArrowUpRight, Check, ChevronLeft, ChevronRight, Clock3, EyeOff, MessageCircle, ShieldCheck } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { kernel } from "@/shared/hub";
import { fanCardHref } from "@/shared/links";
import type { FanPulseList } from "@agency_hub_core/contracts";
import { clock, day, usd, when } from "../sources/model.js";
import { accountLabel, elapsed, lanes, lastIsFan, reasons, shortName, signalLabel, type Mark, type Row } from "./model.js";

type Context = { user: number; board: FanPulseList; row: Row; mask: boolean };

export function ActivityBars({ row }: { row: Row }) {
  const max = Math.max(1, ...row.daily);
  return <span className="fp-bars" role="img" aria-label={"Входящие за 14 дней по дням " + row.daily.join(", ")}>
    {row.daily.map((v, i) => <i key={i} style={{ height: Math.max(8, v * 100 / max) + "%" }} data-empty={v === 0 || undefined} />)}
  </span>;
}

function History({ board, row, user }: Context) {
  const { pageLabel } = board.page;
  const reader = useRef<HTMLDivElement>(null);
  const position = useRef<number | null>(null);
  const history = useInfiniteQuery({
    queryKey: ["fanPulseHistory", user, pageLabel, row.member, row.version],
    queryFn: ({ pageParam, signal }) => kernel.fanPulseHistory({
      params: { pageLabel, member: String(row.member) }, query: pageParam ? { before: pageParam } : {},
    }, { signal }),
    initialPageParam: null as string | null, getNextPageParam: (last) => last.before,
    retry: false, gcTime: 0, staleTime: 30_000, refetchOnWindowFocus: "always",
  });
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
  return <div className="fp-messages" ref={reader} tabIndex={0} aria-label="Переписка">
    {history.hasNextPage && <button className="fp-earlier" disabled={history.isFetching} onClick={() => {
      const box = reader.current;
      if (box) position.current = box.scrollHeight - box.scrollTop;
      void history.fetchNextPage();
    }}>{history.isFetchingNextPage ? "Загрузка…" : "Показать более ранние"}</button>}
    {messages.map((m, i) => {
      const mine = m.kind === "us" || m.kind === "mass";
      const from = m.kind === "mass" ? "Рассылка" : mine ? m.sender ?? "Страница" : m.kind === "tip" ? "Чаевые" : row.name;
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

function Breakdown({ row: r, board }: Context) {
  return <div className="fp-facts">
    <strong>Ритм общения</strong>
    <p>Интервалы между последними днями с входящими за 90 дней от последней реплики. Считаем дни по Москве.</p>
    <div className="fp-gaps">{r.gaps.length ? r.gaps.map((gap, i) => <span key={i}>{gap} д</span>) : "Нет интервалов"}</div>
    <dl>
      <dt>Медиана паузы</dt><dd>{r.median ? r.median + " д" : "Мало истории"}</dd>
      <dt>С последней реплики</dt><dd>{elapsed(board.asOf, r.lastIn)}</dd>
      <dt>Проверка от $250</dt><dd>{when(r.reviewAt)}</dd>
      <dt>Ритм покупок за 60 дн.</dt><dd>{r.payMedian ? r.payMedian + " д" : "Мало истории"}</dd>
      <dt>Контактов после фана</dt><dd>{r.attempts}</dd>
      <dt>Статус</dt><dd>{accountLabel[r.account]}</dd>
      <dt>Проверка аккаунта</dt><dd>{when(r.checkedAt)}</dd>
    </dl>
    <p>Риск отмечаем после трёх суток тишины, если пауза длиннее обычной. Для трат от $250 проверяем с 48 часов, учитывая ритм фана и последний ответ команды.</p>
    <p>Учитываем только эту страницу. Личные сообщения за 152 дня, без массовых рассылок и автоматических приветствий.
      {r.partial && " У длинной переписки виден только последний отрезок."}</p>
  </div>;
}

function Summary({ row: r, board: b, mask }: Context) {
  return <div className="fp-facts">
    <section className="fp-reason" data-lane={r.lane}>
      <strong>{lanes[r.lane]}</strong><p>{reasons[r.reason]}</p>
      {r.lane === "personal" && <p>Только личная тема, без предложения покупки.</p>}
      {r.queue && <p>{mask ? "Активное задание" : r.queue.name} · {r.queue.mine ? "У вас" : mask ? "Команда" : r.queue.by || "Общая очередь"}</p>}
    </section>
    <strong>Последний обмен <small>МСК</small></strong>
    <dl>
      <dt>Фан</dt><dd>{when(r.lastIn)}</dd>
      <dt>{mask ? "Команда" : r.author ?? "Со страницы"}</dt><dd>{when(r.lastOut)}</dd>
      {r.lastQuestion && <><dt>Вопрос без ответа</dt><dd>{when(r.lastQuestion)}</dd></>}
      {r.lastTaskAt && <><dt>Отметка в очереди</dt><dd>{when(r.lastTaskAt)}</dd></>}
      <dt>Оплата</dt><dd>{when(r.lastPaid)}</dd>
      {r.lastTip && <><dt>Чаевые</dt><dd>{when(r.lastTip)}</dd></>}
      {r.seenAt && <><dt>Был в сети</dt><dd>{when(r.seenAt)}</dd></>}
    </dl>
    <strong>{r.recentReturn ? "Вернулся после паузы" : signalLabel[r.signal]}</strong>
    <div className="fp-rhythm"><ActivityBars row={r} /><div><b>{r.daily.reduce((sum, n) => sum + n, 0)}</b> входящих за 14 дней</div></div>
    <p>{r.median ? "Обычно пишет с интервалом " + r.median + " д. " : ""}
      {r.lastIn ? "Сейчас прошло " + elapsed(b.asOf, r.lastIn) + "." : "Свежих входящих нет."}</p>
    {r.restarts > 0 && <p>После пауз от 48 ч отвечал за двое суток в {r.answered} из {r.restarts} случаев. Учитываем только однозначные диалоги.</p>}
    {r.partial && <small>У длинной переписки учтена последняя часть.</small>}
  </div>;
}

const tabs = { review: "Разбор", history: "История", facts: "Расчёт" };
export function Details(props: Context & {
  mark: Mark | undefined; setMark: (mark: Mark) => void; close: () => void; step: (step: number) => void;
  index: number; count: number;
}) {
  const { row, mask, board, step, close, index, count, mark, setMark } = props;
  const [tab, choose] = useState<keyof typeof tabs>("review");
  const history = tab === "history";
  const active = history && !row.hasChat ? "review" : tab;
  const { pageLabel, platform } = board.page;
  return <aside className="fp-details" aria-label="Карточка спендера">
    <div className="fp-prev">
      <button onClick={close}><ArrowLeft size={16}/>К списку</button>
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
      {(Object.keys(tabs) as (keyof typeof tabs)[]).map((key) => <button key={key} aria-pressed={key === active}
        disabled={key === "history" && !row.hasChat} onClick={() => choose(key)}>
        {key === "history" && <MessageCircle size={15}/>}{tabs[key]}</button>)}
    </div>
    <div className="fp-scroll" key={row.member + active}>
      {active === "history" ? mask ? <div className="fp-blank"><EyeOff size={20}/>Текст скрыт</div> : <History {...props}/>
        : active === "facts" ? <Breakdown {...props}/> : <Summary {...props}/>}
    </div>
    <div className="fp-marks">
      <button className="wb-hot" onClick={() => setMark("seen")} aria-pressed={mark === "seen"}>
        {mark === "seen" ? <ShieldCheck size={16}/> : <Check size={16}/>}{mark === "seen" ? "Просмотрено" : "Просмотрел"}</button>
      <button aria-pressed={mark === "later"} onClick={() => setMark("later")}><Clock3 size={15}/>{mark === "later" ? "Вернуть" : "Позже"}</button>
      <small>Только в этой вкладке · {lastIsFan(row) ? "последним писал фан" : "без отправки сообщений"}</small>
    </div>
  </aside>;
}
