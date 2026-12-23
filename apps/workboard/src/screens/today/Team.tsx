import { Link } from "react-router";
import type { KernelOperationResponse } from "@agency_hub_core/contracts";
import { Skeleton } from "@agency_hub_core/ui";
import { useSectionPath } from "@/shared/links";
import { part, PartPlace } from "@/shared/part";
import { useToday } from "./data";

/**
 * «Сегодня» of whoever leads a team (products plan §2.3, §3): the owner every team (the teams without a lead named at
 * the top: their matters are his), a team lead and a chatter who leads by the records their teams. Who is on a shift,
 * whom the schedule names and is not on one, the reports that wait, what to decide, yesterday's shifts without a note,
 * customs by the board's three numbers, the schedule's gaps of the next three days. A lead's first days: the card «Первый день». Hub cuts
 * all of it to the viewer's teams (`workboardToday`); no money of people anywhere.
 */

type Team = NonNullable<KernelOperationResponse<"workboardToday">["team"]>;

/** «Что вы решаете» (products plan §11 p.1): everything about the chats' work that is not the agency's money. */
const DECIDES = [
  "Чья продажа, когда чаттеры не договорились",
  "Несогласие чаттера с правкой Генгара",
  "Подмена и опоздание",
  "Вопросы чаттеров: скидка, бесплатная отправка, цена кастома",
  "Карточка кастома и отдача в съёмку",
];

function FirstDay({ team }: { team: Team }) {
  const shifts = useSectionPath("shifts");
  const names = team.teams.map((one) => one.name);
  return (
    <section className="today-card today-card--wide today-first" aria-labelledby="today-first">
      <h2 className="today-card__title" id="today-first">Первый день</h2>
      <div className="today-first__cols">
        <div>
          <h3 className="today-first__head">Ваши команды</h3>
          {names.length === 0 ? <p>Вам пока не назначили команду. Это делает владелец.</p> : <p>{names.join(", ")}</p>}
        </div>
        <div>
          <h3 className="today-first__head">Что вы решаете</h3>
          <ul className="today-first__list">{DECIDES.map((line) => <li key={line}>{line}</li>)}</ul>
          <p className="ui-muted">Общак, «мимо площадки», выплаты и ставки решает владелец.</p>
        </div>
        <div>
          <h3 className="today-first__head">С чего начать</h3>
          <ol className="today-first__list">
            <li><Link className="wt-link" to="/waiting">Ждут вас</Link>: что ждёт вашего слова</li>
            <li><Link className="wt-link" to={shifts}>Смены</Link>: кто работал вчера и как</li>
            <li>Разборы вчерашних смен ниже: заметка чаттеру</li>
          </ol>
        </div>
      </div>
    </section>
  );
}

const Owner = part(() => import("./Owner"));

/** «Команда сегодня» with the board it draws first: one wait, not one after another. */
export async function teamReady() {
  await Owner.load();
  return { default: TeamToday };
}

export function TeamToday() {
  const today = useToday();
  const team = today.data?.team ?? null;
  if (!today.isPending && team === null) return null;
  // The board reads its own numbers beside the teams, not after them.
  return <>
    {team?.firstDay && <FirstDay team={team} />}
    <PartPlace fallback={<Skeleton height={352} radius={16} />}><Owner team={team ?? undefined} now={today.data?.serverNow} /></PartPlace>
  </>;
}
