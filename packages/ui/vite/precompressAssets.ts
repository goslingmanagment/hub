/**
 * A build-only Vite plugin: beside each file of the build's `assets/`, its brotli and gzip copies (`x.js.br`,
 * `x.js.gz`), made once at the best level. Hub serves them as they are (`preCompressed` of @fastify/static, server.ts):
 * nothing is compressed on a request, and brotli at level 11 is smaller than what nginx makes on the fly.
 *
 * A file that hardly shrinks gets none (a woff2 is brotli inside already): Hub then sends the file itself.
 *
 * Outside `src` on purpose, as stripRouteProse.ts: a plain plugin object, compiled by no app's tsconfig.
 */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";

const COMPRESSIBLE = /^assets\/.+\.(?:css|js|json|svg|txt|woff2?|ttf|otf)$/;
/** A copy is kept only when it saves at least this much of the file. */
const WORTH = 0.05;

const brotli = promisify(brotliCompress);
const gzipped = promisify(gzip);

export async function compressedCopies(source: Buffer): Promise<Array<{ extension: ".br" | ".gz"; content: Buffer }>> {
  const [br, gz] = await Promise.all([
    brotli(source, { params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_SIZE_HINT]: source.length } }),
    gzipped(source, { level: 9 }),
  ]);
  const copies = [{ extension: ".br" as const, content: br }, { extension: ".gz" as const, content: gz }];
  return copies.filter(({ content }) => content.length <= source.length * (1 - WORTH));
}

export function precompressAssets() {
  return {
    name: "hub:precompress-assets",
    apply: "build" as const,
    // From the disk, after everything: Vite still rewrites chunks (their preload lists) while it generates the bundle.
    async writeBundle({ dir }: { dir?: string | undefined }, bundle: Record<string, unknown>) {
      if (dir === undefined) return;
      await Promise.all(Object.keys(bundle).filter((file) => COMPRESSIBLE.test(file)).map(async (file) => {
        const path = join(dir, file);
        for (const { extension, content } of await compressedCopies(await readFile(path))) await writeFile(`${path}${extension}`, content);
      }));
    },
  };
}
