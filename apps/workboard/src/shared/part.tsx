import { Suspense, lazy, useLayoutEffect, useReducer, type ComponentType, type LazyExoticComponent, type ReactNode } from "react";

/**
 * A part of a screen loaded on its first use: `React.lazy` and `Suspense` without two waits of theirs.
 *
 * - React holds back what comes after a placeholder until 300 ms have passed since the last one was drawn (its
 *   FALLBACK_THROTTLE_MS, for `Suspense` retries alone). The code of a part is often there within a frame, and the screen's
 *   reads start only once it is drawn: every part inside a part cost a third of a second. `PartPlace` draws again by an
 *   ordinary update as soon as the code has come, and an ordinary update is not held back.
 * - A part already loaded (`load`, called ahead) is drawn at once, with no placeholder at all.
 */

const coming = new Set<Promise<unknown>>();

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- React.lazy's own bound: any component.
export type Part<C extends ComponentType<any>> = LazyExoticComponent<C> & { load: () => Promise<unknown> };

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- React.lazy's own bound: any component.
export function part<C extends ComponentType<any>>(load: () => Promise<{ default: C }>): Part<C> {
  let loaded: { default: C } | null = null;
  let asked: Promise<{ default: C }> | null = null;
  const ask = () => {
    if (asked !== null) return asked;
    const promise = load().then((module) => (loaded = module));
    asked = promise;
    coming.add(promise);
    const over = () => coming.delete(promise);
    // A load that failed may be asked for again.
    promise.then(over, () => {
      over();
      asked = null;
    });
    return promise;
  };
  // React reads a `then` that answers at once as a part that is here: nothing waits, no placeholder is drawn.
  const here = (module: { default: C }) => ({ then: (answer: (module: { default: C }) => void) => answer(module) }) as unknown as Promise<{ default: C }>;
  return Object.assign(lazy(() => (loaded === null ? ask() : here(loaded))), { load: ask });
}

/** Where a part stands: `fallback` until its code comes. */
export function PartPlace({ fallback, children }: { fallback: ReactNode; children: ReactNode }) {
  const [, draw] = useReducer((times: number) => times + 1, 0);
  return <Suspense fallback={<>{fallback}<Coming then={draw} /></>}>{children}</Suspense>;
}

/** Stands beside a placeholder: says when everything asked for so far has come. */
function Coming({ then }: { then: () => void }) {
  useLayoutEffect(() => {
    let waiting = true;
    void Promise.allSettled(coming).then(() => {
      if (waiting) then();
    });
    return () => {
      waiting = false;
    };
  }, [then]);
  return null;
}
