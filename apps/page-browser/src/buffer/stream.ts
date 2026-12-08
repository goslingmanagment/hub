// The event stream to the engine (plan §4.4, step 4; spec §6.1):
//
//   engine → events.subscribe { bufferId, afterSeq }   the last number it acked
//   operator → events { bufferId, events }             ≤ 500 events or 1 MB, in order
//   engine → ack { bufferId, uptoSeq }                 committed in Postgres
//
// - Only durable events are sent, in the order of their numbers, from the
//   one after `afterSeq`. A reconnect subscribes again from the last ack:
//   what was sent and not acknowledged comes again (the engine keys events
//   by (buffer id, number), so a repeat is no duplicate).
// - The buffer id is in the subscription, in every batch and in every ack.
//   One that is not this buffer's is refused (`events.refused`, which names
//   this buffer's id): after the volume was made anew, a late ack of the old
//   buffer's number 5000 would otherwise acknowledge — and delete — events
//   the engine never had.
// - An ack covers only what this subscription sent; anything past that is
//   refused. The subscription's own `afterSeq` is the engine's word that it
//   has everything up to it: those events go.
// - The buffer keeps durably the highest number it ever sent (`sentMax`,
//   schema v4): before an event past it goes, the mark is raised over
//   everything stored (one write per advance). A subscription past the mark
//   is refused (`ahead`) as one past the last number is: the engine can only
//   have committed what was sent. A file restored from before keeps its old
//   mark, so however far its numbers grow, an old position never
//   acknowledges — deletes — its new events (PR 13, Astra's review).
// - While the stream runs — a subscription taken, its sends going through —
//   and its window has room, a batch the buffer commits is sent at once: the
//   buffer then raises the mark over it in the same commit (buffer.ts
//   `setSendsAtOnce`), and the send needs no write of its own. Otherwise the
//   mark is raised right before the send, as above. Running is known in
//   memory only: false at the start, after a reset and after a send that
//   failed.
// - A mark that could not be written is tried again by the stream itself,
//   after a growing pause (`markRetryMs`, the last one repeats; logged) —
//   also while the buffer is full: a full buffer takes no new event and has
//   no batch on its way, so nothing else would pump it, and only a send
//   lets it drain.
// - At most a few batches are on their way unacknowledged: the engine's
//   commits pace the stream, and the rest waits in the buffer (a Hub deploy,
//   a database outage: the socket is not broken, plan §4.4, step 7).
//
// - The body a `site.response` names (PR 7) goes before the batch that
//   names it, in binary frames of up to 1 MiB (send-body.ts), waiting for
//   the socket between them; its bytes count in the batch's (an event's
//   `bytes` are its JSON's and its body's). A batch without a body goes at
//   once, in the turn it was read. A body that is gone or cannot be read is
//   no fact the engine could take: its event goes as an answer not taken
//   whole (`complete: false` — a mark in Hub and a backfill), never with a
//   body that is not the one it names, and the stream does not stop on it.
//   A connection that changes while a body goes ends the batch there: the
//   next subscription sends it again, its bodies first.

import type { Ack, EventsRefused, EventsSubscribe } from "../rpc/protocol.ts";
import { makeLog, sleep, type Logger } from "../shared/util.ts";
import type { EventBuffer } from "./buffer.ts";
import { sendBody, type BodyLink } from "./send-body.ts";
import type { StoredEvent } from "./store.ts";

/** The engine's connection for bodies, as the RPC server shows it. */
export interface StreamLink extends BodyLink {
  /** Bytes queued and not yet handed to the socket. */
  backlog: () => number;
  /** Settles once the queue drained, or the connection is gone. */
  drained: () => Promise<void>;
}

export interface StreamOptions {
  maxEvents?: number;
  maxBytes?: number;
  /** Batches sent and not yet acknowledged, at most. */
  inFlightBatches?: number;
  /** The pauses before a sent mark that could not be written is tried
   *  again (the last one repeats). */
  markRetryMs?: readonly number[];
  /** Where the bodies of `site.response` go (PR 7); without it, events go
   *  as they are stored. */
  link?: StreamLink;
  /** The socket's queue mark: above it, a body waits. */
  highWaterBytes?: number;
  log?: Logger;
}

interface Subscription {
  /** The last number sent. */
  sentSeq: number;
  /** The last number the engine acknowledged. */
  ackedSeq: number;
  /** The last number of each batch on its way. */
  inFlight: number[];
}

export const STREAM_IN_FLIGHT = 4;
/** The pauses before an unwritten sent mark is tried again. */
export const STREAM_MARK_RETRY_MS: readonly number[] = [250, 500, 1000, 2000, 5000];
export const STREAM_HIGH_WATER = 256 * 1024;

/** An event whose body cannot be sent, as the engine can still take it: an
 *  answer not taken whole. */
function notWhole(json: string): string {
  try {
    const event = JSON.parse(json) as Record<string, unknown>;
    return JSON.stringify({ ...event, complete: false });
  } catch {
    return json;
  }
}

export class EventStream {
  readonly #buffer: EventBuffer;
  /** Sends one JSON message to the engine; false when no engine is linked. */
  readonly #send: (json: string) => boolean;
  readonly #log: Logger;
  readonly #inFlightBatches: number;
  #maxEvents: number;
  #maxBytes: number;
  #sub: Subscription | null = null;
  /** A subscription taken and its sends going through (memory only). */
  #streaming = false;
  #pumping = false;
  readonly #markRetryMs: readonly number[];
  /** Writes of the sent mark that failed in a row. */
  #markFailures = 0;
  #markTimer: NodeJS.Timeout | null = null;
  readonly #link: StreamLink | null;
  readonly #highWater: number;

  constructor(buffer: EventBuffer, send: (json: string) => boolean, options: StreamOptions = {}) {
    this.#buffer = buffer;
    this.#send = send;
    this.#log = options.log ?? makeLog("stream");
    this.#maxEvents = options.maxEvents ?? 500;
    this.#maxBytes = options.maxBytes ?? 1024 * 1024;
    this.#inFlightBatches = options.inFlightBatches ?? STREAM_IN_FLIGHT;
    this.#markRetryMs = options.markRetryMs ?? STREAM_MARK_RETRY_MS;
    this.#link = options.link ?? null;
    this.#highWater = options.highWaterBytes ?? STREAM_HIGH_WATER;
    // Real EventBuffer exposes setSendsAtOnce; lightweight test stubs (e.g. FakeOperator) may omit it.
    if (typeof buffer.setSendsAtOnce === "function") {
      buffer.setSendsAtOnce(() => this.#sendsAtOnce());
    }
  }

  /** Whether a batch committed now goes out at once: the stream runs, no
   *  batch with bodies is on its way, no unwritten mark waits, and the
   *  window has room. */
  #sendsAtOnce(): boolean {
    const sub = this.#sub;
    return this.#streaming && sub !== null && !this.#pumping && this.#markTimer === null && sub.inFlight.length < this.#inFlightBatches;
  }

  /** The engine's batch size (plan §4.14), within sane bounds. */
  setBatch(maxEvents: number, maxBytes: number): void {
    this.#maxEvents = Math.min(10_000, Math.max(1, Math.floor(maxEvents)));
    this.#maxBytes = Math.min(64 * 1024 * 1024, Math.max(1024, Math.floor(maxBytes)));
  }

  get subscribed(): boolean {
    return this.#sub !== null;
  }

  /** Where the subscription stands (tests, diagnostics). */
  get position(): { sentSeq: number; ackedSeq: number; inFlight: number } | null {
    const sub = this.#sub;
    return sub ? { sentSeq: sub.sentSeq, ackedSeq: sub.ackedSeq, inFlight: sub.inFlight.length } : null;
  }

  /** The engine's connection changed (a new hello, a lost link): it
   *  subscribes again. */
  reset(): void {
    if (this.#sub) this.#log("stream.ended", { sentSeq: this.#sub.sentSeq, ackedSeq: this.#sub.ackedSeq });
    this.#sub = null;
    this.#streaming = false;
    // The next subscription pumps by itself.
    if (this.#markTimer) clearTimeout(this.#markTimer);
    this.#markTimer = null;
    this.#markFailures = 0;
  }

  /** Returns the refusal to send, or null: the stream runs. */
  subscribe(message: EventsSubscribe): EventsRefused | null {
    // A buffer that cannot be opened has nothing to say about its numbers:
    // the engine subscribes again once state no longer says so.
    if (this.#buffer.unavailable) return this.#refuse("events.subscribe", "unavailable", message.bufferId, message.afterSeq);
    if (message.bufferId !== this.#buffer.id) return this.#refuse("events.subscribe", "foreign_buffer", message.bufferId, message.afterSeq);
    // The engine has more than this buffer ever gave — numbered, or sent:
    // not this buffer's history (a restored file) — nothing of it is
    // acknowledged, however far its numbers grew since.
    if (message.afterSeq > this.#buffer.lastSeq || message.afterSeq > this.#buffer.sentMax) {
      return this.#refuse("events.subscribe", "ahead", message.bufferId, message.afterSeq);
    }
    this.#buffer.acknowledge(message.afterSeq);
    this.#sub = { sentSeq: message.afterSeq, ackedSeq: message.afterSeq, inFlight: [] };
    this.#streaming = true;
    this.#log("stream.subscribed", { afterSeq: message.afterSeq, lastSeq: this.#buffer.lastSeq });
    this.pump();
    return null;
  }

  ack(message: Ack): EventsRefused | null {
    if (this.#buffer.unavailable) return this.#refuse("ack", "unavailable", message.bufferId, message.uptoSeq);
    if (message.bufferId !== this.#buffer.id) return this.#refuse("ack", "foreign_buffer", message.bufferId, message.uptoSeq);
    const sub = this.#sub;
    if (!sub) return this.#refuse("ack", "not_subscribed", message.bufferId, message.uptoSeq);
    if (message.uptoSeq > sub.sentSeq) return this.#refuse("ack", "beyond_sent", message.bufferId, message.uptoSeq);
    if (message.uptoSeq <= sub.ackedSeq) return null;
    sub.ackedSeq = message.uptoSeq;
    sub.inFlight = sub.inFlight.filter((last) => last > message.uptoSeq);
    this.#buffer.acknowledge(message.uptoSeq);
    this.pump();
    return null;
  }

  /** Sends what is durable and not sent, while the window allows. A batch
   *  with bodies goes on after this returns; the stream pumps again after
   *  it. */
  pump(): void {
    if (this.#pumping) return;
    this.#pumping = true;
    let handedOver = false;
    try {
      for (;;) {
        const sub = this.#sub;
        if (!sub || sub.inFlight.length >= this.#inFlightBatches) return;
        const envelope = `{"type":"events","bufferId":${JSON.stringify(this.#buffer.id)},"events":[`;
        const events = this.#buffer.readEvents(sub.sentSeq, this.#maxEvents, this.#maxBytes - envelope.length - 2);
        if (events.length === 0) return;
        // Nothing goes past the durable mark: it is raised first, over
        // everything stored now; not raised, nothing goes — and the stream
        // tries again itself after a pause (a full buffer has no commit and
        // no ack to pump it).
        if (events.at(-1)!.seq > this.#buffer.sentMax) {
          if (!this.#buffer.raiseSentMax()) {
            this.#retryMark();
            return;
          }
          this.#markFailures = 0;
        }
        if (this.#link !== null && events.some((event) => typeof event.bodyId === "string")) {
          handedOver = true;
          void this.#withBodies(sub, envelope, events, this.#link).finally(() => {
            this.#pumping = false;
            this.pump();
          });
          return;
        }
        if (!this.#sendJson(`${envelope}${events.map((event) => event.json).join(",")}]}`)) {
          this.reset();
          return;
        }
        sub.sentSeq = events.at(-1)!.seq;
        sub.inFlight.push(sub.sentSeq);
      }
    } finally {
      if (!handedOver) this.#pumping = false;
    }
  }

  /** One batch whose events name bodies: each body's frames, then the
   *  batch. Ends quietly when the subscription or the connection changes. */
  async #withBodies(sub: Subscription, envelope: string, events: StoredEvent[], link: StreamLink): Promise<void> {
    const epoch = link.epoch();
    const room = async (at: number): Promise<boolean> => {
      while (link.epoch() === at && this.#sub === sub && link.backlog() > this.#highWater) {
        await link.drained();
        if (link.backlog() > this.#highWater) await sleep(5);
      }
      return link.epoch() === at && this.#sub === sub;
    };
    const out: string[] = [];
    for (const event of events) {
      if (typeof event.bodyId !== "string") {
        out.push(event.json);
        continue;
      }
      const sent = await sendBody(event.bodyId, epoch, link, (bodyId) => this.#buffer.openBody(bodyId), room, this.#log);
      if (sent === "gone" || this.#sub !== sub) return;
      if (sent !== "sent") this.#log("stream.body_not_sent", { seq: event.seq, bodyId: event.bodyId, why: sent, as: "an answer not taken whole" });
      out.push(sent === "sent" ? event.json : notWhole(event.json));
    }
    if (!(await room(epoch))) return;
    if (!this.#sendJson(`${envelope}${out.join(",")}]}`)) {
      this.reset();
      return;
    }
    sub.sentSeq = events.at(-1)!.seq;
    sub.inFlight.push(sub.sentSeq);
  }

  /** One message to the engine; a send that fails or throws ends running. */
  #sendJson(json: string): boolean {
    let sent = false;
    try {
      sent = this.#send(json);
    } finally {
      if (!sent) this.#streaming = false;
    }
    return sent;
  }

  /** The sent mark could not be written: pump again after a pause, once. */
  #retryMark(): void {
    if (this.#markTimer) return;
    const wait = this.#markRetryMs[Math.min(this.#markFailures, this.#markRetryMs.length - 1)] ?? 1000;
    this.#markFailures += 1;
    this.#log("stream.mark.unwritten", { failures: this.#markFailures, retryInMs: wait, sentMax: this.#buffer.sentMax, lastSeq: this.#buffer.lastSeq });
    this.#markTimer = setTimeout(() => {
      this.#markTimer = null;
      this.pump();
    }, wait);
    this.#markTimer.unref();
  }

  #refuse(of: EventsRefused["of"], reason: EventsRefused["reason"], givenBufferId: string, givenSeq: number): EventsRefused {
    this.#log("stream.refused", { of, reason, givenBufferId, givenSeq, bufferId: this.#buffer.id, lastSeq: this.#buffer.lastSeq });
    return { type: "events.refused", of, reason, bufferId: this.#buffer.id, givenBufferId, givenSeq };
  }
}
