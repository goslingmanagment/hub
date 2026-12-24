import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import { describe, expect, it } from "vitest";

// Plan §2.4 «все отправители страницы»: no code path reaches apiv3.fansly.com,
// wsv3.fansly.com or cdn*.fansly.com for a page but the page's own browser, on
// the Sync Engine's grant, each request under an admission of the page's
// pacer. The legacy senders that rode the page's send guard (§2.5) — the
// adapter, the probes, the alias backfill, the describer's guarded CDN hop —
// are deleted (step 4, S4-20), and so is the Node sender (2026-10-25): no
// runtime code asks for a page's guard any more. This pins the senders that
// are left and the ways to a page's egress, so a new one cannot appear
// unnoticed. Sanctioned call sites are listed with their reason; a change
// here is a review of the boundary.

const ROOT = join(__dirname, "..");
const SCANNED = ["apps/runtime/src", "packages", "scripts"];

function sourceFiles(): string[] {
  const files: string[] = [];
  const walk = (directory: string) => {
    for (const entry of readdirSync(directory)) {
      if (entry === "node_modules" || entry === "dist") continue;
      const path = join(directory, entry);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(ts|mts|mjs|js)$/.test(entry)) files.push(relative(ROOT, path));
    }
  };
  for (const directory of SCANNED) walk(join(ROOT, directory));
  return files.sort();
}

const files = sourceFiles();
const read = (file: string) => readFileSync(join(ROOT, file), "utf8");
const matching = (pattern: RegExp) => files.filter((file) => pattern.test(read(file))).sort();

describe("the Fansly send boundary (plan §2.4)", () => {
  it("opens a transport beside a Fansly origin only in the two egress modules that restrict the host", () => {
    // Naming an origin sends nothing (a comment, a validator, a demo answer); a file that also holds a transport can.
    const origins = matching(/(apiv3|wsv3)\.fansly\.com|cdn[0-9a-z<>N-]*\.fansly\.com|fansly\\\.com/);
    const transports = new Set(matching(
      /\bfetch\(|\bfetchWithEgress\b|\bresolveEgress\b|\bundiciRequest\b|\.request\(|\bWebSocket\(|["'](?:undici|ws|(?:node:)?(?:https?|http2|net|tls))["']/,
    ));
    expect(origins.filter((file) => transports.has(file))).toEqual([
      "apps/runtime/src/services/egress/fansly-public.ts",
      "apps/runtime/src/services/egress/media-download.ts",
    ]);
  });

  it("opens no Fansly WebSocket: the only sockets are to a page's operator", () => {
    const sockets = matching(/new WebSocket\(/);
    expect(sockets).toEqual([
      // Project Browser (PR 15): the API's call of the login form to a
      // page's operator on pb-control — `ws:` to `<container>:7700/rpc`
      // only, never Fansly; the site's login it leads to goes under the
      // engine's admission.
      "apps/runtime/src/services/egress/page-browser-login.ts",
      // Project Browser (PR 12): the engine's link to a page's operator on
      // pb-control — never Fansly (`ws:` to `<container>:7700/rpc` only); a
      // Fansly request through it is the operator's, released only on the
      // engine's grant (I13).
      "apps/runtime/src/services/egress/page-browser-rpc.ts",
    ]);
    const rpc = read("apps/runtime/src/services/egress/page-browser-rpc.ts");
    expect(rpc).toContain('if (url.protocol !== "ws:" || url.pathname !== "/rpc" || url.username !== "" || url.password !== "") {');
    expect(rpc).toContain("socket = new WebSocket(this.#o.url, { dispatcher: agent });");
    const login = read("apps/runtime/src/services/egress/page-browser-login.ts");
    expect(login).toContain('if (url.protocol !== "ws:" || url.pathname !== "/rpc" || url.username !== "" || url.password !== "") {');
    expect(login).toContain("socket = new WebSocket(url, { dispatcher: agent });");
  });

  it("a request through a page's browser goes only on the engine's grant: an unrouted check is refused", () => {
    // The browser transport answers the operator's check with the pacer's
    // grant (I1–I3, I13); the RPC client refuses a check no attempt waits for.
    const transport = read("apps/runtime/src/sync/fansly/browser-transport.ts");
    expect(transport).toContain("const refusal = hooks.grant();");
    expect(transport).not.toMatch(/hooks\.check\(/);
    const rpc = read("apps/runtime/src/services/egress/page-browser-rpc.ts");
    expect(rpc).toContain("if (handlers === undefined) return this.#answerCheck(check, refused);");
    expect(rpc).toContain('const refused: CheckReply = { admit: false, reason: "lease_inactive" };');
    expect(matching(/\bhooks\.grant\(/)).toEqual(["apps/runtime/src/sync/fansly/browser-transport.ts"]);
    expect(read("apps/runtime/src/sync/engine/actor.ts")).toContain("grant: () => d.pacer.checkRemoteGrant(armed),");
  });

  it("sends a Fansly HTTP request only through the wire layer's single-request send, under its check", () => {
    // The Fansly package holds one physical send, and it composes the caller's
    // send check onto the dispatcher for that request only.
    expect(files.filter((file) => file.startsWith("packages/fansly/"))).not.toContain("packages/fansly/src/adapter.ts");
    expect(matching(/\bfetch\(/).filter((file) => file.startsWith("packages/fansly/"))).toEqual([]);
    const send = read("packages/fansly/src/wire/send.ts");
    expect(send.match(/\.request\(/g)).toHaveLength(1);
    expect(send).toContain("const response = await composeFanslySendCheck(dispatcher, gate.check).request({");
    // Its one caller: the session-less public account reader (arena R5:
    // journaled, its own egress and budget, I13). A page's requests are its
    // browser's.
    expect(matching(/\bsendFanslyWireRequest\(/)).toEqual([
      "apps/runtime/src/sync/fansly/public-lookup.ts",
      "packages/fansly/src/wire/send.ts",
    ]);
    // The describer's CDN download: a Fansly host is refused before any hop.
    const media = read("apps/runtime/src/services/egress/media-download.ts");
    expect(media).toContain("if (isFanslyHost(current.hostname)) {");
    expect(media).not.toMatch(/SendGuard|SendLease|\.acquire\(/);
  });

  it("hands a page's egress only to the sanctioned senders", () => {
    // resolveEgress({ kind: "page" }) is the only way to a page's proxy.
    expect(matching(/resolveEgress\([^)]*kind: "page"/)).toEqual([
      "apps/runtime/src/services/ai-media-describe/worker.ts",
      "apps/runtime/src/services/avatars/worker.ts",
    ]);
    // The avatars' download goes to OnlyFans' two picture hosts and nowhere else; a Fansly avatar is a request of its page's sync.
    const avatars = read("apps/runtime/src/services/egress/avatar-download.ts");
    expect(avatars).toContain("if (url === null || !isOnlyFansAvatarUrl(url)) return refuse(\"url_not_allowed\");");
    expect(avatars).toContain('redirect: "manual",');
    expect(avatars).not.toMatch(/fansly\.com/);
  });

  it("builds a session-less request in the wire layer alone, for the public reader alone, over the public egress alone", () => {
    // Arena R5 (plan §7): a request without any session is built only by
    // `buildFanslyPublicWireRequest` (wire/public.ts), which refuses a
    // session-bearing spec and an input with a session or cookies. Its one
    // caller is the public reader.
    expect(matching(/\bbuildFanslyPublicWireRequest\(/)).toEqual([
      "apps/runtime/src/sync/fansly/public-lookup.ts",
    ]);
    const reader = read("apps/runtime/src/sync/fansly/public-lookup.ts");
    // The reader never touches a page's session, guard or egress.
    expect(reader).not.toMatch(/FanslySessionBundle|kind: "page"|forPage\(/);
    expect(reader).toContain('egress = await (this.#d.openEgress ?? (() => resolveEgress(this.#d, { kind: "fansly_public" })))();');
    expect(reader).toContain("source: FANSLY_PUBLIC_LOOKUP_SEND_SOURCE,");
    // One sender at a time: the admission runs on the lock's own connection,
    // and a lost lock refuses the send before its headers.
    expect(reader).toContain("const refused = await hold.db.transaction(async (tx) => {");
    expect(reader).toContain("if (!(await holdsFanslyPublicLookupLock(txDb))) return { kind: \"busy\" } as const;");
    expect(reader).toContain('if (hold.lost()) return new FanslySendRefusedError("lease_inactive");');
    const publicWire = read("packages/fansly/src/wire/public.ts");
    expect(publicWire).toContain('if (candidate.credentials !== "none") {');
    expect(publicWire).toContain("headers: buildFanslyAnonymousRequestHeaders(),");
    expect(publicWire).not.toMatch(/FanslySessionBundle/);
    // The `fansly_public` scope: resolved only by the resolver, used by the
    // reader alone; it lets Fansly's API host through and nothing else.
    expect(matching(/resolveEgress\([^)]*kind: "fansly_public"/)).toEqual([
      "apps/runtime/src/sync/fansly/public-lookup.ts",
    ]);
    expect(matching(/\bresolveFanslyPublicEgress\(/)).toEqual([
      "apps/runtime/src/services/egress/fansly-public.ts",
      "apps/runtime/src/services/egress/resolver.ts",
    ]);
    const egress = read("apps/runtime/src/services/egress/fansly-public.ts");
    expect(egress).toContain('export const FANSLY_PUBLIC_API_HOST = "apiv3.fansly.com";');
    expect(egress).toContain("dispatcher: restrictToFanslyPublicHost(base),");
  });

  it("has no per-page send lock of its own: nothing captures a guard row or hands out a page's lease", () => {
    // The legacy guard's lock (`FanslySendGuardRegistry.forPage`, its capture)
    // is deleted: the Sync Engine's pacer is the only admission of a page.
    expect(matching(/\.forPage\(|fanslyPageSendGuard\b|\.withoutPage\(|\bcaptureFanslyPageSendGuard\b/)).toEqual([]);
    expect(matching(/\bset holder_token = \$\{/)).toEqual([]);
  });
});
