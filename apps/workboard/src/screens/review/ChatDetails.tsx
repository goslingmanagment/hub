import type { ReactNode } from "react";
import { Money, Tooltip } from "@agency_hub_core/ui";
import { formatCount, formatTimeOfDay } from "@agency_hub_core/look/format";
import { KIND_OF } from "@agency_hub_core/ui/people/words";
import type { ReviewChatRow, ReviewShift } from "./data.js";

/** What is known of one chat of the shift, in a line: its page, the fan's money, and who else wrote there. */
export function ChatDetails({ row, shift }: { row: ReviewChatRow; shift: ReviewShift }) {
  const about: ReactNode[] = [<span key="page" className="review-page-text">{row.pageLabel}</span>];
  if (row.lifetimeNetMills !== null) about.push(row.lifetimeNetMills > 0 ? <span key="life">всего <Money mills={row.lifetimeNetMills} /></span> : <span key="life">не платил</span>);
  if (row.shiftNetMills > 0) about.push(<span key="shift">в смену <Money mills={row.shiftNetMills} /></span>);
  // A purchase shared with a colleague, each on its own: which one of the chat counts its share alone.
  for (const split of row.splits) {
    about.push(
      <span key={`split-${split.saleRef}`}>
        {KIND_OF[split.kind].one.toLowerCase()} в {formatTimeOfDay(split.at)}: доля <Money mills={split.shareMills} /> из <Money mills={split.netMills} />
      </span>,
    );
  }
  if (row.othersNetMills > 0) {
    about.push(
      <Tooltip key="others" content="Продажи этому фану в смену, которые засчитаны не этой смене: коллеге, который писал фану последним или держал страницу, или ни одной смене.">
        <span className="review-details__nobody">ещё <Money mills={row.othersNetMills} /> не в смене</span>
      </Tooltip>,
    );
  }
  if (row.colleagues.length > 0) {
    const colleagues = row.colleagues.map((one) => `${one.name} (${formatCount(one.messages)})`).join(", ");
    about.push(<span key="colleagues" className={row.mine === 0 ? "review-details__nobody" : undefined}>{row.mine === 0 ? `только ${colleagues}` : `ещё ${colleagues}`}</span>);
  } else if (row.mine === 0 && row.kind !== "waiting") {
    about.push(<span key="nobody" className="review-details__nobody">сообщений {shift.username} нет</span>);
  }

  return <>{about.flatMap((part, index) => (index === 0 ? [part] : [<span key={`s${index}`} aria-hidden> · </span>, part]))}</>;
}
