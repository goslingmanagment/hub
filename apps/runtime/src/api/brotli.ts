import { promisify } from "node:util";
import { brotliCompress, constants, createBrotliCompress, type BrotliOptions } from "node:zlib";

import type { FastifyReply, FastifyRequest } from "fastify";

/**
 * Workboard's page and its rows go out compressed by Hub itself: nginx before it knows gzip alone, on the fly at its lowest
 * level. Brotli of the middle quality takes no more time and leaves about a third less: a report is sixty kilobytes of the
 * same words as the one before it, further back than gzip looks.
 */
const OPTIONS: BrotliOptions = {
  params: { [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT, [constants.BROTLI_PARAM_QUALITY]: 5, [constants.BROTLI_PARAM_LGWIN]: 22 },
};

export const takesBrotli = ({ headers }: Pick<FastifyRequest, "headers">): boolean => /\bbr\b/.test(String(headers["accept-encoding"] ?? ""));

export const brotliStream = () => createBrotliCompress(OPTIONS);

const compress = promisify(brotliCompress);
/** Less than a packet or two gains nothing. */
const SMALL = 2_000;

/** A route's `onSend`: its whole answer at once. */
export async function brotliAnswer(request: FastifyRequest, reply: FastifyReply, payload: unknown): Promise<unknown> {
  if (typeof payload !== "string" || payload.length < SMALL || !takesBrotli(request)) return payload;
  reply.header("content-encoding", "br").removeHeader("content-length");
  return compress(payload, OPTIONS);
}
