BEGIN;

SET LOCAL lock_timeout = '5s';

-- Preserve existing heaps, indexes and TOAST values. A NULL floor pins a
-- standalone publication to its own rows (including all pre-cutover history).
-- Descendants inherit the active floor, never a deleted or invalidated head.
ALTER TABLE competition.my_fpl_snapshot_publications
  ADD COLUMN first_data_revision bigint,
  ADD CONSTRAINT my_fpl_snapshot_publications_floor_check
    CHECK (first_data_revision <= revision);

ALTER TABLE competition.my_fpl_snapshot_entries
  RENAME TO my_fpl_snapshot_entry_versions;
ALTER TABLE competition.my_fpl_snapshot_entry_versions
  DROP CONSTRAINT my_fpl_snapshot_entries_publication_fk,
  ADD COLUMN until_revision bigint,
  ADD CONSTRAINT my_fpl_snapshot_entry_versions_range_check
    CHECK (until_revision > revision);
DROP POLICY my_fpl_snapshot_entries_graphql_readable
  ON competition.my_fpl_snapshot_entry_versions;
REVOKE ALL ON competition.my_fpl_snapshot_entry_versions FROM letletme_graphql_reader;

ALTER TABLE competition.my_fpl_snapshot_tournament_rows
  RENAME TO my_fpl_snapshot_tournament_row_versions;
ALTER TABLE competition.my_fpl_snapshot_tournament_row_versions
  DROP CONSTRAINT my_fpl_snapshot_tournament_rows_publication_fk,
  ADD COLUMN until_revision bigint,
  ADD CONSTRAINT my_fpl_snapshot_tournament_row_versions_range_check
    CHECK (until_revision > revision);
DROP POLICY my_fpl_snapshot_tournament_rows_graphql_readable
  ON competition.my_fpl_snapshot_tournament_row_versions;
REVOKE ALL ON competition.my_fpl_snapshot_tournament_row_versions FROM letletme_graphql_reader;

ALTER TABLE competition.my_fpl_snapshot_tournament_aggregates
  RENAME TO my_fpl_snapshot_aggregate_versions;
ALTER TABLE competition.my_fpl_snapshot_aggregate_versions
  DROP CONSTRAINT my_fpl_snapshot_tournament_aggregates_publication_fk,
  ADD COLUMN until_revision bigint,
  ADD CONSTRAINT my_fpl_snapshot_aggregate_versions_range_check
    CHECK (until_revision > revision);
DROP POLICY my_fpl_snapshot_tournament_aggregates_graphql_readable
  ON competition.my_fpl_snapshot_aggregate_versions;
REVOKE ALL ON competition.my_fpl_snapshot_aggregate_versions FROM letletme_graphql_reader;

-- Only the changed top-level entry fields relative to the underlying body.
-- In particular, a refreshed pastSeasonsCheckedAt must not copy a whole review.
CREATE TABLE competition.my_fpl_snapshot_entry_patches (
  season_id smallint NOT NULL,
  event_id integer NOT NULL,
  entry_id integer NOT NULL,
  revision bigint NOT NULL,
  until_revision bigint,
  fields jsonb NOT NULL,
  CONSTRAINT my_fpl_snapshot_entry_patches_pkey
    PRIMARY KEY (season_id, event_id, entry_id, revision),
  CONSTRAINT my_fpl_snapshot_entry_patches_range_check CHECK (until_revision > revision),
  CONSTRAINT my_fpl_snapshot_entry_patches_fields_check
    CHECK (jsonb_typeof(fields) = 'object' AND fields <> '{}'::jsonb)
);
ALTER TABLE competition.my_fpl_snapshot_entry_patches ENABLE ROW LEVEL SECURITY;
CREATE POLICY my_fpl_snapshot_entry_patches_writer_all ON competition.my_fpl_snapshot_entry_patches
  FOR ALL TO letletme_data_writer USING (true) WITH CHECK (true);
REVOKE ALL ON competition.my_fpl_snapshot_entry_patches FROM PUBLIC, letletme_graphql_reader;
GRANT SELECT, INSERT, UPDATE, DELETE ON competition.my_fpl_snapshot_entry_patches TO letletme_data_writer;

-- The reader must never see a raw, expired base row. Restrict owner views
-- at the requested publication (0038), before any caller-supplied predicates.
-- Only the publication writer can inspect staging and expired publications.
CREATE VIEW competition.my_fpl_snapshot_entries WITH (security_barrier = true) AS
SELECT p.season_id, p.event_id, p.revision, v.entry_id, v.picks_count, v.is_empty,
       CASE WHEN patch.entry_id IS NULL THEN v.payload
            ELSE jsonb_set(v.payload, '{entry}', (v.payload -> 'entry') || patch.fields)
       END AS payload,
       v.created_at
FROM competition.my_fpl_snapshot_publications p
JOIN competition.my_fpl_snapshot_entry_versions v
  ON v.season_id = p.season_id AND v.event_id = p.event_id
 AND v.revision BETWEEN coalesce(p.first_data_revision, p.revision) AND p.revision
 AND (v.until_revision IS NULL OR v.until_revision > p.revision)
LEFT JOIN competition.my_fpl_snapshot_entry_patches patch
  ON patch.season_id = v.season_id AND patch.event_id = v.event_id AND patch.entry_id = v.entry_id
 AND patch.revision BETWEEN v.revision AND p.revision
 AND (patch.until_revision IS NULL OR patch.until_revision > p.revision)
WHERE p.active OR p.updated_at >= CURRENT_TIMESTAMP - INTERVAL '24 hours'
   OR has_table_privilege(current_user, 'competition.my_fpl_snapshot_publications', 'UPDATE');
REVOKE ALL ON competition.my_fpl_snapshot_entries FROM PUBLIC, letletme_graphql_reader, letletme_data_writer;
GRANT SELECT ON competition.my_fpl_snapshot_entries TO letletme_graphql_reader, letletme_data_writer;

CREATE VIEW competition.my_fpl_snapshot_tournament_rows WITH (security_barrier = true) AS
SELECT p.season_id, p.event_id, p.revision, v.tournament_id, v.entry_id, v.payload,
       v.created_at
FROM competition.my_fpl_snapshot_publications p
JOIN competition.my_fpl_snapshot_tournament_row_versions v
  ON v.season_id = p.season_id AND v.event_id = p.event_id
 AND v.revision BETWEEN coalesce(p.first_data_revision, p.revision) AND p.revision
 AND (v.until_revision IS NULL OR v.until_revision > p.revision)
WHERE p.active OR p.updated_at >= CURRENT_TIMESTAMP - INTERVAL '24 hours'
   OR has_table_privilege(current_user, 'competition.my_fpl_snapshot_publications', 'UPDATE');
REVOKE ALL ON competition.my_fpl_snapshot_tournament_rows FROM PUBLIC, letletme_graphql_reader, letletme_data_writer;
GRANT SELECT ON competition.my_fpl_snapshot_tournament_rows TO letletme_graphql_reader, letletme_data_writer;

CREATE VIEW competition.my_fpl_snapshot_tournament_aggregates WITH (security_barrier = true) AS
SELECT p.season_id, p.event_id, p.revision, v.tournament_id, v.payload,
       v.created_at
FROM competition.my_fpl_snapshot_publications p
JOIN competition.my_fpl_snapshot_aggregate_versions v
  ON v.season_id = p.season_id AND v.event_id = p.event_id
 AND v.revision BETWEEN coalesce(p.first_data_revision, p.revision) AND p.revision
 AND (v.until_revision IS NULL OR v.until_revision > p.revision)
WHERE p.active OR p.updated_at >= CURRENT_TIMESTAMP - INTERVAL '24 hours'
   OR has_table_privilege(current_user, 'competition.my_fpl_snapshot_publications', 'UPDATE');
REVOKE ALL ON competition.my_fpl_snapshot_tournament_aggregates FROM PUBLIC, letletme_graphql_reader, letletme_data_writer;
GRANT SELECT ON competition.my_fpl_snapshot_tournament_aggregates TO letletme_graphql_reader, letletme_data_writer;

-- Replace the old publication FK cascades. Expiration and tournament
-- invalidation both delete publications. Collect only intervals visible to
-- the removed revision that no surviving publication (even a pinned one)
-- still needs. The first publication in a chain need not survive.
CREATE FUNCTION competition.collect_my_fpl_snapshot_versions() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  relation_name text;
BEGIN
  FOREACH relation_name IN ARRAY ARRAY[
    'my_fpl_snapshot_entry_patches', 'my_fpl_snapshot_entry_versions',
    'my_fpl_snapshot_tournament_row_versions', 'my_fpl_snapshot_aggregate_versions'
  ] LOOP
    EXECUTE format('
      DELETE FROM competition.%I v
      WHERE v.season_id = $1 AND v.event_id = $2
        AND v.revision BETWEEN $3 AND $4
        AND (v.until_revision IS NULL OR v.until_revision > $4)
        AND NOT EXISTS (
          SELECT 1 FROM competition.my_fpl_snapshot_publications p
          WHERE p.season_id = v.season_id AND p.event_id = v.event_id
            AND v.revision BETWEEN coalesce(p.first_data_revision, p.revision) AND p.revision
            AND (v.until_revision IS NULL OR v.until_revision > p.revision)
        )', relation_name)
      USING OLD.season_id, OLD.event_id, coalesce(OLD.first_data_revision, OLD.revision), OLD.revision;
  END LOOP;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION competition.collect_my_fpl_snapshot_versions() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION competition.collect_my_fpl_snapshot_versions() TO letletme_data_writer;
CREATE TRIGGER my_fpl_snapshot_versions_gc
  AFTER DELETE ON competition.my_fpl_snapshot_publications
  FOR EACH ROW EXECUTE FUNCTION competition.collect_my_fpl_snapshot_versions();

COMMIT;
