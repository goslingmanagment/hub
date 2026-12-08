-- agency-hub:rollback-compatible — additive partitioned table capture_json_zstd_bodies and widened storage_tier CHECK; old image neither writes nor reads hot_zstd
-- 0458_capture_json_zstd_bodies.sql
--
-- A third body table for the content-addressed capture catalog (0123): the
-- canonical JSON body (capture-payload-codec.ts, v1) compressed with zstd, for
-- the large repetitive pull responses whose jsonb copy costs 5–10x the
-- compressed bytes. The tier is `hot_zstd`: hot (in Postgres, read by the same
-- envelope seam) but not queryable in SQL. NOTHING WRITES IT YET — the writer
-- is a later deploy behind its own flag; this migration and the readers that
-- ship with it exist first so that the image a rollback would return to can
-- already read, verify and erase every body such a writer produces.
--
-- THE BODY is one zstd frame (level 6, content checksum on, no dictionary) of
-- the object's canonical bytes. The catalog row stays the identity: its
-- content_sha256 and logical_bytes are those of the canonical bytes, so a
-- reader proves the decompressed body against the object it belongs to, and a
-- hot_zstd object and a jsonb object of the same content are THE SAME object
-- (the tier is where the body is, not what it is). STORAGE EXTERNAL: the frame
-- is already compressed, so TOAST stores it out of line without trying again.
--
-- WHAT A WRITER MAY PUT HERE (packages/db/src/capture-payload-zstd.ts): only
-- bodies Postgres could also store as jsonb (no U+0000, no unpaired
-- surrogate), so the erasure scan can turn any frame back into jsonb and apply
-- the one subject predicate to it; between 4 KiB and 8 MiB; at least 15 %
-- smaller than the canonical bytes; and only after the frame decompressed back
-- to the identical bytes.
--
-- capture_payload_locations: `hot_zstd` joins the tier CHECK, with no locators
-- (it is hot). The widened constraints are added NOT VALID — every existing row
-- satisfies the narrower ones they replace, and validating would read the whole
-- table for nothing — then the old ones are dropped and the new ones take the
-- old names, which callers and tests match. NOT VALID constraints are enforced
-- on every insert and update from this moment.
--
-- PARTITIONS as 0123: monthly ranges from 2026-08 through the month the daily
-- partition job (ensureCapturePayloadCatalogPartitions, which now knows this
-- table) has already reached for the other catalog tables, and the 2031+
-- catch-all. Monthly leaves carry 0457's eager-freeze options: a body row is
-- never updated.
--
-- No down-path: a body written here is a captured fact.

SET LOCAL lock_timeout = '2s';

CREATE TABLE "capture_json_zstd_bodies" (
  "bucket_month" date NOT NULL,
  "object_id"    bigint NOT NULL,
  "body"         bytea NOT NULL,
  PRIMARY KEY ("bucket_month", "object_id"),
  CONSTRAINT "capture_json_zstd_bodies_object_fkey"
    FOREIGN KEY ("bucket_month", "object_id")
    REFERENCES "capture_payload_objects" ("bucket_month", "object_id")
    ON DELETE RESTRICT
) PARTITION BY RANGE ("bucket_month");

-- Set on the parent before any partition exists: CREATE TABLE ... PARTITION OF
-- copies the column's storage, so later months inherit it too.
ALTER TABLE "capture_json_zstd_bodies" ALTER COLUMN "body" SET STORAGE EXTERNAL;

CREATE TABLE "capture_json_zstd_bodies_2026_08" PARTITION OF "capture_json_zstd_bodies" FOR VALUES FROM ('2026-08-01') TO ('2026-09-01') WITH (autovacuum_freeze_min_age = 0, toast.autovacuum_freeze_min_age = 0);
CREATE TABLE "capture_json_zstd_bodies_2026_09" PARTITION OF "capture_json_zstd_bodies" FOR VALUES FROM ('2026-09-01') TO ('2026-10-01') WITH (autovacuum_freeze_min_age = 0, toast.autovacuum_freeze_min_age = 0);
CREATE TABLE "capture_json_zstd_bodies_2026_10" PARTITION OF "capture_json_zstd_bodies" FOR VALUES FROM ('2026-10-01') TO ('2026-11-01') WITH (autovacuum_freeze_min_age = 0, toast.autovacuum_freeze_min_age = 0);
CREATE TABLE "capture_json_zstd_bodies_2026_11" PARTITION OF "capture_json_zstd_bodies" FOR VALUES FROM ('2026-11-01') TO ('2026-12-01') WITH (autovacuum_freeze_min_age = 0, toast.autovacuum_freeze_min_age = 0);
CREATE TABLE "capture_json_zstd_bodies_2026_12" PARTITION OF "capture_json_zstd_bodies" FOR VALUES FROM ('2026-12-01') TO ('2027-01-01') WITH (autovacuum_freeze_min_age = 0, toast.autovacuum_freeze_min_age = 0);
CREATE TABLE "capture_json_zstd_bodies_2027_01" PARTITION OF "capture_json_zstd_bodies" FOR VALUES FROM ('2027-01-01') TO ('2027-02-01') WITH (autovacuum_freeze_min_age = 0, toast.autovacuum_freeze_min_age = 0);
CREATE TABLE "capture_json_zstd_bodies_2027_02" PARTITION OF "capture_json_zstd_bodies" FOR VALUES FROM ('2027-02-01') TO ('2027-03-01') WITH (autovacuum_freeze_min_age = 0, toast.autovacuum_freeze_min_age = 0);
CREATE TABLE "capture_json_zstd_bodies_2027_03" PARTITION OF "capture_json_zstd_bodies" FOR VALUES FROM ('2027-03-01') TO ('2027-04-01') WITH (autovacuum_freeze_min_age = 0, toast.autovacuum_freeze_min_age = 0);
CREATE TABLE "capture_json_zstd_bodies_future" PARTITION OF "capture_json_zstd_bodies" FOR VALUES FROM ('2031-01-01') TO (MAXVALUE);

ALTER TABLE "capture_payload_locations"
  ADD CONSTRAINT "capture_payload_locations_storage_tier_check_0458"
  CHECK ("storage_tier" IN ('hot', 'cold', 'hot_zstd'))
  NOT VALID;

ALTER TABLE "capture_payload_locations"
  ADD CONSTRAINT "capture_payload_locations_locator_check_0458"
  CHECK (
    ("storage_tier" IN ('hot', 'hot_zstd')
      AND "segment_id" IS NULL AND "row_locator" IS NULL)
    OR ("storage_tier" = 'cold'
      AND "segment_id" IS NOT NULL AND "row_locator" IS NOT NULL)
  )
  NOT VALID;

ALTER TABLE "capture_payload_locations" DROP CONSTRAINT "capture_payload_locations_storage_tier_check";
ALTER TABLE "capture_payload_locations" DROP CONSTRAINT "capture_payload_locations_locator_check";

ALTER TABLE "capture_payload_locations"
  RENAME CONSTRAINT "capture_payload_locations_storage_tier_check_0458"
  TO "capture_payload_locations_storage_tier_check";
ALTER TABLE "capture_payload_locations"
  RENAME CONSTRAINT "capture_payload_locations_locator_check_0458"
  TO "capture_payload_locations_locator_check";
