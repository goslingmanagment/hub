import { sql } from "drizzle-orm";

import type { Database } from "../client.ts";
import { doubtWbKind } from "./workboard-rows.ts";

/** Where what is tracked for Workboard's rows (`wb_tracked`, 0487) and the database itself say different things. */
export interface WbTrackDrift {
  table: string;
  /** Null — of the whole table. */
  column: string | null;
  what:
    /** A column no migration named: a change of it reaches no row. */
    | "not_named"
    /** Named, and there is none. */
    | "gone"
    /** A trigger is missing or switched off. */
    | "trigger"
    /** The role reads a column it must not, or cannot read one it must. */
    | "granted" | "refused";
}

/** Read from the catalogue alone; runs as the application, not as the role. Empty — everything is as the migrations named it. */
export async function listWbTrackDrift(db: Database): Promise<WbTrackDrift[]> {
  const result = await db.execute<{ table_name: string; column_name: string | null; what: WbTrackDrift["what"] }>(sql`
    with tables as (
      select distinct table_name, to_regclass(quote_ident(table_name)) as oid from wb_tracked
    ), columns as (
      select t.table_name, a.attname::text as column_name, has_column_privilege('wb_projector', t.oid, a.attnum, 'select') as readable
        from tables t join pg_attribute a on a.attrelid = t.oid and a.attnum > 0 and not a.attisdropped
    )
    select coalesce(c.table_name, w.table_name) as table_name, coalesce(c.column_name, w.column_name) as column_name,
           case when w.table_name is null then 'not_named' when c.table_name is null then 'gone' when c.readable then 'granted' else 'refused' end as what
      from columns c full join wb_tracked w on w.table_name = c.table_name and w.column_name = c.column_name
     where w.table_name is null or c.table_name is null or c.readable <> (w.mode = 'tracked')
    union all
    select t.table_name, null, 'trigger'
      from tables t cross join (values ('wb_touch_row'), ('wb_touch_update'), ('wb_touch_all')) as n(name)
     where not exists (select 1 from pg_trigger g where g.tgrelid = t.oid and g.tgname = n.name and g.tgenabled in ('O', 'A'))
     order by 1, 2`);
  return result.rows.map((row) => ({ table: row.table_name, column: row.column_name, what: row.what }));
}

/** The tables whose writes leave marks. */
export async function listWbTrackedTables(db: Database): Promise<string[]> {
  const result = await db.execute<{ table_name: string }>(sql`select distinct table_name from wb_tracked order by 1`);
  return result.rows.map((row) => row.table_name);
}

/**
 * The marks of a table are switched off or on again. It waits for the table's writers for five seconds at most, and holds
 * them for an instant; a table that stayed busy fails, and the call is repeated. What was written while they were off left
 * no mark: after they are on, the rows are computed anew.
 */
export async function switchWbTracking(db: Database, table: string, on: boolean): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(sql`set local lock_timeout = '5s'`);
    const action = sql.raw(on ? "enable" : "disable");
    await tx.execute(sql`alter table ${sql.identifier(table)} ${action} trigger wb_touch_row, ${action} trigger wb_touch_update, ${action} trigger wb_touch_all`);
    // With no marks, an empty queue cannot prove that the classification of an open transcript is current.
    if (!on && (table === "message_archive" || table === "dm_live_messages")) await doubtWbKind(tx, "burst", new Date());
  });
}
