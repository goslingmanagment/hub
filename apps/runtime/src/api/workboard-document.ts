import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import {
  WORKBOARD_BOOT_HOME,
  WORKBOARD_BOOT_LIVE,
  WORKBOARD_BOOT_ME,
  WORKBOARD_BOOT_NAV,
  workboardBootAddress,
  workboardBootChunks,
  workboardBootFirst,
  workboardBootPlan,
  workboardBootViewer,
  workboardFrameChunks,
  type WorkboardBootAddress,
} from "@agency_hub_core/shared";
import { WORKBOARD_SNAPSHOT_ID } from "@agency_hub_core/contracts";
import type { FastifyReply, FastifyRequest } from "fastify";

import type { AppContext } from "../bootstrap.ts";
import type { ApiServer } from "../modules/context.ts";
import { replyAbortSignal } from "../services/analytics-budget.ts";
import { authenticateSessionToken, SESSION_COOKIE_NAME, type HumanAuthPrincipal } from "../services/auth.ts";
import { contentManagerRefusal } from "../services/content-manager-operations.ts";
import { loadEffectiveConfigField } from "../services/effective-config.ts";
import { workboardRowsMode } from "../workboard/mode.ts";
import { WB_SCHEMA } from "../workboard/moment.ts";
import { wbReaderOf } from "../workboard/reader.ts";
import { servedFromRows } from "../workboard/rows-read.ts";
import { readSnapshotRows } from "../workboard/snapshot.ts";
import { internalRequestHeaders } from "./internal-request.ts";

/**
 * Workboard's page. Whoever is served from the rows (`workboardRows`) gets it with one snapshot of them inside
 * (`WorkboardSnapshot`): the page as it is at once, then everything its first screen is made of, then the code that draws it.
 *
 * Anyone else, until the old reads go: with the live switch `workboardBoot` on, a signed-in person's page is a stream: the page itself at
 * once, so the browser loads its code while Hub reads, then the first answers of the screen (packages/shared
 * workboard-boot.ts), each as it comes: `<script>__wb(url, status, body)</script>`. The client's `fetch` takes them
 * (apps/workboard/src/shared/bootFetch.ts); one that did not come it asks for itself, so nothing here can break the page.
 *
 * Every answer is the route's own: `server.inject` with the person's cookie goes through the same sign-in, policy, narrow
 * session and hidden fields as the tab's request would. No service is called from here.
 */

/** All the reads together; what is not ready by then the tab asks for itself, and joins the read still going. */
const BOOT_MS = 1_500;
const PARALLEL_READS = 4;
/** The snapshot, from the request to its end; what is later than this the tab asks for itself. */
const SNAPSHOT_MS = 400;
/** The rows of it are read so long, the most needed first: a slow database gives a page with fewer of them, not without. */
const ROWS_MS = 250;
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
 * The address of a request that may get the stream: a person's own opening of a page, never the browser's guess of one,
 * nor a page asked for as something else (a script's `fetch`, a frame). A browser that does not say what for is believed.
 */
function bootable(request: FastifyRequest): WorkboardBootAddress | null {
  if (request.method !== "GET" || request.headers.cookie === undefined || request.headers["sec-purpose"] !== undefined) return null;
  if ((request.headers["sec-fetch-dest"] || "document") !== "document") return null;
  return workboardBootAddress(request.url);
}

/** JSON as a script's literal: nothing in it ends the script, and the two line separators older parsers refuse are named. */
export function scriptLiteral(json: string): string {
  return json.replace(/[<\u2028\u2029]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

const literalOf = (value: unknown) => scriptLiteral(JSON.stringify(value));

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

/** Who opened the page, when their answers are made of rows; `nobody` — of no one who is signed in. Null — as before the rows. */
async function rowsReaderOf(app: AppContext, request: FastifyRequest): Promise<HumanAuthPrincipal | "nobody" | null> {
  const mode = await workboardRowsMode(app);
  if (mode === "off" || mode === "shadow") return null;
  const token = request.cookies[SESSION_COOKIE_NAME];
  const principal = token === undefined ? null : await authenticateSessionToken(app, token);
  if (principal === null) return mode === "serve" ? "nobody" : null;
  return await servedFromRows(app, principal) && contentManagerRefusal("workboardRows", principal) === null ? principal : null;
}

/**
 * The page with its snapshot, as one document: the head and the empty page go at once, so the browser has the code on its way
 * while the rows are read; the entry script comes last, so it always finds them. The snapshot not there in time: the page ends
 * without it.
 */
function sendWithSnapshot(input: {
  server: Pick<ApiServer, "inject">; app: AppContext; request: FastifyRequest; reply: FastifyReply; page: Page;
  address: WorkboardBootAddress; principal: HumanAuthPrincipal | "nobody"; build: string; startedAt: number;
}): FastifyReply {
  const { server, app, request, reply, page, address, principal, build, startedAt } = input;
  const out = new PassThrough();
  // The tab closed: Fastify destroys the stream, and nothing more is written to it.
  out.on("error", () => undefined);
  const write = (text: string) => {
    if (out.writable) out.write(text);
  };
  const preloaded = new Set<string>();
  const entry = ENTRY.exec(page.body);
  const [before, after] = entry === null ? [page.body, ""] : [page.body.slice(0, entry.index), page.body.slice(entry.index)];
  const code = entry === null ? "" : `<link rel="modulepreload" crossorigin href="${entry[1]!}">`;
  reply.headers({ "content-type": "text/html; charset=utf-8", "cache-control": "private, no-store", vary: "Cookie", "x-accel-buffering": "no" });
  write(`${page.head}${code}${linksOf(page, workboardBootChunks(address), preloaded)}${before}`);
  void fill();
  return reply.send(out);

  async function fill() {
    const closed = replyAbortSignal(reply);
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<"late">((resolve) => { timer = setTimeout(resolve, Math.max(0, startedAt + SNAPSHOT_MS - Date.now()), "late"); });
    const snapshot = await Promise.race([snapshotText(closed.signal), late]).catch((err: unknown) => {
      if (!closed.signal.aborted) request.log.warn({ err }, "Workboard's page: no snapshot");
      return null;
    });
    clearTimeout(timer);
    closed.dispose();
    if (snapshot === "late") request.log.info("Workboard's page: the snapshot was late");
    else if (snapshot !== null) write(`${snapshot.links}<script type="application/json" id="${WORKBOARD_SNAPSHOT_ID}">${scriptLiteral(snapshot.json)}</script>\n`);
    if (out.writable) out.end(after + page.tail);
  }

  /** `me`, the menu and the person's «Сегодня» are the routes' own answers, letter for letter; the rows are read for the same person. */
  async function snapshotText(signal: AbortSignal): Promise<{ json: string; links: string } | null> {
    const nobody = { json: JSON.stringify({ v: 1, me: null, build }), links: "" };
    if (principal === "nobody") return nobody;
    const headers = headersOf(request);
    const ask = (url: string) => server.inject({ method: "GET", url, headers, signal, remoteAddress: request.socket.remoteAddress ?? "127.0.0.1" });
    const now = new Date();
    const asked = Promise.resolve(ask(WORKBOARD_BOOT_ME));
    const planOf = (me: Awaited<typeof asked>) => workboardBootPlan(address, workboardBootViewer(me.json()), now.getTime());
    const [me, home, nav, rows] = await Promise.all([
      asked,
      asked.then((me) => (me.statusCode === 200 && planOf(me).reads.includes(WORKBOARD_BOOT_HOME) ? ask(WORKBOARD_BOOT_HOME) : null)),
      ask(WORKBOARD_BOOT_NAV),
      wbReaderOf(app, principal, { scope: "all" }).then((reader) => readSnapshotRows(app, reader, address, build, now, startedAt + ROWS_MS)),
    ]);
    if (me.statusCode === 401) return nobody;
    if (me.statusCode !== 200 || nav.statusCode !== 200) return null;
    return {
      json: `{"v":1,"me":${me.payload},"nav":${nav.payload},${home?.statusCode === 200 ? `"home":${home.payload},` : ""}${JSON.stringify(rows).slice(1)}`,
      links: linksOf(page, planOf(me).chunks, preloaded),
    };
  }
}

export async function sendWorkboardDocument(
  server: Pick<ApiServer, "inject">,
  app: AppContext,
  request: FastifyRequest,
  reply: FastifyReply,
  dist: string,
  build: string,
): Promise<FastifyReply> {
  const startedAt = Date.now();
  const address = bootable(request);
  const built = address === null ? null : await pageOf(dist);
  if (address !== null && built !== null) {
    // The database away: the plain page, which says so itself.
    const principal = await rowsReaderOf(app, request).catch(() => null);
    if (principal !== null) return sendWithSnapshot({ server, app, request, reply, page: built, address, principal, build, startedAt });
  }
  // The switch unread (the database away): the plain page, which says so itself.
  const on = address !== null && await loadEffectiveConfigField(app.db, app.config, "workboardBoot").catch(() => false);
  const page = on ? built : null;
  if (address === null || page === null) return reply.sendFile("index.html", dist);

  const out = new PassThrough();
  // The tab closed: Fastify destroys the stream, and nothing more is written to it.
  out.on("error", () => undefined);
  const write = (text: string) => {
    if (out.writable) out.write(text);
  };
  const preloaded = new Set<string>();
  const preload = (names: readonly string[]) => linksOf(page, names, preloaded);

  reply.headers({
    "content-type": "text/html; charset=utf-8",
    "cache-control": "private, no-store",
    vary: "Cookie",
    // nginx passes each piece on as it comes.
    "x-accel-buffering": "no",
  });
  const first = workboardBootFirst(address);
  const expected = `window.__wbBootOpen=true;window.__wbExpect=${literalOf(first)};`;
  write(`${page.head}${preload(workboardBootChunks(address))}<script>${expected}</script>${page.body}`);
  void fill();
  return reply.send(out);

  async function fill() {
    // Only a closed tab cuts a read off, as it would the tab's own. A late one goes on after the page has ended: the tab
    // asks for it at once and joins it (services/read-flight.ts), where a read cut off would begin from nothing.
    const closed = replyAbortSignal(reply);
    const reading = answers(closed.signal).catch((err: unknown) => {
      if (!closed.signal.aborted) request.log.warn({ err }, "Workboard's page: the first answers failed");
    }).finally(() => { closed.dispose(); });
    let timer: NodeJS.Timeout | undefined;
    const time = new Promise<"late">((resolve) => { timer = setTimeout(resolve, BOOT_MS, "late"); });
    if (await Promise.race([reading, time]) === "late") request.log.info("Workboard's page: some of the first answers were late");
    clearTimeout(timer);
    if (out.writable) out.end(`<script>window.__wbBootOpen=false;window.dispatchEvent(new Event("wb:boot"))</script>${page!.tail}`);
  }

  /** Once the page has ended (`out` takes no more), nothing is told and no further read begins. */
  async function answers(signal: AbortSignal) {
    const headers = headersOf(request);
    const ask = (url: string) => server.inject({ method: "GET", url, headers, signal, remoteAddress: request.socket.remoteAddress ?? "127.0.0.1" });
    type Answer = Awaited<ReturnType<typeof ask>>;
    // Anything but a 200 goes without its body: the tab asks again and hears the refusal itself. `me` signed out is told
    // whole: the way to the sign-in needs no second answer.
    const tell = (url: string, answer: Answer, before = "") => {
      if (!out.writable) return;
      const whole = answer.statusCode === 200 || (url === WORKBOARD_BOOT_ME && answer.statusCode === 401);
      write(`<script>${before}__wb(${literalOf(url)},${answer.statusCode},${whole ? scriptLiteral(answer.payload) : "null"})</script>\n`);
    };

    // The cursor before any data: what changes while the rest is read is a change after it.
    if (first.includes(WORKBOARD_BOOT_LIVE)) tell(WORKBOARD_BOOT_LIVE, await ask(WORKBOARD_BOOT_LIVE));
    if (!out.writable) return;
    const me = await ask(WORKBOARD_BOOT_ME);
    if (me.statusCode !== 200) return tell(WORKBOARD_BOOT_ME, me);
    const { reads, chunks } = workboardBootPlan(address!, workboardBootViewer(me.json()), Date.now());
    write(preload(chunks));
    // The screen starts on `me`: by then it must know what else is on its way.
    tell(WORKBOARD_BOOT_ME, me, `window.__wbExpect.push(...${literalOf(reads)});`);

    const queue = [...reads];
    await Promise.all(Array.from({ length: PARALLEL_READS }, async () => {
      for (let url = queue.shift(); url !== undefined && out.writable; url = queue.shift()) tell(url, await ask(url));
    }));
  }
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
