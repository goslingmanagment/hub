import type { ReactNode } from "react";
import { useLocation } from "react-router";
import { Money } from "@agency_hub_core/ui";
import { formatCount } from "@agency_hub_core/ui/format";
import type { ReviewIndex } from "./data.js";

/** The sales' hint: one row per source with its money, then what is near the shift but not its. */
export function salesHint(index: ReviewIndex): ReactNode {
  const { money, totals } = index;
  const { origins } = money;
  const sum = (list: ReadonlyArray<{ netMills: number }>) => list.reduce((total, one) => total + one.netMills, 0);
  const names = (list: ReadonlyArray<{ name: string }>) => list.map((one) => one.name).join(", ");
  const rows: Array<{ key: string; label: string; mills: number }> = [
    { key: "own", label: "свои", mills: origins.own },
    { key: "colleague", label: `PPV коллег${origins.colleaguePpv.length > 0 ? ` (${names(origins.colleaguePpv)})` : ""}`, mills: sum(origins.colleaguePpv) },
    { key: "noauthor", label: "PPV без автора", mills: origins.noAuthorPpv },
    { key: "other", label: `последним писал другой${origins.otherWrote.length > 0 ? ` (${names(origins.otherWrote)})` : ""}`, mills: sum(origins.otherWrote) },
    { key: "nobody", label: "фану 48 ч никто не писал", mills: origins.nobodyWrote },
    { key: "post", label: "чаевые под постом", mills: origins.postTip },
    { key: "campaign", label: "Campaign", mills: origins.campaign },
  ].filter((row) => row.mills > 0);
  const around = [
    money.beforeNetMills > 0 ? { key: "before", label: "до смены, ничьи", mills: money.beforeNetMills } : null,
    money.withoutShiftNetMills !== 0 ? { key: "without", label: "в этот день без смены, по решению", mills: money.withoutShiftNetMills } : null,
    ...money.notCounted.map((one) => ({ key: `home-${one.label}`, label: `в смену, ${one.label}`, mills: one.netMills })),
    ...money.later.map((one) => ({
      key: `later-${one.tail ?? one.holder ?? ""}`,
      label: `PPV смены куплены позже, ${one.tail ?? (one.holder === null ? "ничьи" : `у ${one.holder}`)}`,
      mills: one.netMills,
    })),
  ].filter((row) => row !== null);
  return (
    <span className="review-money">
      <span className="review-money__lead">Продажи страниц смены после комиссии, пока она их держала{totals.ppvSent > 0 ? `; платных куплено ${formatCount(totals.ppvBought)} из ${formatCount(totals.ppvSent)}` : ""}.</span>
      {totals.ppvSent > 0 && (
        <span className="review-money__rows">
          <span className="review-money__head">Цена PPV, средняя</span>
          <span className="review-money__row">отправленных{totals.ppvSentAveragePriceMills === null ? <span>уточняется</span> : <Money mills={totals.ppvSentAveragePriceMills} />}</span>
          <span className="review-money__row">купленных{totals.ppvBought === 0 ? <span>покупок пока нет</span>
            : totals.ppvBoughtAveragePriceMills === null ? <span>цена уточняется</span> : <Money mills={totals.ppvBoughtAveragePriceMills} />}</span>
          {totals.abandonedPpv > 0 && <span className="review-money__row">брошенных PPV (час без добивки)<span>{formatCount(totals.abandonedPpv)}</span></span>}
        </span>
      )}
      {rows.length > 0 && (
        <span className="review-money__rows">
          {rows.map((row) => (
            <span key={row.key} className="review-money__row">{row.label}<Money mills={row.mills} /></span>
          ))}
        </span>
      )}
      {money.split.bothNetMills > 0 && <span className="review-money__note">Из них <Money mills={money.split.bothNetMills} /> засчитано и коллеге.</span>}
      {around.length > 0 && (
        <span className="review-money__rows">
          <span className="review-money__head">Не в продажах смены</span>
          {around.map((row) => <span key={row.key} className="review-money__row">{row.label}<Money mills={row.mills} /></span>)}
        </span>
      )}
    </span>
  );
}

/** `?font=system`: the screen in the system's font, for comparing pictures. */
export function useFontClass(): string | null {
  const location = useLocation();
  return new URLSearchParams(location.search).get("font") === "system" ? "review-content--system" : null;
}
