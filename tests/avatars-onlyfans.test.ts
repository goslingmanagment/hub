import { describe, expect, it, vi } from "vitest";

import { profilesOfUsersList } from "../apps/runtime/src/services/avatars/backfill.ts";
import { onlyFansAvatarRef, onlyFansProfileAvatar } from "../apps/runtime/src/services/avatars/onlyfans.ts";
import { AVATAR_DOWNLOAD_MAX_BYTES, downloadOnlyFansAvatar, isOnlyFansAvatarUrl } from "../apps/runtime/src/services/egress/avatar-download.ts";

type Dispatcher = Parameters<typeof downloadOnlyFansAvatar>[0]["dispatcher"];

// An OnlyFans avatar: which addresses Hub asks for at all, how, and what a profile says of the picture. Invented addresses.

const THUMB = "https://thumbs.onlyfans.com/public/files/thumbs/c144/a/ab/abc/1/avatar.jpg";
const WHOLE = "https://public.onlyfans.com/files/a/ab/abc/1/avatar.jpg";

const REFUSED = {
  "a query": `${THUMB}?width=1`,
  "a fragment": `${THUMB}#a`,
  "not https": THUMB.replace("https:", "http:"),
  "another port": THUMB.replace(".com/", ".com:8443/"),
  "credentials": THUMB.replace("https://", "https://user:pass@"),
  "another host": THUMB.replace("thumbs.onlyfans.com", "thumbs.example.com"),
  "a host that only ends so": THUMB.replace("thumbs.onlyfans.com", "thumbs.onlyfans.com.example.com"),
  "the signed CDN": "https://cdn2.onlyfans.com/files/a/ab/abc/avatar.jpg",
  "an address inside": "https://127.0.0.1/public/files/thumbs/a.jpg",
  "another path": "https://thumbs.onlyfans.com/private/a.jpg",
  "a path that climbs out": "https://public.onlyfans.com/files/../api/a.jpg",
  "the folder itself": "https://public.onlyfans.com/files/",
};

describe("the addresses of OnlyFans avatars", () => {
  it("are of two public hosts, plain and whole", () => {
    expect([THUMB, WHOLE].map((url) => isOnlyFansAvatarUrl(new URL(url)))).toEqual([true, true]);
    expect(Object.entries(REFUSED).filter(([, url]) => isOnlyFansAvatarUrl(new URL(url))).map(([why]) => why)).toEqual([]);
  });

  it("are read from the answer the same way", () => {
    expect(onlyFansAvatarRef(` ${THUMB} `)).toBe(THUMB);
    for (const value of [...Object.values(REFUSED), "", "avatar.jpg", null, undefined, 7, {}]) expect(onlyFansAvatarRef(value)).toBeNull();
  });
});

describe("the download", () => {
  const dispatcher = {} as Dispatcher;
  const answering = (response: () => Response | Promise<Response>) => vi.fn(async (_url: unknown, _init?: unknown) => response());
  const download = (fetchImpl: ReturnType<typeof answering>, url = THUMB) => downloadOnlyFansAvatar({ url, dispatcher, fetchImpl: fetchImpl as unknown as typeof fetch });

  it("asks once through the page's exit, with no cookie and no redirect", async () => {
    const fetchImpl = answering(() => new Response(Buffer.from([1, 2, 3])));
    expect(await download(fetchImpl)).toEqual({ ok: true, bytes: Buffer.from([1, 2, 3]) });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0]! as [URL, RequestInit & { dispatcher: Dispatcher }];
    expect(url.href).toBe(THUMB);
    expect(init).toMatchObject({ method: "GET", redirect: "manual", credentials: "omit" });
    expect(init.dispatcher).toBe(dispatcher);
    expect(Object.keys(init.headers as Record<string, string>)).toEqual(["accept"]);
  });

  it("asks for nothing else", async () => {
    const fetchImpl = answering(() => new Response("x"));
    for (const [why, url] of Object.entries(REFUSED)) expect(await download(fetchImpl, url), why).toMatchObject({ ok: false, reason: "url_not_allowed" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("follows no redirect and takes no other answer", async () => {
    const away = answering(() => new Response(null, { status: 302, headers: { location: WHOLE } }));
    expect(await download(away)).toEqual({ ok: false, reason: "http_status", httpStatus: 302 });
    expect(away).toHaveBeenCalledTimes(1);
    expect(await download(answering(() => new Response("gone", { status: 404 })))).toEqual({ ok: false, reason: "http_status", httpStatus: 404 });
    expect(await download(answering(() => Promise.reject(new TypeError("no route"))))).toMatchObject({ ok: false, reason: "transport" });
    expect(await download(answering(() => Promise.reject(new DOMException("late", "TimeoutError"))))).toMatchObject({ ok: false, reason: "timeout" });
  });

  it("stops at the cap, said beforehand or not", async () => {
    expect(await download(answering(() => new Response("x", { headers: { "content-length": String(AVATAR_DOWNLOAD_MAX_BYTES + 1) } }))))
      .toMatchObject({ ok: false, reason: "too_large" });
    let sent = 0;
    const endless = () => new Response(new ReadableStream({ pull: (stream) => { sent += 1; stream.enqueue(new Uint8Array(1024 * 1024)); } }));
    expect(await download(answering(endless))).toMatchObject({ ok: false, reason: "too_large" });
    expect(sent).toBeLessThan(10);
  });
});

describe("a profile", () => {
  const fan = { id: 1, username: "fan", avatar: WHOLE, avatarThumbs: { c50: THUMB.replace("c144", "c50"), c144: THUMB } };

  it("names its picture: the 144 px one, else the whole", () => {
    expect(onlyFansProfileAvatar(fan)).toEqual({ ref: THUMB });
    expect(onlyFansProfileAvatar({ ...fan, avatarThumbs: null })).toEqual({ ref: WHOLE });
    expect(onlyFansProfileAvatar({ ...fan, avatarThumbs: { c144: `${THUMB}?x=1` } })).toEqual({ ref: WHOLE });
  });

  it("says there is none only when it is whole and says so itself", () => {
    const bare = { id: 1, username: "fan", avatar: null, avatarThumbs: null };
    expect(onlyFansProfileAvatar(bare)).toBe("none");
    expect(onlyFansProfileAvatar({ ...bare, avatar: "", avatarThumbs: { c144: null } })).toBe("none");
    // A field left out, a stub of an account that is gone or closed, an address Hub may not ask for: no word about it.
    expect(onlyFansProfileAvatar({ id: 1, username: "fan" })).toBeNull();
    expect(onlyFansProfileAvatar({ ...bare, username: "" })).toBeNull();
    expect(onlyFansProfileAvatar({ ...bare, isDeleted: true })).toBeNull();
    expect(onlyFansProfileAvatar({ ...bare, isBlocked: true })).toBeNull();
    expect(onlyFansProfileAvatar({ ...bare, avatar: "https://cdn.example.com/a.jpg" })).toBeNull();
  });

  it("is taken from a journaled answer only by the id it names itself", () => {
    const answer = { body: { data: { 1: { id: 1, username: "a" }, 2: { id: 3, username: "b" }, 4: null, 5: "x" } } };
    expect([...profilesOfUsersList(answer).keys()]).toEqual(["1"]);
    for (const nothing of [null, {}, { body: null }, { body: { data: [] } }]) expect(profilesOfUsersList(nothing).size).toBe(0);
  });
});
