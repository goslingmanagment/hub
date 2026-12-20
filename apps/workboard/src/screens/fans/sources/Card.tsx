import { ArrowRight, ArrowUpRight, Check, ChevronLeft, ChevronRight, Clock3, Eye, ListPlus, NotebookPen, Pin, Sparkles, Star, X } from "lucide-react";
import { Link } from "react-router";
import { buildFanProfileNavigation } from "@agency_hub_core/ui/fanLinks";
import { day, nameOf, restricted, shortId, situation, sourceWords, usd, when, type Row } from "./model.js";

export function Avatar({ row, mask }: { row: Row; mask: boolean }) {
  const name = nameOf(row, mask);
  return <i className={`sf-avatar sf-tint-${row.id % 5}`}>{mask ? "·" : name.split(" ").slice(0, 2).map((w) => w[0]).join("").toUpperCase()}</i>;
}

type Props = {
  row: Row; mask: boolean; reading: boolean; pin: boolean; pinned: () => void;
  binding: number; locked: boolean; pageLabel: string; index: number; count: number; preview: boolean; stale: boolean;
  note: string; checked: boolean; star: boolean; busy: boolean;
  close: () => void; toggle: () => void; check: () => void;
  step: (delta: number) => void; edit: () => void; add: () => void;
  read: (ref?: string) => void;
};

export function Card(p: Props) {
  const { row: r, mask, reading } = p;
  const analysis = p.stale ? null : r.analysis;
  const who = (a: string[]) => !a.length ? "Не установлена" : mask ? "Скрыто" : a.join(", ");
  const profile = buildFanProfileNavigation(p.pageLabel, "onlyfans", r.ref, `/reactivation?source=${p.binding}&member=${r.id}`);
  return <aside className="sf-card" aria-label="Карточка фана">
    <div className="sf-bar">
      <button title="Предыдущий фан" disabled={p.index <= 0} onClick={() => p.step(-1)}><ChevronLeft /></button>
      <small>{p.index < 0 ? "Вне выборки" : `${p.index + 1} из ${p.count}`}</small>
      <button title="Следующий фан" disabled={p.index === p.count - 1} onClick={() => p.step(1)}><ChevronRight /></button>
      {p.preview && <small className="sf-preview"><Eye /> Просмотр</small>}
      {!reading && <button className="sf-right" title={p.pin ? "Открепить карточку" : "Закрепить карточку"} aria-pressed={p.pin} onClick={p.pinned}><Pin /></button>}
      <button className={reading ? "sf-right" : ""} title={reading ? "К списку" : "Скрыть карточку"} onClick={p.close}><X /></button>
    </div>
    <div className="sf-info" key={r.id}>
      <div className="sf-profile">
        <Avatar row={r} mask={mask} />
        <div><h3>{nameOf(r, mask)}</h3><small>{!mask && r.handle ? `@${r.handle.replace(/^@/, "")} · ` : ""}{shortId(r)}</small></div>
        <button disabled={p.busy} className="sf-right" aria-pressed={p.star} title="Избранное" onClick={p.toggle}><Star fill={p.star ? "currentColor" : "none"} /></button>
      </div>
      <div className="sf-pair"><span>{r.closed ? "Период до" : "Подписка с"} {day(r.closed ?? r.started)}</span><span>Онлайн {day(r.online)}</span></div>
      <div className="sf-metrics">
        <div><strong>{r.started ? r.incoming : "—"}</strong>От фана</div>
        <div><strong>{r.started ? r.outgoing : "—"}</strong>От нас</div>
        <div><strong>{r.started ? usd(r.netMills) : "—"}</strong>После комиссии</div>
      </div>
      {r.basis !== "single" && <div className="sf-alert">{sourceWords[r.basis]}</div>}
      {restricted(r) && <div className="sf-alert">Последняя проверка показала ограничение чата</div>}
      <div className="sf-actions">
        <button onClick={p.edit} disabled={p.busy || mask}><NotebookPen />Заметка</button>
        <button onClick={p.add} disabled={p.busy}><ListPlus />В список</button>
        {!mask && <Link to={profile.to} state={profile.state}>Профиль<ArrowUpRight /></Link>}
      </div>
      {p.note && !mask && <button className="sf-note" onClick={p.edit}>{p.note}</button>}
      {analysis && !restricted(r) && !r.closed && !mask ? <section className="sf-analysis">
        <div><Sparkles />{r.analysisOrigin === "review" ? "Разбор" : "Авторазбор"}
          {r.analysisOrigin === "review" ? <small className="sf-right" title={when(r.reviewedAt)}>{day(r.reviewedAt)}</small>
            : <small className="sf-right" title="По доступной истории за период подписки">По правилам</small>}
        </div>
        <strong>{analysis.title}</strong>
        <p>{analysis.reason}</p>
        <p><ArrowRight />{analysis.action}</p>
        {!!analysis.rank && r.waitingSince && <small className="sf-waiting">Без ответа с {when(r.waitingSince)}</small>}
        {analysis.evidence.length > 0 && <details>
          <summary>К сообщениям · {analysis.evidence.length}</summary>
          {analysis.evidence.map((a) => <button key={a.ref} onClick={() => p.read(a.ref)}>{a.label}<ChevronRight /></button>)}
        </details>}
      </section> : <section className="sf-summary">
        <strong>{p.stale ? "Данные требуют обновления" : mask ? "Данные скрыты" : situation(r)}</strong>
        {!mask && <p>{p.stale ? "Сверяем список с перепиской. Отметка временно недоступна."
          : r.before > 0 ? `До подписки в архиве ${r.before} сообщ.` : r.last ? `Последняя реплика · ${when(r.last)}` : "За этот период в архиве нет личных реплик."}</p>}
      </section>}
      {!reading && <button className="sf-open" onClick={() => p.read()}>Открыть переписку · {r.messages}<ArrowRight /></button>}
      <section className="sf-contact">
        <h4><Clock3 /> Первый контакт</h4>
        <dl>
          <dt>Подписка</dt><dd>{when(r.started)}</dd>
          <dt>Смена при подписке</dt><dd>{r.started ? who(r.arrival) : "—"}</dd>
          <dt>Следующая смена</dt><dd>{r.started ? who(r.next) : "—"}</dd>
          <dt>Первым от нас</dt><dd>{!r.firstOut ? "Нет в архиве" : mask ? "Скрыто" : (r.firstSender ?? "Без подписи") + (r.firstHi ? " · Hi" : "")}</dd>
          {r.firstOut && <><dt>Первое исходящее</dt><dd>{when(r.firstOut)}</dd></>}
          <dt>Последнее от фана</dt><dd>{when(r.lastIn)}</dd>
          <dt>Последний онлайн</dt><dd>{when(r.online)}</dd>
        </dl>
        <small>Личные сообщения и оплаты за последний период подписки. Часы по Москве. Архив может быть неполным.</small>
      </section>
    </div>
    <div className="sf-bar sf-bottom">
      <button className="sf-primary" disabled={p.busy || p.locked} onClick={p.check}><Check />{p.checked ? "Снять отметку" : "Проверено"}</button>
      <button disabled={p.index >= p.count - 1} onClick={() => p.step(1)}>Пропустить</button>
    </div>
  </aside>;
}
