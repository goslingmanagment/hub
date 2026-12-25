import { useEffect } from "react";
import { useLocation, useSearchParams } from "react-router";

/** What the review writes into the address; the rest of it (the period, the page) is left as it is. */
const CHOICES = ["review", "chat", "msg", "page", "mode", "during", "part", "bin", "show", "span", "tempo", "q"];
const PAUSE_MS = 200;

/**
 * Writes what is chosen into the address once the choosing pauses: a held J steps through thirty chats and writes one.
 * It alone follows the address, so that a write draws neither the chart nor the chats. A press writes at once what still
 * waits: a link followed or copied by it is of the chat on the screen. Left before that, it writes nothing, for the
 * address is of another screen by then.
 */
export function AddressSync({ chosen }: { chosen: string }) {
  const [query, write] = useSearchParams();
  const location = useLocation();
  useEffect(() => {
    const next = new URLSearchParams(query);
    for (const key of CHOICES) next.delete(key);
    for (const [key, value] of new URLSearchParams(chosen)) next.set(key, value);
    if (next.toString() === query.toString()) return;
    const save = () => {
      stop();
      write(next, { replace: true, preventScrollReset: true, state: location.state as unknown });
    };
    const timer = window.setTimeout(save, PAUSE_MS);
    document.addEventListener("pointerdown", save, true);
    const stop = () => {
      window.clearTimeout(timer);
      document.removeEventListener("pointerdown", save, true);
    };
    return stop;
  }, [chosen, query, write, location.state]);
  return null;
}
