import type { Tone } from "../components/Badge.js";
import type { StatusWord } from "../statusWords.js";

/** A state in one word from statusWords.ts. A state, not a button: what to do
 *  about it is a button beside it. `bare` drops the fill for a tight row. */
export function StatusBadge({ status, tone, children, bare = false, title }: {
  status?: StatusWord;
  tone?: Tone;
  children?: string;
  bare?: boolean;
  title?: string | undefined;
}) {
  const shownTone = status?.tone ?? tone;
  return (
    <span className={["badge", shownTone ? `badge-${shownTone}` : "", bare ? "badge-bare" : ""].filter(Boolean).join(" ")} title={title}>
      {status?.word ?? children}
    </span>
  );
}
