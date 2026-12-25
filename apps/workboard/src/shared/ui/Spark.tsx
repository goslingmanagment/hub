export const maxOf = (xs: number[]) => Math.max(0, ...xs);
export const clamp = (x: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, x));
export const xAt = (i: number, n: number) => ((i + 0.5) / n) * 1000;
export const yAt = (v: number, h: number) => 64 - 61 * clamp(v / h, 0, 1);
export type Values = readonly (number | null)[];
export function path(xs: Values, h: number, n: number, fill = false) {
  let d = "",
    a = -1,
    b = -1;
  function end() {
    if (a >= 0 && fill) d += " L" + xAt(b, n).toFixed(2) + " 64 L" + xAt(a, n).toFixed(2) + " 64 Z ";
    a = -1;
  }
  for (let i = 0; i < Math.min(n, xs.length); i++) {
    const v = xs[i];
    if (v == null) {
      end();
      continue;
    }
    d += (a < 0 ? "M" : "L") + xAt(i, n).toFixed(2) + " " + yAt(v, h).toFixed(2) + " ";
    if (a < 0) a = i;
    b = i;
  }
  end();
  return d;
}
export function Spark({ values, ink }: { values: Values; ink: string }) {
  const top = maxOf(values.map((v) => v ?? 0)) || 1;
  return (
    <svg className="rSpark" width="90" height="27" viewBox="0 0 1000 67" preserveAspectRatio="none" style={{ color: ink }} aria-hidden>
      <path d={path(values, top, values.length, true)} fill="currentColor" opacity=".09" />
      <path
        d={path(values, top, values.length)}
        fill="none"
        stroke="currentColor"
        vectorEffect="non-scaling-stroke"
        strokeWidth="1.6"
        strokeLinejoin="round"
        strokeLinecap="round"
      />
    </svg>
  );
}
