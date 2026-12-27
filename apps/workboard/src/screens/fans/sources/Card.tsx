import { ArrowRight, ArrowUpRight, Check, ChevronLeft, ChevronRight, Clock3, Eye, NotebookPen, Pin, Star, X } from "lucide-react";
import { ListPlus } from "@agency_hub_core/ui/icons";
import { Link } from "react-router";
import { buildFanProfileNavigation } from "@agency_hub_core/ui/fanLinks";
import { useFanPages } from "../frame.js";
import { actionDetail, actionName, canChat, day, nameOf, shortId, sourceWords, usd, when, type Row } from "./model.js";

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
  asOf: string; ready: boolean; next: boolean; prev: boolean;
  launch: () => void; defer: () => void; release: () => void;
};

export function Card(p: Props) {
  const { row: r, mask, reading } = p;
  const analysis = p.stale ? null : r.analysis;
  const who = (a: string[]) => !a.length ? "Не установлена" : mask ? "Скрыто" : a.join(", ");
  const canOpenProfile = useFanPages().data?.some((page) => page.label === p.pageLabel);
  const profile = buildFanProfileNavigation(p.pageLabel, "onlyfans", r.ref, `/reactivation?source=${p.binding}&member=${r.id}`);
  const { hold } = r.work;
  const available = !mask && canChat(r);
  const locked = p.locked || p.busy;
  const sender = mask ? "Мы" : r.lastSender ?? "Без подписи";
  return <aside className="sf-card" aria-label="Карточка фана">
    <div className="sf-bar">
      <button title="Предыдущий фан" disabled={!p.prev} onClick={() => p.step(-1)}><ChevronLeft /></button>
      <small>{p.index < 0 ? `Осталось в списке · ${p.count}` : `${p.index + 1} из ${p.count}`}</small>
      <button title="Следующий фан" disabled={!p.next} onClick={() => p.step(1)}><ChevronRight /></button>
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
      <div className="sf-pair"><span>{r.closed ? "Период до" : "Подписка с"} {day(r.closed ?? r.started)}</span><span>Онлайн {when(r.online)}</span></div>
      <section className="sf-task" data-kind={hold ? "held" : r.work.kind}>
        <div><strong>{p.stale ? "Сверяем переписку" : actionName(r, mask)}</strong>
          {!p.stale && <small>{actionDetail(r, p.asOf)}</small>}</div>
        {r.started && <dl>
          <dt>От фана</dt><dd>{r.lastIn ? when(r.lastIn) : "—"}</dd>
          <dt>От нас</dt><dd>{r.lastOut ? <>{sender}{r.lastHi && " · Hi"} · {when(r.lastOut)}</> : "—"}</dd>
        </dl>}
        {r.before > 0 && !r.last && <small>До подписки · {r.before} сообщ.</small>}
        {available && !p.ready && <p role="status">Нет подтверждения аккаунта ChatSpace. Проверьте вкладку позже.</p>}
        {hold?.action === "open" && hold.mine && <p>Чат за вами. Касание учтём, когда сообщение появится в архиве.</p>}
        {hold?.action === "later" && !mask && <p>{hold.mine ? "Вы отложили чат" : `Отложил · ${hold.by}`}. Новая реплика вернёт его в работу.</p>}
        {available && <button className="sf-primary" disabled={locked || !p.ready} onClick={p.launch}
          title="Открыть диалог на странице источника и взять на 10 минут. Отправка вручную.">
          {hold ? "Вернуться в ChatSpace" : "Открыть ChatSpace"}<ArrowUpRight /></button>}
        {(available || hold?.mine) && !mask && <div className="sf-task-actions">
          {available && <button disabled={locked} onClick={p.defer} title="Скрыть из общей очереди на 2 часа или до изменения диалога"><Clock3 />Отложить на 2 ч</button>}
          {hold?.mine && <button disabled={locked} onClick={p.release}>Вернуть в очередь</button>}
        </div>}
      </section>
      {r.basis !== "single" && <div className="sf-alert">{sourceWords[r.basis]}</div>}
      {!reading && <button className="sf-open" onClick={() => p.read()}>Вся переписка · {r.messages}<ArrowRight /></button>}
      <div className="sf-metrics">
        <div><strong>{r.started ? r.incoming : "—"}</strong>От фана</div>
        <div><strong>{r.started ? r.outgoing : "—"}</strong>От нас</div>
        <div><strong>{r.started ? usd(r.netMills) : "—"}</strong>После комиссии</div>
      </div>
      <div className="sf-actions">
        <button onClick={p.edit} disabled={p.busy || mask}><NotebookPen />Заметка</button>
        <button onClick={p.add} disabled={p.busy}><ListPlus />В список</button>
        {!mask && canOpenProfile && <Link to={profile.to} state={profile.state}>Профиль<ArrowUpRight /></Link>}
      </div>
      {p.note && !mask && <button className="sf-note" onClick={p.edit}>{p.note}</button>}
      <details className="sf-contact">
        <summary>Подписка и смены</summary>
        <dl>
          <dt>Подписка</dt><dd>{when(r.started)}</dd>
          <dt>Смена при подписке</dt><dd>{r.started ? who(r.arrival) : "—"}</dd>
          <dt>Следующая смена</dt><dd>{r.started ? who(r.next) : "—"}</dd>
          <dt>Первым от нас</dt><dd>{!r.firstOut ? "Нет в архиве" : mask ? "Скрыто" : (r.firstSender ?? "Без подписи") + (r.firstHi ? " · Hi" : "")}</dd>
          {r.firstOut && <><dt>Первое исходящее</dt><dd>{when(r.firstOut)}</dd></>}
          <dt>Последний онлайн</dt><dd>{when(r.online)}</dd>
        </dl>
        <small>Личные сообщения и оплаты за последний период подписки. Часы по Москве. Архив может быть неполным.</small>
      </details>
      {analysis && !mask && <details className="sf-analysis">
        <summary>Разбор диалога</summary>
        <small>{r.analysisOrigin === "review" ? `Разбор от ${day(r.reviewedAt)}` : "По правилам"}</small>
        <strong>{analysis.title}</strong><p>{analysis.reason}</p><p><ArrowRight />{analysis.action}</p>
        {analysis.evidence.map((a) => <button key={a.ref} onClick={() => p.read(a.ref)}>{a.label}<ChevronRight /></button>)}
      </details>}
    </div>
    <div className="sf-bar sf-bottom">
      <button disabled={locked} onClick={p.check} title="Личная отметка. Не считается касанием."><Check />{p.checked ? "Снять отметку" : "Просмотрено"}</button>
      <button className="sf-primary" onClick={() => p.next ? p.step(1) : p.close()}>{p.next ? "Дальше" : reading ? "К списку" : "Закрыть"}<ArrowRight /></button>
    </div>
  </aside>;
}
