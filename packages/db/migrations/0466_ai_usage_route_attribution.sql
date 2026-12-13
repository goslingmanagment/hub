-- agency-hub:rollback-compatible — earlier images ignore the nullable requested_model and defaulted model_pinned columns.
-- Track the originally requested model separately from the served model when a fallback chain ran,
-- and mark explicit pinned model calls (CLI smoke / raw gateway) so they never pollute live outage streaks.
alter table ai_usage_events add column requested_model text;
alter table ai_usage_events add column model_pinned boolean not null default false;
