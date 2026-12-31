import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import { WORKBOARD_REST_ID, WORKBOARD_SNAPSHOT_ID } from "@agency_hub_core/contracts";
import { readWbAccess } from "@agency_hub_core/db";
import { matchesWbPreview } from "@agency_hub_core/shared";
import type { FastifyReply, FastifyRequest } from "fastify";

import type { AppContext } from "../bootstrap.ts";
import type { ApiServer } from "../modules/context.ts";
import { replyAbortSignal } from "../services/analytics-budget.ts";
import { authenticateSessionToken, SESSION_COOKIE_NAME, type HumanAuthPrincipal } from "../services/auth.ts";
import { contentManagerRefusal } from "../services/content-manager-operations.ts";
import { PREVIEW_HEADER, previewLoginId, previewPrincipal } from "../services/workboard-preview.ts";
import { WB_SCHEMA } from "../workboard/moment.ts";
import { wbReaderOf } from "../workboard/reader.ts";
import {
  workboardAddressOf, workboardChunksFor, workboardChunksOf, workboardFrameChunks, workboardOpenerOf, workboardOwnDay, type WorkboardAddress,
} from "../workboard/screens.ts";
import { readSnapshotRows, type SnapshotRest } from "../workboard/snapshot.ts";
import { internalRequestHeaders } from "./internal-request.ts";

/**
 * Workboard's page with one snapshot of the rows inside (`WorkboardSnapshot`): the page as it is at once, then everything
 * its first screen is made of, then the code that draws it, then the rows behind that screen (`WbSnapshotRest`).
 *
 * `me`, the menu and how the person arranged «Сегодня» are the routes' own answers: `server.inject` with the person's cookie goes through the same sign-in,
 * policy, narrow session and hidden fields as the tab's request would.
 */

/** The snapshot, from the request to its end; what is later than this the tab asks for itself. */
const SNAPSHOT_MS = 400;
/** The rows of it are read so long, the most needed first: a slow database gives a page with fewer of them, not without. */
const ROWS_MS = 250;
/** What follows a whole first screen, by the same rule. Whatever is read by the end of its time is sent, the tab asks for the others. */
const REST_ROWS_MS = 800;
const REST_MS = 950;
const ME = "/api/v1/auth/me";
const NAV = "/api/v1/workboard/nav";
/** How the person arranged «Сегодня». */
const HOME = "/api/v1/account/home-preferences";
const MARK = "<!--wb-boot-->";
const ENTRY = /<script type="module"[^>]*\ssrc="([^"]+)"[^>]*><\/script>/;

interface ManifestChunk {
  file: string;
  imports?: string[];
  css?: string[];
}

/** The built page in three parts: up to `</head>`, from there to the mark after the entry script, the rest. */
interface Page {
  head: string;
  body: string;
  tail: string;
  manifest: Record<string, ManifestChunk>;
}

/** The build of Workboard this Hub serves: another than the tab's own — the tab loads the page anew. */
export function workboardBuildOf(dist: string | null): string {
  if (dist === null) return "dev";
  try {
    return createHash("sha256").update(readFileSync(join(dist, "index.html"))).digest("hex").slice(0, 12);
  } catch {
    return "dev";
  }
}

const pages = new Map<string, Promise<Page | null>>();

/** The build's page, read once; null — a build without the mark (or none): it is served as a file. */
function pageOf(dist: string): Promise<Page | null> {
  let page = pages.get(dist);
  if (page === undefined) {
    page = readPage(dist).catch(() => null);
    pages.set(dist, page);
  }
  return page;
}

async function readPage(dist: string): Promise<Page | null> {
  const html = await readFile(join(dist, "index.html"), "utf8");
  const head = html.indexOf("</head>");
  const mark = html.indexOf(MARK);
  if (head < 0 || mark < head) return null;
  // Without the manifest there is nothing to preload; the page is the same.
  const manifest = await readFile(join(dist, ".vite", "manifest.json"), "utf8")
    .then((text) => JSON.parse(text) as Page["manifest"]).catch(() => ({}));
  return { head: html.slice(0, head), body: html.slice(head, mark), tail: html.slice(mark + MARK.length), manifest };
}

/**
 * The address of a request that may get a snapshot: a person's own opening of a page, never the browser's guess of one,
 * nor a page asked for as something else (a script's `fetch`, a frame). A browser that does not say what for is believed.
 */
function addressOf(request: FastifyRequest): WorkboardAddress | null {
  if (request.method !== "GET" || request.headers.cookie === undefined || request.headers["sec-purpose"] !== undefined) return null;
  if ((request.headers["sec-fetch-dest"] || "document") !== "document") return null;
  return workboardAddressOf(request.url);
}

/** JSON as a script's literal: nothing in it ends the script, and the two line separators older parsers refuse are named. */
export function scriptLiteral(json: string): string {
  return json.replace(/[<\u2028\u2029]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** The request's own words that decide who asks and from where. */
function headersOf(request: FastifyRequest): Record<string, string> {
  const headers = internalRequestHeaders();
  for (const name of ["cookie", "host", "x-forwarded-proto", "x-forwarded-for", "user-agent"]) {
    const value = request.headers[name];
    if (typeof value === "string") headers[name] = value;
  }
  return headers;
}

/**
 * Public, identical for everyone. Start the matched frame's assets alongside the entry module, before the port opens. The
 * browser may keep the page through a deploy, and the rows the extension hands to it (src/host) are of Hub as it is now: it
 * says which rows its code reads.
 */
export async function sendWorkboardFrame(path: string, reply: FastifyReply, dist: string): Promise<FastifyReply> {
  reply.header("cache-control", "public, max-age=600, stale-while-revalidate=3600").header("vary", "Accept-Encoding");
  const page = await pageOf(dist);
  const links = page && linksOf(page, workboardFrameChunks(path), new Set());
  if (!page || !links) return reply.sendFile("index.html", dist, { cacheControl: false });
  return reply.type("text/html; charset=utf-8").send(`${page.head}<meta name="wb-schema" content="${String(WB_SCHEMA)}">${links}${page.body}${page.tail}`);
}

/** Who opened the page; `nobody` — no one who is signed in. Null — no screen of it is theirs. */
async function openedBy(app: AppContext, request: FastifyRequest, address: WorkboardAddress): Promise<HumanAuthPrincipal | "nobody" | null> {
  const token = request.cookies[SESSION_COOKIE_NAME];
  const principal = token === undefined ? null : await authenticateSessionToken(app, token);
  if (principal === null) return address.previewId === undefined ? "nobody" : null;
  if (address.previewId !== undefined) {
    const id = previewLoginId("GET", "workboardRows", String(address.previewId), request.headers.authorization);
    return previewPrincipal(app, principal, id);
  }
  return contentManagerRefusal("workboardRows", principal) === null ? principal : null;
}

/**
 * The page with its snapshot, as one document: the head and the empty page go at once, so the browser has the code on its way
 * while the rows are read; the entry script comes after the first screen's, so it always finds them, and before the rest, so it
 * does not wait for that. The snapshot not there in time: the page ends without it. Whatever fails here fails alone: a promise
 * nobody listens to would end the process.
 */
function sendWithSnapshot(input: {
  server: Pick<ApiServer, "inject">; app: AppContext; request: FastifyRequest; reply: FastifyReply; page: Page;
  address: WorkboardAddress; principal: HumanAuthPrincipal | "nobody"; mark: string; build: string; startedAt: number;
}): FastifyReply {
  const { server, app, request, reply, page, address, principal, build, startedAt } = input;
  const out = new PassThrough();
  // The tab closed: Fastify destroys the stream, and nothing more is written to it.
  out.on("error", () => undefined);
  // Each piece is something the browser can begin with: nginx compresses it and sends it on at once (`x-accel-buffering`).
  const write = (text: string) => {
    if (out.writable) out.write(text);
  };
  const preloaded = new Set<string>();
  const entry = ENTRY.exec(page.body);
  const [before, after] = entry === null ? [page.body, ""] : [page.body.slice(0, entry.index), page.body.slice(entry.index)];
  const code = entry === null ? "" : `<link rel="modulepreload" crossorigin href="${entry[1]!}">`;
  reply.headers({ "content-type": "text/html; charset=utf-8", "cache-control": "private, no-store", vary: "Cookie", "x-accel-buffering": "no" });
  write(`${page.head}${code}${linksOf(page, workboardChunksOf(address), preloaded)}${before}`);
  fill().catch((err: unknown) => { request.log.error({ err }, "Workboard's page broke off"); });
  return reply.send(out);

  async function fill() {
    const closed = replyAbortSignal(reply);
    try {
      const snapshot = await inTime(SNAPSHOT_MS, firstScreen(closed.signal));
      if (snapshot !== null) write(jsonScript(WORKBOARD_SNAPSHOT_ID, snapshot.json));
      write(after);
      if (snapshot?.rest) {
        await inTime(REST_MS, snapshot.rest.over);
        write(jsonScript(WORKBOARD_REST_ID, JSON.stringify(snapshot.rest.soFar())));
      }
    } finally {
      closed.dispose();
      if (out.writable) out.end(page.tail);
    }

    /** Null — it failed, or is not there so long after the request came. */
    async function inTime<T>(ms: number, coming: Promise<T | null>): Promise<T | null> {
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<"late">((resolve) => { timer = setTimeout(resolve, Math.max(0, startedAt + ms - Date.now()), "late"); });
      const came = await Promise.race([coming, late]).catch((err: unknown) => {
        if (!closed.signal.aborted) request.log.warn({ err, ms }, "Workboard's page: no snapshot");
        return null;
      });
      clearTimeout(timer);
      if (came !== "late") return came;
      request.log.info({ ms }, "Workboard's page: the snapshot was late");
      return null;
    }
  }

  /** `me`, the menu and the person's «Сегодня» are the routes' own answers, letter for letter; the rows are read for the same person. */
  async function firstScreen(signal: AbortSignal): Promise<{ json: string; rest: SnapshotRest | null } | null> {
    const nobody = { json: JSON.stringify({ v: 1, me: null, build }), rest: null };
    if (principal === "nobody") return nobody;
    const headers = headersOf(request);
    // Only the address selects a preview. The API routes must each confirm that same reader, just as in the tab.
    const { previewId } = address;
    if (previewId !== undefined) {
      if (principal.previewOwnerId === undefined || principal.user.id !== previewId || principal.user.role !== "chatter") return null;
      headers[PREVIEW_HEADER] = String(previewId);
    }
    const ask = async (url: string) => {
      const response = await server.inject({ method: "GET", url, headers, signal, remoteAddress: request.socket.remoteAddress ?? "127.0.0.1" });
      if (previewId !== undefined && response.statusCode === 200 && response.headers[PREVIEW_HEADER] !== String(previewId)) {
        throw new Error("Unconfirmed Workboard preview");
      }
      return response;
    };
    const now = new Date();
    const asked = ask(ME);
    const opener = asked.then((me) => (me.statusCode === 200 ? workboardOpenerOf(me.json()) : null));
    // The code of their screen loads while its rows are read.
    const code = opener.then((who) => { if (who !== null) write(linksOf(page, workboardChunksFor(address, who), preloaded)); });
    const [me, home, nav, { first, rest }] = await Promise.all([
      asked,
      opener.then((who) => (who !== null && workboardOwnDay(address, who) ? ask(HOME) : null)),
      ask(NAV),
      wbReaderOf(app, principal, { scope: "all", journal: "1" }, input.mark).then((reader) =>
        readSnapshotRows(app, reader, address, build, now, { first: startedAt + ROWS_MS, rest: startedAt + REST_ROWS_MS })),
      code,
    ]);
    if (me.statusCode === 401) return previewId === undefined ? nobody : null;
    if (me.statusCode !== 200 || nav.statusCode !== 200) return null;
    if (previewId !== undefined && !matchesWbPreview(previewId, me.json().user, first.viewer, home?.statusCode === 200 ? home.json() : undefined)) return null;
    const preview = previewId === undefined ? "" : `"previewId":${previewId},`;
    return {
      json: `{"v":1,${preview}"me":${me.payload},"nav":${nav.payload},${home?.statusCode === 200 ? `"home":${home.payload},` : ""}${JSON.stringify(first).slice(1)}`,
      rest,
    };
  }
}

const jsonScript = (id: string, json: string) => `<script type="application/json" id="${id}">${scriptLiteral(json)}</script>\n`;

export async function sendWorkboardDocument(
  server: Pick<ApiServer, "inject">,
  app: AppContext,
  request: FastifyRequest,
  reply: FastifyReply,
  dist: string,
  build: string,
): Promise<FastifyReply> {
  const startedAt = Date.now();
  const address = addressOf(request);
  const built = address === null ? null : await pageOf(dist);
  if (address !== null && built !== null) {
    // The database away: the plain page, which says so itself.
    const access = await readWbAccess(app.db).catch(() => null);
    if (access) {
      const principal = await openedBy(app, request, address).catch(() => null);
      if (principal !== null) return sendWithSnapshot({ server, app, request, reply, page: built, address, principal, mark: access.mark, build, startedAt });
    }
  }
  return reply.sendFile("index.html", dist);
}

/** The preload tags of the chunks and what they import; not of those the page names already. */
function linksOf(page: Page, names: readonly string[], done: Set<string>): string {
  let links = "";
  const add = (file: string, tag: string) => {
    if (done.has(file) || page.head.includes(file) || page.body.includes(file)) return;
    done.add(file);
    links += `<link ${tag} crossorigin href="/workboard/${file}">`;
  };
  const seen = new Set<string>();
  const visit = (name: string) => {
    const chunk = page.manifest[name];
    if (chunk === undefined || seen.has(name)) return;
    seen.add(name);
    if (chunk.file.endsWith(".js")) add(chunk.file, "rel=\"modulepreload\"");
    for (const css of chunk.css ?? []) add(css, "rel=\"preload\" as=\"style\"");
    for (const one of chunk.imports ?? []) visit(one);
  };
  names.forEach(visit);
  return links;
}
