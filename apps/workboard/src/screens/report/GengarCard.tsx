import { Ico } from "./icons";
import type { Row } from "./model";
import type { BoardApi } from "./useBoard";
import { cardWordsOf } from "./words";

type Card = NonNullable<Row["proposal"]>;

export function GengarCard({ api, row, card }: { api: BoardApi; row: Row; card: Card }) {
  const words = cardWordsOf(api.board, row, card);
  if (words === null) return null;
  const { own, pending, run } = api;
  const proposalId = card.id;
  const who = <span className="gc-who"><Ico name="spark" size={14} />{card.by}{words.state === "open" || words.state === "late" ? " предлагает" : ""}</span>;
  if (words.state === "superseded" || words.state === "declined") {
    return (
      <div className="gc is-no">
        <div className="gc-h">{who}<span className="gc-ch">{words.head}</span></div>
        <div className="gc-a">
          <span>{words.note}</span>
          {own && api.board.phase === "confirm" && !card.afterCounted && words.state === "declined" && (
            <button type="button" className="lk" disabled={pending} onClick={() => void run({ op: "proposal", proposalId, answer: "restore" })}>Вернуть правку</button>
          )}
        </div>
      </div>
    );
  }
  return (
    <div className="gc">
      <div className="gc-h">
        {who}<span className="gc-ch">{words.head}</span>
        {words.delta !== null && <span className="gc-d">{words.delta}</span>}
      </div>
      {words.why !== null && <p className="gc-t">{words.why}</p>}
      <div className="gc-a">
        {own && card.deltaMills < 0 && (
          <button type="button" className="btn btn--sec btn--xs" disabled={pending}
            onClick={() => void run({ op: "proposal", proposalId, answer: "accept" }, "Предложение принято")}>Принять</button>
        )}
        {own && card.deltaMills >= 0 && (
          <button type="button" className="btn btn--sec btn--xs" disabled={pending} onClick={async () => {
            if (api.board.phase === "counted") api.goOpenShift(true);
            else if (await api.reopen()) { api.setSelected(row.key); api.setMenu(row.key); }
          }}>Записать себе / пополам</button>
        )}
        {own && <button type="button" className="btn btn--sec btn--xs" disabled={pending}
          onClick={() => void run({ op: "proposal", proposalId, answer: "decline" }, "Продажа осталась как была")}>Оставить как есть</button>}
        <span>{words.note}</span>
      </div>
    </div>
  );
}
