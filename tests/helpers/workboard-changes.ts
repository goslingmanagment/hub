import type { Pool, PoolClient } from "pg";

import type { Catalog } from "./workboard-answers.ts";

/** The changes `touch` (workboard-rows.ts) makes to a fixture, one by one: what they are, and what each of them writes. */

/** Rows of one table tried. */
const ROWS_TRIED = 3;

export const ident = (name: string) => `"${name.replaceAll('"', '""')}"`;
const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;

interface Column { name: string; type: string; array: boolean; nullable: boolean; parent: { table: string; column: string } | null; listed: string[] }
export interface TrackedTable { name: string; columns: Column[]; written: string[]; rows: string[] }

export async function trackedTables(pool: Pool): Promise<TrackedTable[]> {
  const columns = await pool.query<{
    table_name: string; name: string; type: string; is_array: boolean; nullable: boolean; tracked: boolean; generated: boolean;
    parent_table: string | null; parent_column: string | null; checks: string | null;
  }>(`
    select w.table_name, a.attname as name, coalesce(b.typname, t.typname) as type, b.oid is not null as is_array, not a.attnotnull as nullable,
           w.mode = 'tracked' as tracked, a.attgenerated <> '' as generated,
           (select c.confrelid::regclass::text from pg_constraint c where c.conrelid = a.attrelid and c.contype = 'f' and c.conkey = array[a.attnum] limit 1) as parent_table,
           (select p.attname from pg_constraint c join pg_attribute p on p.attrelid = c.confrelid and p.attnum = c.confkey[1]
             where c.conrelid = a.attrelid and c.contype = 'f' and c.conkey = array[a.attnum] limit 1) as parent_column,
           (select string_agg(pg_get_constraintdef(c.oid), ' ') from pg_constraint c where c.conrelid = a.attrelid and c.contype = 'c' and a.attnum = any(c.conkey)) as checks
      from wb_tracked w join pg_attribute a on a.attrelid = to_regclass(quote_ident(w.table_name)) and a.attname = w.column_name
      join pg_type t on t.oid = a.atttypid left join pg_type b on b.oid = t.typelem and t.typcategory = 'A'
     order by w.table_name, a.attnum`);
  const tables = new Map<string, TrackedTable>();
  for (const row of columns.rows) {
    const table = tables.get(row.table_name) ?? { name: row.table_name, columns: [], written: [], rows: [] };
    tables.set(row.table_name, table);
    if (!row.generated) table.written.push(row.name);
    if (!row.tracked || row.generated) continue;
    table.columns.push({
      name: row.name, type: row.type, array: row.is_array, nullable: row.nullable,
      parent: row.parent_table === null ? null : { table: row.parent_table, column: row.parent_column! },
      listed: [...new Set([...(row.checks ?? "").matchAll(/'((?:[^']|'')*)'::text/g)].map((match) => match[1]!.replaceAll("''", "'")))],
    });
  }
  await Promise.all([...tables.values()].map(async (table) => {
    table.rows = (await pool.query<{ row: string }>(`select ctid::text as row from ${ident(table.name)} order by ctid limit ${ROWS_TRIED}`)).rows.map((one) => one.row);
  }));
  return [...tables.values()];
}

/** Every third of them, say, from the second: each is in one part of the three and no other. */
export const partOf = <One>(all: readonly One[], { at, of }: { at: number; of: number }): One[] => all.filter((_, index) => index % of === at);

/** One change of one row. */
export interface Change {
  /** As the report names it. */
  what: string;
  text: string;
  /** The row is put back, as `kept` read it before (`$1` of `again`). */
  back: { kept: string; again: string } | null;
}

/** What is tried on one row: each column given other values, and the whole of it taken out, and put back. */
export interface RowChanges { columns: { what: string; values: Change[] }[]; out: Change[] }

export async function changesOf(pool: Pool, table: TrackedTable): Promise<RowChanges[]> {
  const name = ident(table.name);
  const written = table.written.map(ident).join(", ");
  const rows: RowChanges[] = [];
  for (const row of table.rows) {
    const here = `where ctid = ${literal(row)}`;
    const columns: RowChanges["columns"] = [];
    for (const column of table.columns) {
      const what = `${table.name}.${column.name}`;
      columns.push({ what, values: (await otherValues(pool, table.name, column, row)).map((value) => ({
        what, back: null, text: `update ${name} set ${ident(column.name)} = ${value} ${here} and ${ident(column.name)} is distinct from ${value}`,
      })) });
    }
    const text = `delete from ${name} ${here}`;
    rows.push({ columns, out: [{ what: `${table.name} (delete)`, text, back: null }, {
      what: `${table.name} (insert)`, text,
      back: {
        kept: `select to_jsonb(t)::text as row from ${name} t ${here}`,
        again: `insert into ${name} (${written}) overriding system value select ${written} from jsonb_populate_record(null::${name}, $1::jsonb)`,
      },
    }] });
  }
  return rows;
}

export const putBack = ({ again }: NonNullable<Change["back"]>, row: string): string => again.replace("$1", () => literal(row));

/** SQL of values the column may hold instead of its own; the database refuses the ones it may not. */
async function otherValues(pool: Pool, table: string, column: Column, row: string): Promise<string[]> {
  const name = ident(column.name);
  const none = column.nullable ? ["null"] : [];
  if (column.parent !== null) {
    const parent = ident(column.parent.column);
    const others = await pool.query<{ value: string }>(`select ${parent}::text as value from ${ident(column.parent.table)}
      where ${parent} is distinct from (select ${name} from ${ident(table)} where ctid = $1) order by ${parent} limit 2`, [row]);
    return [...others.rows.map((one) => literal(one.value)), ...none];
  }
  if (column.array) return ["'{}'", ...none];
  switch (column.type) {
    case "int2": case "int4": case "int8": case "numeric": case "float4": case "float8": return [`${name} + 1`, `coalesce(${name}, 0) + 7`, ...none];
    case "timestamptz": case "timestamp":
      return [`${name} - interval '1 day'`, `${name} + interval '1 day'`, `coalesce(${name}, clock_timestamp())`, ...none];
    case "date": return [`${name} - 1`, `${name} + 1`, `coalesce(${name}, current_date)`, ...none];
    case "bool": return [`not coalesce(${name}, false)`, ...none];
    case "json": case "jsonb": return ["'{}'", ...none];
    case "uuid": return ["gen_random_uuid()", ...none];
    case "bytea": return ["'\\x00'", ...none];
    default:
      return [
        ...column.listed.slice(0, 6).map(literal),
        // A number written as a text stays one: a fan, a message.
        ...(column.listed.length > 0 ? [] : [`case when ${name} ~ '^\\d{1,17}$' then (${name}::bigint + 1)::text else coalesce(${name}, '') || 'x' end`]),
        ...none,
      ];
  }
}

/**
 * Makes each change, sees which tables it wrote (its triggers' and cascades' too, by Postgres' own count for this
 * transaction) and takes it back, all in one round trip. A refused one is null: the database did not let it be made, or
 * nothing came of it. `raise` undoes a change to its block's beginning and leaves the variables as they are; the counts go
 * on, so what a refused change wrote before it was refused is counted to the next one: a table too many, never one too few.
 */
const DRY_RUN = `
create function pg_temp.wb_writes(p_tables oid[]) returns bigint[] language sql as $f$
  select array_agg(pg_stat_get_xact_tuples_inserted(id) + pg_stat_get_xact_tuples_updated(id) + pg_stat_get_xact_tuples_deleted(id) order by n)
    from unnest(p_tables) with ordinality as t(id, n)
$f$;
create function pg_temp.wb_dry_run(p_changes jsonb, p_tables oid[]) returns setof int[] language plpgsql as $f$
declare
  v_change jsonb;
  v_row    jsonb;
  v_rows   bigint;
  v_counts bigint[] := pg_temp.wb_writes(p_tables);
  v_before bigint[];
  v_tables int[];
begin
  for v_change in select value from jsonb_array_elements(p_changes) with ordinality order by ordinality loop
    v_tables := null;
    begin
      if v_change ? 'kept' then execute v_change ->> 'kept' into v_row; end if;
      execute v_change ->> 'text';
      get diagnostics v_rows = row_count;
      if v_rows > 0 and v_change ? 'kept' then
        execute v_change ->> 'again' using v_row;
        get diagnostics v_rows = row_count;
      end if;
      if v_rows > 0 then
        v_before := v_counts;
        v_counts := pg_temp.wb_writes(p_tables);
        v_tables := array(select n from unnest(v_before, v_counts) with ordinality as t(before, after, n) where before <> after);
      end if;
      raise exception using errcode = 'WBTRY';
    exception
      when sqlstate 'WBTRY' then null;
      when others then v_tables := null;
    end;
    return next v_tables;
  end loop;
end $f$`;

/** The tables each change writes; null — it is refused. */
export async function dryRun(client: PoolClient, { tables }: Catalog, changes: readonly Change[]): Promise<Map<Change, ReadonlySet<string> | null>> {
  await client.query(DRY_RUN);
  await client.query("begin");
  try {
    const { rows } = await client.query<{ tables: number[] | null }>("select tables from pg_temp.wb_dry_run($1::jsonb, $2::oid[]) as tables", [
      JSON.stringify(changes.map(({ text, back }) => ({ text, ...back }))), tables.map((table) => table.id),
    ]);
    if (rows.length !== changes.length) throw new Error(`${rows.length} answers to ${changes.length} changes`);
    return new Map(changes.map((change, index) => {
      const written = rows[index]!.tables;
      return [change, written === null ? null : new Set(written.map((n) => tables[n - 1]!.name))];
    }));
  } finally {
    await client.query("rollback");
  }
}
