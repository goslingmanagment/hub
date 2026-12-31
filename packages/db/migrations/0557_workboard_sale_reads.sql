-- agency-hub:rollback-compatible — derived columns and indexes. The previous image writes the same documents.
-- The two dimensions of a sale question (packages/shared/src/wb/rows.ts). An index follows the very revision
-- of the sale, including a split, a report correction or a deletion. No separate writer or backfill is needed.
set local lock_timeout = '2s';
set local statement_timeout = '5s';

-- A split can belong to non-adjacent days. The stored strings are ISO calendar days. Use make_date so the
-- index never depends on the connection's timezone or DateStyle.
create function wb_sale_days(bought date, contents jsonb) returns datemultirange
language sql immutable parallel safe as $$
  select range_agg(daterange(d, d, '[]')) from (
    select bought as d
    union all
    select make_date(substr(credited,1,4)::int, substr(credited,6,2)::int, substr(credited,9,2)::int)
    from (
      select coalesce(s->>'day', s->>'counted') as credited
      from jsonb_array_elements(case when jsonb_typeof(contents #> '{home,shares}') = 'array'
        then contents #> '{home,shares}' else '[]'::jsonb end) s
    ) shares
    where credited ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' and pg_input_is_valid(credited, 'date')
  ) dates where d is not null
$$;

create function wb_sale_holders(contents jsonb) returns bigint[]
language sql immutable parallel safe as $$
  select array(
    select (s->>'userId')::bigint
    from jsonb_array_elements(case when jsonb_typeof(contents #> '{home,shares}') = 'array'
        then contents #> '{home,shares}' else '[]'::jsonb end) s
    where s->>'userId' ~ '^[0-9]{1,18}$'
  )
$$;

-- Store the projections once. A broad journal read can walk the primary key in order
-- without decoding the JSON of every candidate or sorting the matches of an expression index.
-- Add both together so this small table is rewritten just once, with bounded lock and run times.
alter table wb_rows
  add column sale_days datemultirange generated always as
    (case when kind='sale' and not deleted then wb_sale_days(day, doc) end) stored,
  add column sale_holders bigint[] generated always as
    (case when kind='sale' and not deleted then wb_sale_holders(doc) end) stored;

create index wb_sale_days_idx on wb_rows using gist (sale_days) where kind='sale' and not deleted;
create index wb_sale_holders_idx on wb_rows using gin (sale_holders) where kind='sale' and not deleted;
