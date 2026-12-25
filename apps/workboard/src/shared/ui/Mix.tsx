import { KINDS, KIND_OF } from "@agency_hub_core/ui/people/words";
import { percent, money } from "@/shared/format";
const segments = KINDS.map((k) => k.kind);
type SaleKind = (typeof segments)[number];
const palette = ["peach", "blue", "purple", "mint"];

export function Mix({ parts, base }: { parts: Partial<Record<SaleKind, number>> | null; base: number | null }) {
  if (!parts || !base) return <p className="rSub">В этом срезе нет продаж.</p>;
  const nonzero = segments.filter((k) => !!parts[k]!);
  return (
    <>
      <div className="rMixBar">
        {nonzero.map((k) => (
          <i
            key={k}
            className={palette[segments.indexOf(k)]}
            style={{ width: Math.min(100, Math.max(0, (100 * parts[k]!) / base)) + "%" }}
          />
        ))}
      </div>
      {nonzero.map((k) => (
        <div className="rMixRow" key={k}>
          <i className={"dot " + palette[segments.indexOf(k)]} />
          <span>{KIND_OF[k].label}</span>
          <small>{percent(parts[k]!, base, 0)}</small>
          <b>{money(parts[k]!)}</b>
        </div>
      ))}
    </>
  );
}
