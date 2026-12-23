import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as DbModule from "@agency_hub_core/db";

const repo = vi.hoisted(() => ({
  findAuthSessionByDigest: vi.fn(),
  findUserById: vi.fn(),
  isTestUser: vi.fn(async () => false),
  listTestPageIds: vi.fn(async () => []),
  listUserPageAssignments: vi.fn(async () => []),
  touchAuthSession: vi.fn(async () => undefined),
}));
vi.mock("@agency_hub_core/db", async (importOriginal) => ({ ...(await importOriginal<typeof DbModule>()), ...repo }));

const { authenticateSessionToken } = await import("../apps/runtime/src/services/auth.ts");

// `last_seen_at` is written at most once a minute; whether the session lives is read on every request all the same.
const NOW = new Date("2026-12-23T12:00:00.000Z");
const session = (secondsAgo: number | null, more: Record<string, unknown> = {}) => ({
  id: 5, userId: 9, expiresAt: new Date(NOW.getTime() + 3_600_000), revokedAt: null, narrowDeviceTokenId: null,
  lastSeenAt: secondsAgo === null ? null : new Date(NOW.getTime() - secondsAgo * 1_000), ...more,
});
const signIn = () => authenticateSessionToken({ db: {} } as never, "session-token");

describe("the session's last_seen_at", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    repo.touchAuthSession.mockClear();
    repo.findAuthSessionByDigest.mockReset();
    repo.findUserById.mockReset().mockResolvedValue({ id: 9, username: "boss", role: "owner", disabledAt: null, deletedAt: null });
  });
  afterEach(() => vi.useRealTimers());

  it("is written a minute after the last write, never sooner", async () => {
    for (const fresh of [0, 1, 59.999]) {
      repo.findAuthSessionByDigest.mockResolvedValueOnce(session(fresh));
      expect(await signIn()).toMatchObject({ authSessionId: 5 });
    }
    expect(repo.touchAuthSession).not.toHaveBeenCalled();
    for (const due of [60, 3_600, null]) {
      repo.touchAuthSession.mockClear();
      repo.findAuthSessionByDigest.mockResolvedValueOnce(session(due));
      expect(await signIn()).toMatchObject({ authSessionId: 5 });
      expect(repo.touchAuthSession).toHaveBeenCalledExactlyOnceWith({}, 5, { now: NOW, notSince: new Date(NOW.getTime() - 60_000) });
    }
  });

  it("lets nobody in on a session revoked or expired a moment after it was seen", async () => {
    repo.findAuthSessionByDigest.mockResolvedValueOnce(session(0));
    expect(await signIn()).not.toBeNull();
    repo.findAuthSessionByDigest.mockResolvedValueOnce(session(1, { revokedAt: NOW }));
    expect(await signIn()).toBeNull();
    repo.findAuthSessionByDigest.mockResolvedValueOnce(session(1, { expiresAt: NOW }));
    expect(await signIn()).toBeNull();
    expect(repo.findAuthSessionByDigest).toHaveBeenCalledTimes(3);
  });
});
