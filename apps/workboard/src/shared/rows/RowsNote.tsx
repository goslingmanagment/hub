import { freshWords } from "./status.js";
import { useFresh } from "./useBuilt.js";

/**
 * What is to be said of the age of what is on the screen: a dot while it is being computed, a line when it may be old, and
 * nothing at all most of the time. It stands in the bar over the screen; `floating` — over the screen's foot, where there is
 * no bar (a phone, the full window, a report's board: site.css).
 */
export function RowsNote({ floating = false }: { floating?: boolean }) {
  const fresh = useFresh();
  const words = freshWords(fresh);
  if (words === "") return null;
  return (
    <span className={`wb-note${floating ? " wb-note--floating" : ""}`} data-state={fresh.state} role="status" title={words}>
      <span>{words}</span>
    </span>
  );
}
