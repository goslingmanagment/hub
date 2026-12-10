-- agency-hub:rollback-compatible — a wider capability check: no key holds the new capabilities until the owner grants them, which he does only on an image that knows them (a rollback below it would fail the keys' list on its strict capability enum).
-- 0464_agent_keys_page_changes.sql
--
-- Page management (docs/plans/2026-12-10-page-management): an agent key's two capabilities over a page's face —
--   write:page_changes   — read the page's managed state, prepare a change, see its diff, list, show and discard it;
--   approve:page_changes — approve one (its own too: the owner's button and an agent are equal, owner 2026-12-09),
--                          reconcile, resolve an unknown one by its evidence, prepare its undo.
-- The key's pages are its grant; each page's own `manage_enabled`, the owner's alone, gates both doors.

set local lock_timeout = '5s';

alter table agent_keys
  drop constraint agent_keys_capabilities_check,
  add constraint agent_keys_capabilities_check check (
    capabilities <@ array[
      'read:messages',
      'read:money',
      'read:observations_envelope',
      'read:datasets',
      'request:hydration',
      'write:publication_drafts',
      'approve:publications',
      'approve:vault_albums',
      'write:fan_queues',
      'read:content',
      'read:team',
      'withdraw:publications',
      'delete:posts',
      'look:media',
      'write:matters',
      'read:pay_terms',
      'propose:people',
      'signin:contentops',
      'signin:taskindex',
      'signin:monitor',
      'write:reports',
      'write:system_state',
      'introspect:agent_keys',
      'write:customs',
      'write:shift_reports',
      'review:shift_reports',
      'act:owner',
      'write:page_changes',
      'approve:page_changes'
    ]::text[]
  );
