import { useState } from "react";
import { ChartNoAxesCombined } from "lucide-react";
import { Modal, Skeleton } from "@agency_hub_core/ui";
import type { FanPulseCalibration } from "@agency_hub_core/contracts";
import { useMe } from "@/shared/useMe";
import { day } from "../sources/model.js";
import type { Figures } from "./figures.js";
import { useReach } from "./pageData.js";

const titles = {
  all: "Все обращения", early: "Пауза 2–6 дней", late: "Пауза 7–20 дней",
  paid: "Оплата за неделю", unpaid: "Без оплаты за неделю", tip: "Были чаевые",
  active: "От 4 дней общения", sparse: "До 4 дней общения",
};
const rules = {
  pulse: "Дольше личной нормы, от 3 дней", fixed3: "От 3 дней", fixed7: "От 7 дней",
  personal: "От 1,5 обычного интервала", early: "Из первой строки до 7 дней",
} as const;
function fraction(hit: number, count: number) {
  return count ? hit + " из " + count + (count < 10 ? "" : " · " + Math.round(100 * hit / count) + "%") : "—";
}
type Result = FanPulseCalibration["windows"][number]["total"];
const rate = (r: Result) => fraction(r.replies, r.attempts);
const tabs = { reach: "Контакт с базой", rhythm: "Старые правила", restart: "Возвраты китов", payment: "Пауза после оплаты" };

function Signals({ data }: { data: FanPulseCalibration }) {
  return <>
    <p>Восемь недель разбили пополам. Каждую неделю смотрим, кто попал бы в группу по каждому правилу и кто из них молчал ещё семь дней.</p>
    <div><table><thead><tr><th>Правило</th><th>Первые 4 недели</th><th>Последние 4 недели</th></tr></thead>
      <tbody>{(Object.keys(rules) as (keyof typeof rules)[]).map((key) => <tr key={key}>
        <th>{rules[key]}</th>{data.weeks.map((w, index) => <td key={index}>{fraction(w[key][1]!, w[key][0]!)}</td>)}
      </tr>)}
      <tr><th>Без отбора</th>{data.weeks.map((w, index) => <td key={index}>{fraction(w.silent, w.observations)}</td>)}</tr>
      </tbody></table></div>
    <p>Слева и справа соответственно {data.weeks.map((w) => w.fans).join(" и ")} разных фанов. Один человек может попасть в несколько недель.
      Считаем только на данных, известных к началу недели, при трёх интервалах общения и паузе не больше 21 дня.</p>
  </>;
}

function Returns({ data }: { data: FanPulseCalibration }) {
  return <>
    <p>Из скольких первых личных обращений после паузы фан ответил за 48 часов. К моменту обращения он уже потратил от $600.</p>
    <div><table><thead><tr><th>Условие</th><th>Всего</th><th>Людей</th><th>До {day(data.cut)}</th><th>С {day(data.cut)}</th></tr></thead>
      <tbody>{data.windows.map((w) => <tr key={w.group}><th>{titles[w.group]}</th>
        <td>{rate(w.total)}</td><td>{w.total.members}</td><td>{rate(w.before)}</td><td>{rate(w.after)}</td>
      </tr>)}</tbody></table></div>
    <p>Период с {day(data.from)} до {day(data.until)}. Неоднозначных случаев исключили · {data.excluded}.
      Ссылки на сбор не считаем личными обращениями. Если сбор мог повлиять на ответ, исключаем попытку из расчёта.
      Дни общения считаются за 28 дней до обращения. Группы пересекаются. Прочерк означает, что подходящих случаев нет.</p>
  </>;
}

function Payments({ data }: { data: FanPulseCalibration }) {
  const [turns, setTurns] = useState(true);
  const [wait, setWait] = useState(7);
  const grid = data.paymentTests.filter((r) => r.turns === turns);
  const current = grid.find((row) => row.days === wait);
  if (!current) return <p>Пока нет завершённых недель для проверки.</p>;
  return <>
    <p>Как часто фан сам писал или покупал до нового сообщения команды. Берём первый случай долгой паузы на человека за пять полных недель до {day(data.sunday)}.</p>
    <div className="fp-study-tabs">
      <button aria-pressed={turns} onClick={() => setTurns(true)}>Один заход команды</button>
      <button aria-pressed={!turns} onClick={() => setTurns(false)}>До двух реплик</button>
    </div>
    <div className="fp-study-tabs">{grid.map((r) => <button key={r.days} aria-pressed={wait === r.days}
      onClick={() => setWait(r.days)}>{r.days ? r.days + " д" : "Без паузы"}</button>)}</div>
    <div><table><thead><tr><th>Фан первым</th><th>Команда первой</th><th>Тишина</th><th>Совпали</th></tr></thead>
      <tbody><tr><td>{fraction(current.fanFirst, current.members)}</td><td>{current.teamFirst}</td>
        <td>{current.quiet}</td><td>{current.tied}</td></tr></tbody></table></div>
    <p>Фан вернулся первым за первые три недели · {fraction(current.earlierFirst, current.earlier)}.
      За последние две · {fraction(current.laterFirst, current.later)}. За следующие семь суток писали {current.replied}, покупали или давали чаевые {current.paid}.</p>
    <p>Это сравнение исторических правил. Срок текущей проверки виден в карточке фана.</p>
  </>;
}

type Reach = NonNullable<FanPulseCalibration["reach"]>;
function Contacts({ report: r, mask }: { report: Reach; mask: boolean }) {
  function line(name: string, value: Reach["total"], key: string | null) {
    return <tr key={JSON.stringify(key)}><th scope="row">{name}</th>
      <td>{value.fans}</td><td>{value.returned}</td><td>{value.attempts}</td><td>{value.replies}</td><td>{value.pending}</td></tr>;
  }
  return <>
    <p>В приоритете {r.priority} · До срока {r.waiting} · Давние чаты {r.backlog} · Сверить архив {r.archiveChecks}</p>
    <strong>Личные обращения за 30 дней · с {day(r.from)}</strong>
    <div><table aria-label="Результаты личных обращений">
      <thead><tr><th>Команда</th><th>Фанов</th><th>Ответили</th><th>Попыток</th><th>С ответом</th><th>Ещё ждём</th></tr></thead>
      <tbody>
        {line("Всего", r.total, "@total")}
        {!mask && r.team.map((t) => line(t.name ?? "Без подписи", t, t.name))}
      </tbody>
    </table></div>
    <p>Для расчёта хватило данных по {r.eligible} чатам. Учитываем первое личное сообщение после 72 часов тишины на этой странице.
      Рассылки, ссылки и платные сообщения в попытки не входят.</p>
    <p>«Ответили» — сколько разных фанов ответили в течение 72 часов. «С ответом» — сколько попыток получили такой ответ.
      «Ещё ждём» — время на ответ не истекло. Один фан может быть у нескольких чаттеров, в итоге он учтён один раз.</p>
  </>;
}

export function PulseStudy({ calibration: data, figures, page, user, mask }: {
  calibration: FanPulseCalibration | null; figures: Figures; page: string; user: number; mask: boolean;
}) {
  const { isOwner } = useMe();
  const [open, show] = useState(false);
  const [picked, select] = useState<keyof typeof tabs>();
  const owners = isOwner && !!data && !data.reach;
  const asked = useReach(user, page, open && owners);
  const reach = data?.reach ?? asked.data;
  const hasReach = !!reach || (owners && asked.data === undefined);
  const tab = picked ?? (hasReach ? "reach" : "rhythm");
  if (!data) return null;
  const { all = 0, risk = 0, whaleRisk = 0 } = figures.counts;
  return <>
    <button className="fp-study-button" onClick={() => show(true)} title="Статистика реактивации страницы" aria-label="Статистика Пульса">
      <ChartNoAxesCombined size={17} /><span>Статистика</span>
    </button>
    {open && <Modal title={"Реактивация · " + page} size="wide" onClose={() => show(false)}>
      <div className="fp-study">
        <p>Видимых спендеров · {all} · По сроку · {risk} · Из них китов · {whaleRisk}</p>
        <div className="fp-study-tabs">{(Object.keys(tabs) as (keyof typeof tabs)[]).filter((key) => key !== "reach" || hasReach).map((key) =>
          <button key={key} aria-pressed={tab === key} onClick={() => select(key)}>{tabs[key]}</button>)}</div>
        {tab === "reach" && reach ? <Contacts report={reach} mask={mask}/>
          : tab === "reach" && asked.isError ? <p>Не удалось загрузить <button onClick={() => void asked.refetch()}>Повторить</button></p>
          : tab === "reach" && hasReach ? <Skeleton height={220} width="100%" />
          : tab === "rhythm" || tab === "reach" ? <Signals data={data}/> : tab === "restart" ? <Returns data={data}/> : <Payments data={data}/>}
        <small>Только архив этой страницы с доступной историей. Показываем наблюдения. По ним нельзя установить, что стало причиной ответа.</small>
      </div>
    </Modal>}
  </>;
}
