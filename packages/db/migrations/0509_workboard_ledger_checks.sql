-- agency-hub:rollback-compatible — the marks of one more table; the previous image writes it as before and reads none of them.
-- 0509_workboard_ledger_checks.sql
--
-- Workboard's rows of pay say when the ledger last rebuilt the debts and read the payout sheets: `checks` moves with those,
-- twice an hour. The rest of the row is rewritten every half a minute and stays nobody's input.
set local lock_timeout = '5s';

select wb_track('wb_ledger_state', '{work}', '{checks}',
  '{one,instance,rev,as_of,whole_at,filled_from,recent_from,feeds,failing_since,problem}', '{}');
