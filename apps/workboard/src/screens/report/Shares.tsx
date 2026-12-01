import { usd, type Game } from "./model";

/**
 * A sale's shares, one look in the card, the draft's menu and «Отдать…»: the bar (the person's own clay first, the first
 * colleague's grey, the others' lighter; 2 px of air between the parts, a 1% part never vanishes) and the holders with
 * their percent and money. Hub's numbers only.
 */
type Share = Game["shares"][number];

/** The person's own first, then the others by their percent (Hub's order already). */
const ordered = (shares: readonly Share[]) => [...shares].filter((share) => share.percent > 0).sort((a, b) => Number(b.mine) - Number(a.mine));
/** The swatch of a holder: the person's own, the first colleague, the rest. */
const swatchesOf = (shares: readonly Share[]): Map<number, string> => {
  const out = new Map<number, string>();
  let others = 0;
  for (const share of ordered(shares)) out.set(share.userId, share.mine ? "s-me" : others++ === 0 ? "s-to" : "s-3");
  return out;
};

export function ShareBar({ shares, big = false }: { shares: readonly Share[]; big?: boolean }) {
  const swatch = swatchesOf(shares);
  return (
    <div className={`sb${big ? " is-8" : ""}`} aria-hidden="true">
      {ordered(shares).map((share) => <i key={share.userId} className={swatch.get(share.userId)} style={{ flexGrow: share.percent }} />)}
    </div>
  );
}

export function Holders({ shares }: { shares: readonly Share[] }) {
  const swatch = swatchesOf(shares);
  return (
    <div className="hd">
      {ordered(shares).map((share) => (
        <span key={share.userId}><i className={swatch.get(share.userId)} />{share.mine ? "Вы" : share.forms.nom} <b>{share.percent}%</b> · {usd(share.mills)}</span>
      ))}
    </div>
  );
}
