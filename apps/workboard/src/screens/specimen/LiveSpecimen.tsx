import { Card, Section } from "@agency_hub_core/ui";
import { shiftLiveWithoutItems, type LiveShift } from "@agency_hub_core/contracts";
import { ShiftLiveView } from "@/shared/ShiftLive";

/**
 * «Сейчас» of a shift going on (`ShiftLive`) in its states: a full session with the fans named, nothing waits, a fan
 * who wrote again before 20 minutes, a narrow session (the counts alone) and a page whose data is late, each whole and
 * as the going card's line. Invented data, no request.
 */

const MIN = 60;

const base: Pick<LiveShift, "key" | "startedAt" | "pages"> = {
  key: "4:2026-11-20T09:00:00.000Z",
  startedAt: "2026-11-20T09:00:00.000Z",
  pages: ["mia-1", "mia-2"],
};

const pace = { hourMedianSeconds: 2 * MIN + 10, hourReplies: 14, shiftMedianSeconds: 3 * MIN + 5, shiftReplies: 61 };

export const LIVE_FULL: LiveShift = {
  ...base,
  threshold: { leftMinutes: 25, leftMessages: 12 },
  ppv: {
    count: 4, chats: 3, oldestSeconds: 92 * MIN, fanActive: 2, twoInRowChats: 1,
    items: [
      { pageLabel: "mia-1", platform: "fansly", conversationRef: "700000000000000101", fanName: "Jake", ppvs: 2, oldestSeconds: 92 * MIN, fanWrote: true, fanOnline: true, twoInRow: true },
      { pageLabel: "mia-2", platform: "onlyfans", conversationRef: "700000102", fanName: "Tom R.", ppvs: 1, oldestSeconds: 71 * MIN, fanWrote: false, fanOnline: true, twoInRow: false },
      { pageLabel: "mia-1", platform: "fansly", conversationRef: "700000000000000103", fanName: null, ppvs: 1, oldestSeconds: 64 * MIN, fanWrote: false, fanOnline: null, twoInRow: false },
    ],
  },
  paid: {
    count: 2, oldestSeconds: 18 * MIN,
    items: [
      { pageLabel: "mia-1", platform: "fansly", conversationRef: "700000000000000104", fanName: "Mike", kind: "ppv", waitingSeconds: 18 * MIN },
      { pageLabel: "mia-2", platform: "onlyfans", conversationRef: "700000105", fanName: "Chris", kind: "tip", waitingSeconds: 12 * MIN },
    ],
  },
  waiting: {
    over: 3, oldestSeconds: 48 * MIN, cameBack: 1,
    items: [
      { pageLabel: "mia-1", platform: "fansly", conversationRef: "700000000000000106", fanName: "Sam", waitingSeconds: 26 * MIN, cameBack: true },
      { pageLabel: "mia-1", platform: "fansly", conversationRef: "700000000000000107", fanName: "Leo", waitingSeconds: 48 * MIN, cameBack: false },
      { pageLabel: "mia-2", platform: "onlyfans", conversationRef: "700000108", fanName: "Nick", waitingSeconds: 22 * MIN, cameBack: false },
    ],
  },
  pace,
  stalePages: [],
};

export const LIVE_EMPTY: LiveShift = {
  ...base,
  threshold: null,
  ppv: { count: 0, chats: 0, oldestSeconds: 0, fanActive: 0, twoInRowChats: 0, items: [] },
  paid: { count: 0, oldestSeconds: 0, items: [] },
  waiting: { over: 0, oldestSeconds: 6 * MIN, cameBack: 0, items: [] },
  pace,
  stalePages: [],
};

export const LIVE_CAME_BACK: LiveShift = {
  ...LIVE_EMPTY,
  waiting: {
    over: 0, oldestSeconds: 17 * MIN, cameBack: 1,
    items: [{ pageLabel: "mia-1", platform: "fansly", conversationRef: "700000000000000110", fanName: "Max", waitingSeconds: 17 * MIN, cameBack: true }],
  },
};

const narrow = shiftLiveWithoutItems(LIVE_FULL);
/** As the server counts it for a narrow session: a fan active by their own word alone (it reads no presence). */
export const LIVE_NARROW: LiveShift = { ...narrow, ppv: { ...narrow.ppv, fanActive: 1 } };

export const LIVE_STALE: LiveShift = {
  ...LIVE_EMPTY,
  waiting: { over: 1, oldestSeconds: 24 * MIN, cameBack: 0, items: [{ pageLabel: "mia-2", platform: "onlyfans", conversationRef: "700000109", fanName: "Dan", waitingSeconds: 24 * MIN, cameBack: false }] },
  stalePages: [{ pageLabel: "mia-2", lagMinutes: 25 }],
};

const STATES: Array<{ title: string; shift: LiveShift; asOf?: string }> = [
  { title: "Полная сессия: кто ждёт", shift: LIVE_FULL },
  { title: "Никто не ждёт", shift: LIVE_EMPTY },
  { title: "Написал снова, ждёт меньше 20 минут", shift: LIVE_CAME_BACK },
  { title: "Узкая сессия: только числа", shift: LIVE_NARROW },
  { title: "Данные страницы опаздывают, опрос не ответил", shift: LIVE_STALE, asOf: "14:32" },
];

export function LiveSpecimenSection() {
  return (
    <Section
      title="Сейчас: живые числа смены"
      description="Порядок: до зачёта смены, опоздавшие данные, оплатили и ждут, ждут больше 20 минут, PPV без добивки, темп ответов. Пусто: «Сейчас никто не ждёт». Узкая сессия видит числа без фанов."
    >
      <div className="grid gap-4 xl:grid-cols-2">
        {STATES.map((state) => (
          <Card key={state.title} title={state.title}>
            <ShiftLiveView shift={state.shift} asOf={state.asOf ?? null} />
            <div className="mt-4 border-t border-line-soft pt-3">
              <ShiftLiveView shift={state.shift} asOf={state.asOf ?? null} compact />
            </div>
          </Card>
        ))}
      </div>
    </Section>
  );
}
