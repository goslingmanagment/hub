import { readWbRows, type Database, type WbRowKey, type WbStoredRow } from "@agency_hub_core/db";
import type { WbKindName } from "@agency_hub_core/shared";

const ONE = 192_000;

interface Entry { stamp: string; epoch: string; row: WbStoredRow; bytes: number }
interface Memory { rows: Map<string, Entry>; bytes: number; maxRows: number; maxBytes: number }

// Keep the large contact documents from evicting the journal. Both limits are per database pool.
const memories = new WeakMap<Database, Memory>();
const contacts = new WeakMap<Database, Memory>();
function memoryFor(db: Database, kind: WbKindName) {
  const pulse = kind === "pulse";
  const pool = pulse ? contacts : memories;
  let memory = pool.get(db);
  if (!memory) {
    memory = { rows: new Map(), bytes: 0, maxRows: pulse ? 8_000 : 16_000, maxBytes: pulse ? 24_000_000 : 20_000_000 };
    pool.set(db, memory);
  }
  return memory;
}

// Freeze shared input. The reader's cut of it still comes from forViewer on each request.
export function immutable<T>(row: T) {
  function lock(value: unknown): void {
    if (value === null || typeof value !== "object" || Object.isFrozen(value)) return;
    for (const child of Object.values(value)) lock(child);
    Object.freeze(value);
  }
  lock(row);
  return row;
}

function keep(memory: Memory, id: string, entry: Entry) {
  memory.bytes -= memory.rows.get(id)?.bytes ?? 0;
  memory.rows.delete(id);
  memory.rows.set(id, entry);
  memory.bytes += entry.bytes;
  while (memory.bytes > memory.maxBytes || memory.rows.size > memory.maxRows) {
    const first = memory.rows.keys().next().value!;
    memory.bytes -= memory.rows.get(first)!.bytes;
    memory.rows.delete(first);
  }
}

/**
 * Reuse the stored document, never a reader's answer. Postgres selected every key, audience and version in this
 * snapshot. Each immutable row still goes through wireOf, including the cut for the current viewer.
 * Used only for the tab and the page. A decision or a write reads the source.
 */
export async function readDocuments(
  db: Database | undefined, tx: Database, epoch: string, kind: WbKindName, keys: readonly WbRowKey[],
): Promise<Map<string, WbStoredRow>> {
  const found = new Map<string, WbStoredRow>();
  if (keys.length === 0) return found;
  if (!db || kind === "report") {
    const rows = await readWbRows(tx, [{ kind, keys: keys.map(({ key }) => key) }]);
    return new Map(rows.map((row) => [row.key, row]));
  }
  const missing = new Map<string, string | null>();
  const memory = memoryFor(db, kind);
  for (const { key, stamp } of keys) {
    const id = `${kind}:${key}`;
    const entry = memory.rows.get(id);
    if (entry && entry.epoch === epoch && entry.stamp === stamp) {
      keep(memory, id, entry);
      found.set(key, entry.row);
    } else missing.set(key, stamp);
  }
  if (!missing.size) return found;
  for (const row of await readWbRows(tx, [{ kind, keys: [...missing.keys()] }])) {
    found.set(row.key, row);
    const stamp = missing.get(row.key);
    if (!stamp?.startsWith(`${row.rev}:`)) continue;
    const existing = memory.rows.get(`${kind}:${row.key}`);
    if (existing && existing.epoch === epoch && existing.row.rev > row.rev) continue;
    const bytes = Buffer.byteLength(JSON.stringify(row));
    if (bytes <= ONE) keep(memory, `${kind}:${row.key}`, { stamp, epoch, row: immutable(row), bytes });
  }
  return found;
}
