import { describe, expect, it } from "vitest";

import type { PageStopRow, PersonScheduleSlotRow, ShiftLivePageRow, TeamFacts } from "@agency_hub_core/db";
import { moscowDayOfMs, moscowDayStartMs, wbCanonicalJson } from "@agency_hub_core/shared";

import { latePagesOf, livePagesOf } from "../apps/runtime/src/services/shift-live-facts.ts";
import { teamDocOf, teamLineDays } from "../apps/runtime/src/services/team-rules.ts";
import { nextMinuteOf } from "../apps/runtime/src/workboard/shift-jobs.ts";

// A team's row changes by time alone at a Moscow midnight, a shift going on is counted anew every minute; whose fans are
// named to a person is decided by the pages they hold now.

const MINUTE = 60_000;
const DAY = 86_400_000;
const at = (text: string) => new Date(`${text}+03:00`);

// Mia's two pages and Ada's one: Lena (1) leads Mia's, Anna (2) works both of hers, Bob (3) Ada's.
const facts = {
  models: [{ modelId: 1, slug: "mia", name: "Mia" }, { modelId: 2, slug: "ada", name: "Ada" }],
  pages: [{ pageId: 10, modelId: 1, label: "mia-1" }, { pageId: 11, modelId: 1, label: "mia-2" }, { pageId: 20, modelId: 2, label: "ada-1" }],
  people: [{ personId: 1, name: "Lena", role: "team_lead" }, { personId: 2, name: "Anna", role: "chatter" }, { personId: 3, name: "Bob", role: "chatter" }],
  working: [{ personId: 1, pageId: 10 }, { personId: 2, pageId: 10 }, { personId: 2, pageId: 11 }, { personId: 3, pageId: 20 }],
  // Of Anna's two logins one is living; login 9 is nobody's.
  logins: [{ personId: 1, userId: 101 }, { personId: 2, userId: 102 }, { personId: 3, userId: 103 }],
  roles: [{ personId: 1, modelId: 1, kind: "lead" }],
} as unknown as TeamFacts;

describe("a team's row", () => {
  const line = (id: number, personId: number, validFrom: string | null, validTo: string | null, kind: "cover" | "off" | null = null): PersonScheduleSlotRow => ({
    id, personId, pageId: null, pageLabel: null, startMinute: 20 * 60, endMinute: 4 * 60, weekdays: null, validFrom, validTo, kind, questionId: kind === null ? null : 7,
  });
  const standing = [line(1, 1, null, "2026-12-08"), line(2, 2, "2026-12-14", null), line(3, 2, null, null), line(4, 3, null, null)];
  const swaps = [line(5, 1, "2026-12-08", "2026-12-08", "off"), line(6, 2, "2026-12-12", "2026-12-12", "cover"), line(7, 2, "2026-12-14", "2026-12-14", "off")];
  const docAt = (now: Date) => {
    const days = teamLineDays(now);
    return teamDocOf(facts, facts.models[0]!, { standing, swaps: swaps.filter((one) => one.validFrom! >= days.from && one.validFrom! <= days.to), going: new Set([102]), now });
  };

  it("is right at every minute of its days, computed at each Moscow midnight", () => {
    const from = at("2026-12-09T07:03:30").getTime();
    let kept = { doc: wbCanonicalJson(docAt(new Date(from))), dueAt: moscowDayStartMs(moscowDayOfMs(from + DAY)) };
    const turns = new Set<string>();
    for (let ms = from; ms <= from + 4 * DAY; ms += MINUTE) {
      const doc = wbCanonicalJson(docAt(new Date(ms)));
      if (kept.dueAt <= ms) {
        if (doc !== kept.doc) turns.add(moscowDayOfMs(ms));
        kept = { doc, dueAt: moscowDayStartMs(moscowDayOfMs(ms + DAY)) };
      }
      expect(doc, new Date(ms).toISOString()).toBe(kept.doc);
    }
    expect(turns.size).toBeGreaterThan(1);
  });

  it("holds its people with who is on a shift, and no line of a stranger's", () => {
    const doc = docAt(at("2026-12-13T12:00:00"));
    expect(doc.members.map(({ name, pageIds, onShift }) => [name, pageIds, onShift])).toEqual([["Anna", [10, 11], true], ["Lena", [10], false]]);
    expect([doc.leadName, doc.scheduled, doc.lines.some((one) => one.personId === 3)]).toEqual(["Lena", true, false]);
  });
});

describe("a shift going on", () => {
  it("is counted within a minute, at a second of its login's own, its two counts half a minute apart", () => {
    const now = at("2026-12-10T12:00:20").getTime();
    const second = (moment: Date) => (moment.getTime() / 1000) % 60;
    for (const userId of [1, 2, 17, 401]) {
      const next = nextMinuteOf(userId, new Date(now)).getTime();
      expect(next - now).toBeGreaterThan(0);
      expect(next - now).toBeLessThanOrEqual(MINUTE);
      expect(nextMinuteOf(userId, new Date(next)).getTime()).toBe(next + MINUTE);
      expect(Math.abs(second(nextMinuteOf(userId, new Date(now), 30)) - second(new Date(next)))).toBe(30);
    }
    expect(new Set([1, 2, 17, 401].map((userId) => second(nextMinuteOf(userId, new Date(now))))).size).toBe(4);
  });

  it("names the fans of the pages its person holds and leads now, of a model's other page never", () => {
    const held = [{ userId: 102, pageId: 10 }, { userId: 109, pageId: 11 }, { userId: 103, pageId: 20 }];
    // The page a closed login of theirs held opens nothing.
    expect(livePagesOf(facts, 2, held)).toEqual(new Set([10]));
    expect(livePagesOf(facts, 1, [])).toEqual(new Set([10, 11]));
    expect(livePagesOf(facts, null, [{ userId: 9, pageId: 20 }])).toEqual(new Set([20]));
  });

  it("says since when a Fansly page's events are late: its browser stopped, or its intake stands", () => {
    const now = at("2026-12-10T12:00:00");
    const ago = (minutes: number) => new Date(now.getTime() - minutes * MINUTE);
    const page = (id: number, platform = "fansly") => ({ id, label: `p-${id}`, platform }) as ShiftLivePageRow;
    const stop = (pageId: number, more: Partial<PageStopRow>): PageStopRow => ({ pageId, step: "ready", haltReason: null, haltAt: null, downSince: null, intakeSince: null, ...more });
    const late = latePagesOf({
      pages: [page(1), page(2), page(3), page(4), page(5), page(6, "onlyfans")], handedOver: new Set([5]), sends: [], now,
      stops: [
        stop(1, { step: "site_loaded", downSince: ago(40), intakeSince: ago(25) }), stop(2, { step: "exit_open", downSince: ago(10) }), stop(3, { intakeSince: ago(3) }),
        stop(4, { step: "stopped", haltReason: "login_required", haltAt: ago(5) }), stop(5, { intakeSince: ago(60) }), stop(6, { intakeSince: ago(60) }),
      ],
    });
    // A browser down for ten minutes comes back by itself; a page handed over is the colleague's to watch.
    expect(late).toEqual([{ pageLabel: "p-1", since: ago(40).toISOString() }, { pageLabel: "p-3", since: ago(3).toISOString() }, { pageLabel: "p-4", since: ago(5).toISOString() }]);
  });
});
