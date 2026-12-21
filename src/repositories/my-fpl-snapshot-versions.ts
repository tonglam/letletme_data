import type postgres from 'postgres';

type SnapshotRange = Readonly<{
  seasonId: number;
  eventId: number;
  firstRevision: number;
  revision: number;
}>;

type Entry = { entry_id: number; picks_count: number; is_empty: boolean; payload: string };
type Aggregate = { tournament_id: number; payload: Record<string, unknown> };
type BoardRow = Aggregate & { entry_id: number };

// The publication, intervals and active-pointer switch share the capture's
// repeatable-read transaction. Never compare against a different lineage,
// including retained publications from before a tournament invalidation.
export async function writeMyFplEntryChanges(
  tx: postgres.TransactionSql,
  { seasonId, eventId, firstRevision, revision }: SnapshotRange,
  rows: readonly Entry[],
): Promise<void> {
  await tx`
    WITH incoming AS MATERIALIZED (
      SELECT entry_id, picks_count, is_empty, payload::jsonb AS payload
      FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
        AS x(entry_id integer, picks_count integer, is_empty boolean, payload text)
    ), compared AS MATERIALIZED (
      SELECT n.*, v.revision AS body_revision, v.payload -> 'entry' AS base_entry,
             patch.revision AS patch_revision, patch.fields AS old_fields,
             v.entry_id IS NULL OR v.picks_count <> n.picks_count OR v.is_empty <> n.is_empty
               OR (v.payload - 'entry') IS DISTINCT FROM (n.payload - 'entry')
               -- A field removal cannot be represented by merging a JSON object.
               OR ((v.payload -> 'entry') || (n.payload -> 'entry'))
                    IS DISTINCT FROM (n.payload -> 'entry') AS replace_body
      FROM incoming n
      LEFT JOIN competition.my_fpl_snapshot_entry_versions v
        ON v.season_id = ${seasonId} AND v.event_id = ${eventId} AND v.entry_id = n.entry_id
       AND v.revision >= ${firstRevision} AND v.revision < ${revision} AND v.until_revision IS NULL
      LEFT JOIN competition.my_fpl_snapshot_entry_patches patch
        ON patch.season_id = v.season_id AND patch.event_id = v.event_id AND patch.entry_id = v.entry_id
       AND patch.revision >= v.revision AND patch.revision < ${revision} AND patch.until_revision IS NULL
    ), changes AS MATERIALIZED (
      SELECT c.*, CASE WHEN NOT replace_body AND base_entry IS DISTINCT FROM (payload -> 'entry') THEN (
        SELECT jsonb_object_agg(key, value)
        FROM jsonb_each(payload -> 'entry')
        WHERE value IS DISTINCT FROM (base_entry -> key)
      ) END AS fields
      FROM compared c
    ), close_body AS (
      UPDATE competition.my_fpl_snapshot_entry_versions v SET until_revision = ${revision}
      FROM changes c
      WHERE c.replace_body AND v.season_id = ${seasonId} AND v.event_id = ${eventId}
        AND v.revision = c.body_revision AND v.entry_id = c.entry_id
    ), close_patch AS (
      UPDATE competition.my_fpl_snapshot_entry_patches patch SET until_revision = ${revision}
      FROM changes c
      WHERE c.fields IS DISTINCT FROM c.old_fields
        AND patch.season_id = ${seasonId} AND patch.event_id = ${eventId}
        AND patch.revision = c.patch_revision AND patch.entry_id = c.entry_id
    ), add_patch AS (
      INSERT INTO competition.my_fpl_snapshot_entry_patches
        (season_id, event_id, revision, entry_id, fields)
      SELECT ${seasonId}, ${eventId}, ${revision}, entry_id, fields
      FROM changes WHERE fields IS NOT NULL AND fields IS DISTINCT FROM old_fields
    )
    INSERT INTO competition.my_fpl_snapshot_entry_versions
      (season_id, event_id, revision, entry_id, picks_count, is_empty, payload)
    SELECT ${seasonId}, ${eventId}, ${revision}, entry_id, picks_count, is_empty, payload
    FROM changes WHERE replace_body
  `;
}

export async function writeMyFplBoardChanges(
  tx: postgres.TransactionSql,
  { seasonId, eventId, firstRevision, revision }: SnapshotRange,
  rows: readonly BoardRow[],
): Promise<void> {
  await tx`
    WITH changes AS MATERIALIZED (
      SELECT n.*, v.revision AS previous_revision
      FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
        AS n(tournament_id integer, entry_id integer, payload jsonb)
      LEFT JOIN competition.my_fpl_snapshot_tournament_row_versions v
        ON v.season_id = ${seasonId} AND v.event_id = ${eventId}
       AND v.tournament_id = n.tournament_id AND v.entry_id = n.entry_id
       AND v.revision >= ${firstRevision} AND v.revision < ${revision} AND v.until_revision IS NULL
      WHERE n.payload IS DISTINCT FROM v.payload
    ), retire AS (
      UPDATE competition.my_fpl_snapshot_tournament_row_versions v SET until_revision = ${revision}
      FROM changes c
      WHERE v.season_id = ${seasonId} AND v.event_id = ${eventId} AND v.revision = c.previous_revision
        AND v.tournament_id = c.tournament_id AND v.entry_id = c.entry_id
    )
    INSERT INTO competition.my_fpl_snapshot_tournament_row_versions
      (season_id, event_id, revision, tournament_id, entry_id, payload)
    SELECT ${seasonId}, ${eventId}, ${revision}, tournament_id, entry_id, payload FROM changes
  `;
}

export async function writeMyFplAggregateChanges(
  tx: postgres.TransactionSql,
  { seasonId, eventId, firstRevision, revision }: SnapshotRange,
  rows: readonly Aggregate[],
): Promise<void> {
  await tx`
    WITH changes AS MATERIALIZED (
      SELECT n.*, v.revision AS previous_revision
      FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS n(tournament_id integer, payload jsonb)
      LEFT JOIN competition.my_fpl_snapshot_aggregate_versions v
        ON v.season_id = ${seasonId} AND v.event_id = ${eventId} AND v.tournament_id = n.tournament_id
       AND v.revision >= ${firstRevision} AND v.revision < ${revision} AND v.until_revision IS NULL
      WHERE n.payload IS DISTINCT FROM v.payload
    ), retire AS (
      UPDATE competition.my_fpl_snapshot_aggregate_versions v SET until_revision = ${revision}
      FROM changes c
      WHERE v.season_id = ${seasonId} AND v.event_id = ${eventId} AND v.revision = c.previous_revision
        AND v.tournament_id = c.tournament_id
    )
    INSERT INTO competition.my_fpl_snapshot_aggregate_versions
      (season_id, event_id, revision, tournament_id, payload)
    SELECT ${seasonId}, ${eventId}, ${revision}, tournament_id, payload FROM changes
  `;
}

// Compare membership once, across all batches, with keys only. Closing an
// interval keeps pinned revisions intact and allows a later re-admission.
export async function closeRemovedMyFplRows(
  tx: postgres.TransactionSql,
  { seasonId, eventId, firstRevision, revision }: SnapshotRange,
  entries: readonly Entry[],
  board: readonly BoardRow[],
  aggregates: readonly Aggregate[],
): Promise<void> {
  if (firstRevision === revision) return;
  await tx`
    WITH removed AS (
      UPDATE competition.my_fpl_snapshot_entry_versions v SET until_revision = ${revision}
      WHERE v.season_id = ${seasonId} AND v.event_id = ${eventId}
        AND v.revision >= ${firstRevision} AND v.revision < ${revision} AND v.until_revision IS NULL
        AND v.entry_id <> ALL(${entries.map((row) => row.entry_id)}::integer[])
      RETURNING entry_id
    )
    UPDATE competition.my_fpl_snapshot_entry_patches patch SET until_revision = ${revision}
    FROM removed
    WHERE patch.season_id = ${seasonId} AND patch.event_id = ${eventId}
      AND patch.revision >= ${firstRevision} AND patch.revision < ${revision}
      AND patch.until_revision IS NULL AND patch.entry_id = removed.entry_id
  `;
  const members = board.map(({ tournament_id, entry_id }) => ({ tournament_id, entry_id }));
  await tx`
    UPDATE competition.my_fpl_snapshot_tournament_row_versions v SET until_revision = ${revision}
    WHERE v.season_id = ${seasonId} AND v.event_id = ${eventId}
      AND v.revision >= ${firstRevision} AND v.revision < ${revision} AND v.until_revision IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM jsonb_to_recordset(${JSON.stringify(members)}::jsonb)
          AS n(tournament_id integer, entry_id integer)
        WHERE v.tournament_id = n.tournament_id AND v.entry_id = n.entry_id
      )
  `;
  await tx`
    UPDATE competition.my_fpl_snapshot_aggregate_versions v SET until_revision = ${revision}
    WHERE v.season_id = ${seasonId} AND v.event_id = ${eventId}
      AND v.revision >= ${firstRevision} AND v.revision < ${revision} AND v.until_revision IS NULL
      AND v.tournament_id <> ALL(${aggregates.map((row) => row.tournament_id)}::integer[])
  `;
}
