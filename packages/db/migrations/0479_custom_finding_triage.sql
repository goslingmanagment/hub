-- agency-hub:rollback-compatible — the column has a default, the reason list only widens and checks already skip a transaction with either source.
-- Leave outstanding decisions with the people who reviewed them. Only new findings
-- can be cleared by a reader. A person bringing one back also opts it out permanently.
alter table custom_findings add column manual_only boolean not null default true;
alter table custom_findings alter column manual_only set default false;

alter table custom_findings drop constraint if exists custom_findings_dismiss_check;
alter table custom_findings add constraint custom_findings_dismiss_check check (
  (dismiss_reason is null or dismiss_reason in ('not_custom', 'sexting', 'unused', 'duplicate', 'test', 'not_asked', 'delivered', 'not_agreed'))
  and ((status = 'dismissed') = (dismiss_reason is not null)));

-- A report and a tip note can arrive concurrently for the same Hub transaction.
-- Separate purchases and message references must remain independent.
create unique index custom_findings_transaction_idx on custom_findings (ref) where source in ('sale', 'shift_report');
