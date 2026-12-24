import { describe, expect, it } from "vitest";

import { fanslyAvatarRef, pickFanslyAvatarUrl } from "../apps/runtime/src/sync/fansly/lib/fan-avatars.ts";
import { AVATAR_SINK, avatarModule, avatarSubject, parseAvatarSubject } from "../apps/runtime/src/sync/fansly/resources/avatar.ts";

// Which file of a Fansly profile Hub takes for a face: a still picture that covers 128 px, by an address that is signed and
// still good, never the blurred copy. Invented ids and signatures.

const CDN = "https://cdn3.fansly.com";
const NOW = new Date("2026-12-20T12:00:00Z");
const expires = (hours: number) => Math.floor(NOW.getTime() / 1000) + hours * 3600;
const signed = (path: string, hours = 100) => `${CDN}/${path}?Expires=${expires(hours)}&Key-Pair-Id=K&Signature=S`;

const variant = (edge: number, more: Record<string, unknown> = {}) => ({
  id: `v${edge}`, type: 1, mimetype: "image/jpeg", width: edge, height: edge, locations: [{ locationId: "1", location: signed(`a/${edge}.jpeg`) }], ...more,
});
const avatar = (variants: unknown[], more: Record<string, unknown> = {}) => ({
  id: "501", type: 1, mimetype: "image/jpeg", width: 2000, height: 2000, locations: [{ locationId: "1", location: signed("a/original.jpeg") }], variants, ...more,
});
const picked = (value: unknown) => {
  const url = pickFanslyAvatarUrl(value, NOW);
  return url === null ? null : new URL(url).pathname;
};

describe("the file of a Fansly avatar", () => {
  it("is the smallest picture that covers 128 px, whatever order they come in", () => {
    expect(picked(avatar([variant(720), variant(64), variant(256), variant(480)]))).toBe("/a/256.jpeg");
    expect(picked(avatar([variant(480), variant(128)]))).toBe("/a/128.jpeg");
    // The shorter side counts: the circle is cut of a square.
    expect(picked(avatar([variant(480), variant(200, { width: 400, height: 100 })]))).toBe("/a/480.jpeg");
  });

  it("is the largest when none covers it, and the original when there are no others", () => {
    expect(picked(avatar([variant(48), variant(96), variant(64)]))).toBe("/a/96.jpeg");
    expect(picked(avatar([]))).toBe("/a/original.jpeg");
    expect(picked(avatar(undefined as never))).toBe("/a/original.jpeg");
  });

  it("is never the blurred copy, a video or a playlist", () => {
    const blurred = variant(256, { type: 3 });
    expect(picked(avatar([blurred, variant(480)]))).toBe("/a/480.jpeg");
    expect(picked(avatar([{ ...blurred, type: "3" }]))).toBe("/a/original.jpeg");
    expect(picked(avatar([blurred], { locations: [] }))).toBeNull();
    expect(picked(avatar([
      variant(256, { mimetype: "video/mp4", locations: [{ location: signed("a/256.mp4") }] }),
      variant(300, { mimetype: "application/vnd.apple.mpegurl", locations: [{ location: signed("a/300.m3u8") }] }),
    ], { locations: [] }))).toBeNull();
  });

  it("has a signature: in the address, or beside it", () => {
    const beside = (metadata: Record<string, unknown>) =>
      avatar([variant(256, { locations: [{ location: `${CDN}/a/256.jpeg?ngsw-bypass=true`, metadata }] })], { locations: [] });
    const url = new URL(pickFanslyAvatarUrl(beside({ Expires: expires(100), "Key-Pair-Id": "K", Signature: "a~b_c" }), NOW)!);
    expect(Object.fromEntries(url.searchParams)).toEqual({ "ngsw-bypass": "true", Expires: String(expires(100)), "Key-Pair-Id": "K", Signature: "a~b_c" });
    // What the address says itself stands.
    const both = avatar([variant(256, { locations: [{ location: signed("a/256.jpeg"), metadata: { Signature: "other" } }] })]);
    expect(new URL(pickFanslyAvatarUrl(both, NOW)!).searchParams.getAll("Signature")).toEqual(["S"]);

    expect(pickFanslyAvatarUrl(beside({}), NOW)).toBeNull();
    expect(pickFanslyAvatarUrl(beside({ Expires: expires(100), Signature: "S" }), NOW)).toBeNull();
    expect(pickFanslyAvatarUrl(beside({ "Key-Pair-Id": "K", Signature: "S" }), NOW)).toBeNull();
  });

  it("is not asked for by an address that is over, or will be before the request's turn", () => {
    const until = (hours: number) => variant(256, { locations: [{ location: signed("a/256.jpeg", hours) }] });
    expect(picked(avatar([until(-1), variant(480)]))).toBe("/a/480.jpeg");
    expect(picked(avatar([until(0.5)], { locations: [] }))).toBeNull();
    expect(picked(avatar([until(2)]))).toBe("/a/256.jpeg");
  });

  it("is on Fansly's own CDN", () => {
    for (const location of ["https://cdn.example.com/a/256.jpeg", "http://cdn3.fansly.com/a/256.jpeg", "not an address"]) {
      const at = `${location}?Expires=${expires(100)}&Key-Pair-Id=K&Signature=S`;
      expect(picked(avatar([variant(256, { locations: [{ location: at }] })], { locations: [] })), location).toBeNull();
    }
    for (const nothing of [null, undefined, {}, "501", []]) expect(pickFanslyAvatarUrl(nothing, NOW)).toBeNull();
  });
});

it("a full profile names its picture, says it has none, or cannot be read", () => {
  expect(fanslyAvatarRef({ id: "1", avatar: avatar([]) })).toBe("501");
  expect(fanslyAvatarRef({ id: "1", avatar: null })).toBe("none");
  expect(fanslyAvatarRef({ id: "1" })).toBe("none");
  // A shape Hub does not know is no word that the picture is gone.
  expect(fanslyAvatarRef({ id: "1", avatar: {} })).toBeNull();
  expect(fanslyAvatarRef({ id: "1", avatar: { id: 501 } })).toBeNull();
  expect(fanslyAvatarRef({ id: "1", avatar: "https://cdn3.fansly.com/a.jpeg" })).toBeNull();
});

it("the work names the row and the picture it showed, so a changed avatar is another work", async () => {
  expect(avatarSubject({ avatarId: 7, sourceRef: "501" })).toBe("avatar:7:501");
  expect(parseAvatarSubject("avatar:7:501")).toEqual({ avatarId: 7, sourceRef: "501" });
  for (const subject of ["avatar:7", "avatar:0:501", "avatar:7:x", "look:7", "avatar:7:501:1", "avatar:99999999999999999:1"]) {
    expect(parseAvatarSubject(subject), subject).toBeNull();
  }
  expect(AVATAR_SINK.subjectId("avatar:7:501")).toBe(7);
  expect(await avatarModule.plan({ subject: "look:7" } as never, {} as never)).toMatchObject({ kind: "done", reason: "bad_subject" });
});
