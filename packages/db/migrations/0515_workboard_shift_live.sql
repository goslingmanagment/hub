-- agency-hub:rollback-compatible — one view and its grant; the previous image names it nowhere.
-- 0515_workboard_shift_live.sql
--
-- Of a page's browser, what tells a shift going on that the page's events do not come or come late: whether it is up, what
-- it was halted by, since when its event intake stands. No mark comes from it: a browser's row is written every few
-- seconds, and a shift going on is counted by timer.
create or replace view wb_v_page_stops as
  select page_id, step, halt_reason, halt_at, down_since, least(events_halted_at, events_gap_since) as intake_since
    from page_browsers where page_id is not null;

grant select on wb_v_page_stops to wb_projector;
