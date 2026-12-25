import { KINDS, KIND_OF } from "@agency_hub_core/ui/people/words";
import { percent, money } from "@/shared/format";
import "./mix.css";
const segments = KINDS.map((k) => k.kind);
type SaleKind = (typeof segments)[number];
const tones = ["tone-accent", "tone-blue", "tone-purple", "tone-good"];

/** What the sales are made of: a bar of their kinds, and a line for each. */
export function Mix({ parts, base }: { parts: Partial<Record<SaleKind, number>> | null; base: number | null }) {
  if (!parts || !base) return <p className="wb-mix__none">В этом срезе нет продаж.</p>;
  const nonzero = segments.filter((k) => !!parts[k]!);
  return (
    <>
      <div className="wb-mix__bar">
        {nonzero.map((k) => (
          <i
            key={k}
            className={tones[segments.indexOf(k)]}
            style={{ width: Math.min(100, Math.max(0, (100 * parts[k]!) / base)) + "%" }}
          />
        ))}
      </div>
      {nonzero.map((k) => (
        <div className="wb-mix__row" key={k}>
          <i className={"tone-dot " + tones[segments.indexOf(k)]} />
          <span>{KIND_OF[k].label}</span>
          <small>{percent(parts[k]!, base, 0)}</small>
          <b>{money(parts[k]!)}</b>
        </div>
      ))}
    </>
  );
}
