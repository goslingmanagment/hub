-- agency-hub:rollback-compatible — the older reader ignores this nullable sidecar.
alter table transaction_tip_contexts add column targets jsonb;
