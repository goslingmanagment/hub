import { describe, expect, it } from "vitest";

import { albumAccountFor } from "../apps/runtime/src/services/person-door.ts";
import {
  albumRunWords,
  approveRefusalWords,
  findingWords,
  publicationLockWords,
  statusReasonWords,
} from "../packages/contracts/src/publication-words.ts";
import { PUBLICATION_LOCKS } from "../packages/shared/src/publications.ts";

// What the person's door carries to ContentOps about an album's uploads: the OnlyFans API account is the owner's.

describe("publications' words", () => {
  it("gives the OnlyFans API account's ceiling and balance to the owner alone; the album's own run and cost to both", () => {
    const run = {
      step: "uploads", files: 24, done: 18, reused: 1, refused: 2, unknown: 0, notTried: 3, tooBig: 0, currentFile: "IMG_0420.mov",
      estimateCredits: 3600, spentCredits: 2340, stopReason: "three_failures",
      fileList: [{ name: "IMG_0420.mov", bytes: 760_000_000, state: "uploading", credits: 0 }],
      account: { dailyCredits: 20000, spentToday: 4100, left: 15900, balance: 61000, centsPer1000: 149 }, linkMaxBytes: 1_000_000_000,
    };
    const owner = albumRunWords(run, { account: true });
    const manager = albumRunWords(run, { account: false });
    expect(owner.ceiling).toMatch(/на балансе 61\s?000/);
    expect(manager.ceiling).toBeNull();
    // Her own: the run, the album's cost, why the uploads stopped.
    for (const words of [owner, manager]) {
      expect(words).toMatchObject({ landed: "Залито 19 из 24", stop: "три сбоя подряд" });
      expect(words.price).toMatch(/^Потрачено 2\s?340 из 3\s?600 кредитов/);
    }
    // The door's answer: the raw account goes to the owner alone.
    const publication = { id: 1, albumRun: run };
    expect(albumAccountFor("owner", publication).albumRun.account).toEqual(run.account);
    expect(albumAccountFor("content_manager", publication).albumRun.account).toBeNull();
    expect(albumAccountFor("content_manager", { id: 2, albumRun: null })).toEqual({ id: 2, albumRun: null });
  });

  it("every lock is named in words wherever it shows: the draft, the refusal, the held post, the missed one", () => {
    for (const lock of PUBLICATION_LOCKS) {
      expect(publicationLockWords(lock), lock).not.toBe("другая причина");
      expect(statusReasonWords(`held: ${lock}`), lock).toBe(`ждёт: ${publicationLockWords(lock)}`);
      expect(statusReasonWords(`window_passed after held: ${lock}`), lock).toBe(`время отправки прошло, запрос не уходил: ${publicationLockWords(lock)}`);
    }
    const finding = { code: "onlyfans_publishing_off", severity: "blocking", mediaKey: null, at: null, publicationId: null, detail: { lock: "onlyfans_posts_off" } };
    expect(findingWords(finding)).toBe("Посты на OnlyFans Hub сейчас не ставит: публикация постов на OnlyFans выключена. Включает владелец");
    expect(approveRefusalWords("blocking_findings", { findings: [finding, { ...finding, code: "volume_high", severity: "warning" }], media: [] }))
      .toBe("посты на OnlyFans Hub сейчас не ставит: публикация постов на OnlyFans выключена. Включает владелец");
    expect(approveRefusalWords("blocking_findings")).toBe("есть замечания, которые не дают утвердить");
  });
});
