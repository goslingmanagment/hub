import { kernelOperations } from "@kernel/sdk";

/** Between the attempts: a deploy takes Hub away for 2–3 seconds. */
const PAUSES_MS = [300, 700, 1_500, 3_000] as const;
/** After so long from the first of them the screen says that Hub did not answer. */
const LONGEST_MS = 6_000;
/** Their readers ask again by themselves (rows/feed.ts, rows/load.ts, rows/tab.ts). */
const OWN_PACE: ReadonlySet<string> = new Set([kernelOperations.workboardRows, kernelOperations.workboardStream].map(({ path }) => path));

/** Nginx's answer in place of Hub's. One of Hub's own, a 503 of what is still being counted too, is the answer to whoever asked. */
const hubAway = ({ status, headers }: Response) =>
  (status === 502 || status === 503 || status === 504) && headers.get("content-type")?.includes("json") !== true;

/** `Retry-After`: seconds, or a moment. */
function askedToWait(response: Response | null): number {
  const said = response?.headers.get("retry-after") ?? "0";
  return (/^\d+$/.test(said) ? Number(said) * 1_000 : Date.parse(said) - Date.now()) || 0;
}

const pause = (ms: number, signal: AbortSignal | null | undefined) => new Promise<void>((resolve, reject) => {
  const cut = () => {
    clearTimeout(timer);
    reject(signal!.reason as Error);
  };
  const timer = setTimeout(() => {
    signal?.removeEventListener("abort", cut);
    resolve();
  }, ms);
  signal?.addEventListener("abort", cut, { once: true });
});

/**
 * `fetch` whose reads (GET alone: one of Hub writes nothing) are asked for again while Hub is away: a refused connection or
 * nginx's answer in its place. Whatever writes goes once, whatever comes of it.
 */
export const steady = (send: typeof fetch): typeof fetch => async (input, init) => {
  if (typeof input !== "string" || (init?.method ?? "GET") !== "GET" || OWN_PACE.has(input.split("?")[0]!)) return send(input, init);
  const until = Date.now() + LONGEST_MS;
  for (let attempt = 0; ; attempt += 1) {
    let answer: Response | null = null;
    let refused: TypeError | null = null;
    try {
      answer = await send(input, init);
    } catch (error) {
      // What `fetch` throws of the network; everything else, a read cut short too, is somebody's word.
      if (!(error instanceof TypeError)) throw error;
      refused = error;
    }
    if (answer !== null && !hubAway(answer)) return answer;
    const wait = Math.max(PAUSES_MS[attempt] ?? Infinity, askedToWait(answer));
    if (Date.now() + wait > until) {
      if (answer === null) throw refused!;
      return answer;
    }
    void answer?.body?.cancel();
    await pause(wait, init?.signal);
  }
};
