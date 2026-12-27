import type { Pool, PoolClient, QueryResult } from "pg";

import { WB_DAY_MARK, WB_GONE_KIND, WB_KEY_MARK } from "@agency_hub_core/db";
import type { WbLane } from "@agency_hub_core/shared";

import type { WbKind } from "../../apps/runtime/src/workboard/kind.ts";
import { WbLaneSteps } from "../../apps/runtime/src/workboard/lane.ts";
import { WB_KINDS } from "../../apps/runtime/src/workboard/registry.ts";
import { settledByHand } from "./workboard-rows.ts";

/**
 * The projector of a test that has none (helpers/settled-rows.ts): every mark is taken before an answer is made of the rows,
 * and every row whose moment came, and a kind never computed is computed whole, as `RowsBench.settle` does it. A run asks
 * for 715 answers, and what they waited for was a third of all the time of its tests. So here
 *
 * - whether there is anything to do is one question (`waiting`), and for four answers of ten there is not;
 * - a step asks the database each question once (`askingOnce`).
 */

const LANES = ["chat", "work"] as const;
/** `RowsBench` computes by the same formula: a database that goes from one to the other is not computed anew. */
const RULE = "bench";
/** Marks that gather for a while in life, and rows put off, are taken at once here, and all of them by one step. */
const KINDS: readonly WbKind[] = WB_KINDS.map(({ atOnce: _few, ...kind }) => ({
  ...kind, inputs: kind.inputs.map((input) => (input.table === undefined ? input : {
    table: input.table, coalesceMs: 0, keysOf: async (...asked) => [...await input.keysOf(...asked), ...await input.later?.keysOf(...asked) ?? []],
  })),
}));
const OPTIONS = { kinds: KINDS, ruleHashOf: () => RULE, logger: { info: () => undefined, warn: () => undefined, error: () => undefined } };

/** Answers of one database are given one after another. */
const settling = new WeakMap<Pool, Promise<void>>();

export async function settleForAnswer(pool: Pool): Promise<void> {
  if (settledByHand.has(pool)) return;
  const turn = (settling.get(pool) ?? Promise.resolve()).then(() => settled(pool));
  settling.set(pool, turn.catch(() => undefined));
  await turn;
}

async function settled(pool: Pool): Promise<void> {
  const now = new Date();
  const { prepared, marked } = await waiting(pool, now);
  for (const lane of LANES) {
    if (prepared && !marked.includes(lane)) continue;
    const steps = new WbLaneSteps({ ...OPTIONS, lane, pool: askingOnce(pool), now: () => now });
    if (!prepared) await steps.prepare();
    for (let step = 0; (await steps.step()).more; step += 1) if (step > 200) throw new Error(`The lane ${lane} does not come to rest`);
  }
}

/**
 * It is asked of the database every time and never remembered, so a table emptied between two tests or a mark made through
 * another pool is seen like any other.
 *
 * `prepared` — every kind was computed whole by this formula and none is left of another formula or lane, or of a kind
 * nobody knows (`WbLaneSteps.prepare`). `marked` — the lanes with a mark of the data, a row asked for by now, or one whose
 * moment came (`WbLaneSteps.step`).
 */
async function waiting(pool: Pool, now: Date): Promise<{ prepared: boolean; marked: WbLane[] }> {
  const { rows } = await pool.query<{ prepared: boolean; marked: WbLane[] }>({
    name: "wb_bench_waiting",
    text: `
    with mine as (select * from unnest($1::text[], $2::text[], $3::int[]) as m(kind, lane, schema))
    select not exists (select 1 from mine m where not exists (
                         select 1 from wb_kinds k where k.kind = m.kind and k.lane = m.lane and k.schema = m.schema and k.rule_hash = $4))
           and not exists (select 1 from wb_kinds k where not exists (select 1 from mine m where m.kind = k.kind and m.lane = k.lane)
                              and (k.rule_hash <> '' or k.verified or k.filled_from is not null))
           and not exists (select 1 from wb_rows r where r.kind <> $5 and not exists (select 1 from mine m where m.kind = r.kind and m.lane = r.lane)) as prepared,
           array(select d.lane from wb_dirty d where d.src <> all($6::text[]) or (d.src = $7 and d.marked_at <= $8::timestamptz)
                 union select r.lane from wb_rows r where r.due_at <= $8::timestamptz and not r.deleted) as marked`,
    values: [
      KINDS.map((kind) => kind.kind), KINDS.map((kind) => kind.lane), KINDS.map((kind) => kind.schema), RULE,
      WB_GONE_KIND, [WB_KEY_MARK, WB_DAY_MARK], WB_KEY_MARK, now.toISOString(),
    ],
  });
  return rows[0]!;
}

/**
 * What a step writes, and so may read otherwise the second time. `wb_projector` may write one column besides (0517,
 * `shift_reviews.stale_at`): it may not read it, and that is done beside a step, which has nothing beside it here.
 */
const OF_THE_STEP = /\bwb_|\b(?:insert into|update|delete from)\b/i;

/**
 * The same pool, where a transaction asks each question of the data once. A step is one snapshot from its first statement to
 * its last (repeatable read) and one role, and a dozen kinds read the same people, pages and sales in it by the same words:
 * until it ends the answer to the same text with the same parameters is the same, unless it is of the rows the step itself
 * writes. The rest is asked by name, so each text is parsed and planned once for a connection and not each time: on tables of
 * ten rows that is most of what a question costs.
 */
function askingOnce(pool: Pool): Pool {
  return {
    connect: async () => {
      const client = await pool.connect();
      const send = (...args: unknown[]) => (client as unknown as { query: (...args: unknown[]) => Promise<QueryResult> }).query(...args);
      const answers = new Map<string, Promise<QueryResult>>();
      const query = (config: string | { text: string }, ...rest: unknown[]): Promise<QueryResult> => {
        const text = typeof config === "string" ? config : config.text;
        if (/^\s*begin\b/i.test(text)) {
          answers.clear();
          return send(`${text}; set local plan_cache_mode = force_generic_plan`);
        }
        const ask = () => (typeof config === "string" || rest.length === 0 ? send(config, ...rest) : send({ ...config, name: nameOf(text) }, ...rest));
        if (!/^\s*(?:select|with)\b/i.test(text) || OF_THE_STEP.test(text)) return ask();
        const question = JSON.stringify([config, rest], (_key, value: unknown) => (typeof value === "bigint" ? String(value) : value));
        const answer = answers.get(question) ?? ask();
        answers.set(question, answer);
        // One that failed took its savepoint with it, and is asked anew after that.
        answer.catch(() => answers.delete(question));
        // A copy each time: whoever asked may sort or fill in what it got.
        return answer.then((result) => ({ ...result, rows: copied(result.rows) }));
      };
      return Object.create(client, { query: { value: query }, release: { value: () => client.release() } }) as PoolClient;
    },
  } as unknown as Pool;
}

const names = new Map<string, string>();
function nameOf(text: string): string {
  const name = names.get(text) ?? `wb_bench_${names.size}`;
  names.set(text, name);
  return name;
}

/** As the driver gives it: plain objects, lists, dates, bytes (which `structuredClone` would make an array of numbers). */
function copied<Value>(value: Value): Value {
  if (typeof value !== "object" || value === null) return value;
  if (Array.isArray(value)) return value.map(copied) as Value;
  if (Buffer.isBuffer(value)) return Buffer.from(value) as Value;
  if (Object.getPrototypeOf(value) !== Object.prototype) return structuredClone(value);
  const copy: Record<string, unknown> = {};
  for (const name in value) copy[name] = copied(value[name]);
  return copy as Value;
}
