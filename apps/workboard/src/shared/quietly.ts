import { queryClient } from "./hub.js";

/** Not on a connection paid for by the megabyte, nor on one so slow that the open screen needs all of it. */
function roomAhead(): boolean {
  const { connection } = navigator as Navigator & { connection?: { saveData?: boolean; type?: string; effectiveType?: string } };
  return connection === undefined
    || (connection.saveData !== true && connection.type !== "cellular" && (connection.effectiveType ?? "4g") === "4g");
}

const AGAIN_MS = 500;

const whenIdle = (then: () => void) => (typeof requestIdleCallback === "function" ? requestIdleCallback(then, { timeout: 2000 }) : window.setTimeout(then, 200));
const notIdle = (id: number) => (typeof cancelIdleCallback === "function" ? cancelIdleCallback(id) : window.clearTimeout(id));

/**
 * What may be wanted next, one load after another while the page has nothing else to do: never beside a read, in a hidden
 * tab or after a load that did not come (false). Answers what calls the rest off.
 */
export function quietly(loads: ReadonlyArray<() => Promise<boolean>>, firstMs: number): () => void {
  const left = [...loads];
  let timer = 0;
  let idle = 0;
  let over = false;
  const wait = (ms: number) => { timer = window.setTimeout(look, ms); };
  const look = () => {
    if (document.visibilityState !== "visible") document.addEventListener("visibilitychange", look, { once: true });
    else if (queryClient.isFetching() > 0) wait(AGAIN_MS);
    else idle = whenIdle(() => void next());
  };
  const next = async () => {
    const load = left.shift();
    if (load === undefined || !roomAhead()) return;
    if (await load() && !over) look();
  };
  wait(firstMs);
  return () => {
    over = true;
    window.clearTimeout(timer);
    notIdle(idle);
    document.removeEventListener("visibilitychange", look);
  };
}
