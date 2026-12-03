/**
 * The board's saves in their order, without React: the writes of one board (data.ts `useBoardWrite`) and one field of
 * «Комментарий для следующей смены» (Memo.tsx).
 */

/**
 * The order of one board's writes. Each write answers with the whole board as Hub has it after that write: an answer
 * older than the one shown never replaces it, and when writes crossed (one sent while another was on its way) the board
 * is read again once the last of them has ended, whichever of them Hub took last.
 */
export interface WriteOrder {
  /** A write goes out: its number. */
  start(): number;
  /** A write ended (answered or failed): `show` — its board is the newest yet; `reread` — read the board again now. */
  end(serial: number): { show: boolean; reread: boolean };
}

export function writeOrder(): WriteOrder {
  let sent = 0;
  let shown = 0;
  let open = 0;
  let crossed = false;
  return {
    start() {
      open += 1;
      if (open > 1) crossed = true;
      sent += 1;
      return sent;
    },
    end(serial) {
      open = Math.max(0, open - 1);
      const show = serial > shown;
      if (show) shown = serial;
      const reread = open === 0 && crossed;
      if (reread) crossed = false;
      return { show, reread };
    },
  };
}

/**
 * Saves on their way that a later press waits for. A sale's comment closed by Enter saves while its field is already
 * gone: «Сдать смену» pressed in that moment signs only once the save answered, and a failed save holds it back.
 */
export interface InFlight {
  /** A save goes out: its answer as it comes, a failure false. */
  track(save: Promise<boolean>): Promise<boolean>;
  /** Every save on its way has answered: true — Hub took them all (or none was on its way). */
  settled(): Promise<boolean>;
}

export function inFlight(): InFlight {
  const saves = new Set<Promise<boolean>>();
  return {
    track(save) {
      const mine: Promise<boolean> = save.catch(() => false).finally(() => saves.delete(mine));
      saves.add(mine);
      return mine;
    },
    async settled() {
      return (await Promise.all([...saves])).every(Boolean);
    },
  };
}

/**
 * One comment field's saves: what is typed goes to Hub one save at a time, in order, and counts as saved only once Hub
 * took it (a failed save is sent again by the next flush). Hub's comment read again never replaces what is typed and not
 * saved yet, nor a field in use or with a save on its way.
 */
export interface MemoSaver {
  /** The field's text now. */
  type(text: string): void;
  /** Send what is typed, after any save on its way: true — Hub has it (or there was nothing to send). */
  flush(): Promise<boolean>;
  /**
   * Hub's comment as read: the text the field takes, or null — the field keeps its own. `busy` — the field is focused
   * or its pause before a save runs.
   */
  read(hub: string, busy: boolean): string | null;
}

export function memoSaver(save: (text: string) => Promise<boolean>, initial: string): MemoSaver {
  /** What Hub has, as far as the field knows. */
  let last = initial;
  let typed = initial;
  let sending = 0;
  let queue: Promise<unknown> = Promise.resolve();
  return {
    type(text) {
      typed = text;
    },
    flush() {
      const next = queue.then(async () => {
        if (typed === last) return true;
        const text = typed;
        sending += 1;
        try {
          const ok = await save(text);
          if (ok) last = text;
          return ok;
        } finally {
          sending -= 1;
        }
      });
      queue = next.catch(() => undefined);
      return next.catch(() => false);
    },
    read(hub, busy) {
      if (hub === typed) {
        last = hub;
        return null;
      }
      if (busy || sending > 0 || typed !== last) return null;
      typed = hub;
      last = hub;
      return hub;
    },
  };
}
