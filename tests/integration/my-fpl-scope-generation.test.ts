import { assertIntegrationEnv } from './helpers/env-guard';

assertIntegrationEnv();

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

import { getDbClient } from '../../src/db/singleton';
import {
  assessMyFplFinalizationReadiness,
  verifyMyFplSnapshotScopeGeneration,
} from '../../src/services/my-fpl-snapshot-publication.service';

const SEASON_ID = 9395;
const SEASON_CODE = '9395';
const EVENT_ID = 1;
const REVISION = 9_395_001;
const ENTRY_ID = 939_500_1;
const TOURNAMENT_ID = 939_500_1;
const SEASON = { seasonId: SEASON_ID, seasonCode: SEASON_CODE };

async function cleanup(): Promise<void> {
  const sql = await getDbClient();
  await sql`
    DELETE FROM competition.my_fpl_snapshot_publications
    WHERE season_id = ${SEASON_ID}
  `;
  await sql`
    DELETE FROM competition.tournaments
    WHERE season_id = ${SEASON_ID} AND tournament_id = ${TOURNAMENT_ID}
  `;
  await sql`
    DELETE FROM competition.entries
    WHERE season_id = ${SEASON_ID} AND entry_id = ${ENTRY_ID}
  `;
  await sql`
    DELETE FROM fpl.events
    WHERE season_id = ${SEASON_ID}
  `;
  await sql`
    DELETE FROM fpl.seasons
    WHERE season_id = ${SEASON_ID}
  `;
}

async function seed(): Promise<void> {
  const sql = await getDbClient();
  await cleanup();
  await sql`
    INSERT INTO fpl.seasons (
      season_id, season_code, display_name, start_year, end_year,
      lifecycle_state, is_current
    ) VALUES (
      ${SEASON_ID}, ${SEASON_CODE}, 'My FPL scope generation integration',
      9395, 9396, 'completed', false
    )
  `;
  await sql`
    INSERT INTO fpl.events (
      season_id, event_id, name, deadline_time, finished, data_checked,
      data_checked_at
    ) VALUES (
      ${SEASON_ID}, ${EVENT_ID}, 'Scope generation GW 1',
      timestamptz '2026-08-22 04:00:00+00', true, true,
      timestamptz '2026-08-23 00:00:00+00'
    )
  `;
  await sql`
    INSERT INTO competition.entries (season_id, entry_id, entry_name, player_name)
    VALUES (${SEASON_ID}, ${ENTRY_ID}, 'Scope generation entry', 'Scope generation manager')
  `;
  await sql`
    INSERT INTO competition.tournaments (
      tournament_id, season_id, name, creator, admin_entry_id, league_id,
      league_type, total_team_num, tournament_mode, group_mode,
      group_auto_averages, state
    ) VALUES (
      ${TOURNAMENT_ID}, ${SEASON_ID}, 'Scope generation tournament', 'integration-test',
      ${ENTRY_ID}, ${TOURNAMENT_ID}, 'classic', 1, 'normal', 'no_group', false, 'active'
    )
  `;
  await sql`
    INSERT INTO competition.my_fpl_snapshot_publications (
      season_id, event_id, revision, snapshot_date, source_checked_at,
      published_at, kind, active, expected_entry_count, ready_entry_count,
      empty_entry_count, expected_tournament_count, ready_tournament_count,
      content_sha256, entry_scope_sha256, tournament_scope_sha256
    ) VALUES (
      ${SEASON_ID}, ${EVENT_ID}, ${REVISION}, '2026-08-23', now(), now(),
      'FINAL', true, 0, 0, 0, 0, 0,
      repeat('a', 64), repeat('b', 64), repeat('c', 64)
    )
  `;
  await sql`
    UPDATE competition.my_fpl_snapshot_scope_state
    SET entry_scope_generation = 0,
        verified_entry_scope_generation = 0,
        tournament_scope_generation = 0,
        verified_tournament_scope_generation = 0,
        entry_dirty_since = NULL,
        tournament_dirty_since = NULL,
        verified_revision = ${REVISION},
        verified_at = now(),
        updated_at = now()
    WHERE season_id = ${SEASON_ID} AND event_id = ${EVENT_ID}
  `;
}

beforeAll(seed);
afterAll(cleanup);

describe('My FPL scope-generation event fence', () => {
  test('verifies a clean generation without reading canonical scope tables', async () => {
    expect(
      await verifyMyFplSnapshotScopeGeneration({
        season: SEASON,
        eventId: EVENT_ID,
        revision: REVISION,
        generation: { entry: 0, tournament: 0 },
      }),
    ).toBe(true);
    expect(
      await verifyMyFplSnapshotScopeGeneration({
        season: SEASON,
        eventId: EVENT_ID,
        revision: REVISION,
        generation: { entry: 1, tournament: 0 },
      }),
    ).toBe(false);
  });

  test('invalidates both verified scope families when a final event reopens and refinalizes', async () => {
    const sql = await getDbClient();
    const initial = await sql<
      Array<{
        entry_scope_generation: number;
        verified_entry_scope_generation: number;
        tournament_scope_generation: number;
        verified_tournament_scope_generation: number;
        verified_revision: number;
      }>
    >`
      SELECT entry_scope_generation::integer, verified_entry_scope_generation::integer,
             tournament_scope_generation::integer, verified_tournament_scope_generation::integer,
             verified_revision::integer
      FROM competition.my_fpl_snapshot_scope_state
      WHERE season_id = ${SEASON_ID} AND event_id = ${EVENT_ID}
    `;
    expect(initial[0]).toMatchObject({
      entry_scope_generation: 0,
      verified_entry_scope_generation: 0,
      tournament_scope_generation: 0,
      verified_tournament_scope_generation: 0,
      verified_revision: REVISION,
    });

    await sql`
      UPDATE fpl.events
      SET finished = false, data_checked = false
      WHERE season_id = ${SEASON_ID} AND event_id = ${EVENT_ID}
    `;
    const reopened = await sql<
      Array<{
        entry_scope_generation: number;
        verified_entry_scope_generation: number;
        tournament_scope_generation: number;
        verified_tournament_scope_generation: number;
        verified_revision: number | null;
        entry_dirty: boolean;
        tournament_dirty: boolean;
      }>
    >`
      SELECT entry_scope_generation::integer, verified_entry_scope_generation::integer,
             tournament_scope_generation::integer, verified_tournament_scope_generation::integer,
             verified_revision::integer,
             entry_dirty_since IS NOT NULL AS entry_dirty,
             tournament_dirty_since IS NOT NULL AS tournament_dirty
      FROM competition.my_fpl_snapshot_scope_state
      WHERE season_id = ${SEASON_ID} AND event_id = ${EVENT_ID}
    `;
    expect(reopened[0]).toMatchObject({
      entry_scope_generation: 1,
      verified_entry_scope_generation: 0,
      tournament_scope_generation: 1,
      verified_tournament_scope_generation: 0,
      verified_revision: null,
    });
    expect(reopened[0]).toMatchObject({ entry_dirty: true, tournament_dirty: true });

    await sql`
      UPDATE fpl.events
      SET finished = true, data_checked = true,
          data_checked_at = timestamptz '2026-08-24 00:00:00+00'
      WHERE season_id = ${SEASON_ID} AND event_id = ${EVENT_ID}
    `;
    const refinalized = await sql<
      Array<{
        entry_scope_generation: number;
        verified_entry_scope_generation: number;
        tournament_scope_generation: number;
        verified_tournament_scope_generation: number;
        verified_revision: number | null;
      }>
    >`
      SELECT entry_scope_generation::integer, verified_entry_scope_generation::integer,
             tournament_scope_generation::integer, verified_tournament_scope_generation::integer,
             verified_revision::integer
      FROM competition.my_fpl_snapshot_scope_state
      WHERE season_id = ${SEASON_ID} AND event_id = ${EVENT_ID}
    `;
    expect(refinalized[0]).toEqual({
      entry_scope_generation: 2,
      verified_entry_scope_generation: 0,
      tournament_scope_generation: 2,
      verified_tournament_scope_generation: 0,
      verified_revision: null,
    });
  });

  test('invalidates tournament scope when finalization-affecting configuration changes', async () => {
    const sql = await getDbClient();
    const before = await sql<Array<{ tournament_scope_generation: number }>>`
      SELECT tournament_scope_generation::integer
      FROM competition.my_fpl_snapshot_scope_state
      WHERE season_id = ${SEASON_ID} AND event_id = ${EVENT_ID}
    `;
    const startingGeneration = before[0]?.tournament_scope_generation;
    if (startingGeneration === undefined) throw new Error('missing scope state row');

    await sql`
      UPDATE competition.tournaments
      SET total_team_num = 2
      WHERE season_id = ${SEASON_ID} AND tournament_id = ${TOURNAMENT_ID}
    `;
    await sql`
      UPDATE competition.tournaments
      SET group_mode = 'points_races'
      WHERE season_id = ${SEASON_ID} AND tournament_id = ${TOURNAMENT_ID}
    `;
    await sql`
      UPDATE competition.tournaments
      SET group_started_event_id = ${EVENT_ID}
      WHERE season_id = ${SEASON_ID} AND tournament_id = ${TOURNAMENT_ID}
    `;
    await sql`
      UPDATE competition.tournaments
      SET group_ended_event_id = ${EVENT_ID}
      WHERE season_id = ${SEASON_ID} AND tournament_id = ${TOURNAMENT_ID}
    `;

    const after = await sql<
      Array<{
        tournament_scope_generation: number;
        verified_tournament_scope_generation: number;
        tournament_dirty: boolean;
      }>
    >`
      SELECT tournament_scope_generation::integer,
             verified_tournament_scope_generation::integer,
             tournament_dirty_since IS NOT NULL AS tournament_dirty
      FROM competition.my_fpl_snapshot_scope_state
      WHERE season_id = ${SEASON_ID} AND event_id = ${EVENT_ID}
    `;
    expect(after[0]).toEqual({
      tournament_scope_generation: startingGeneration + 4,
      verified_tournament_scope_generation: 0,
      tournament_dirty: true,
    });
  });

  test('rejects a transfer checkpoint one microsecond before the final fence', async () => {
    await seed();
    const sql = await getDbClient();
    await sql`UPDATE fpl.events SET data_checked_at='2026-08-23T00:00:00.123456Z'
      WHERE season_id=${SEASON_ID} AND event_id=${EVENT_ID}`;
    await sql`UPDATE competition.entries SET transfers_synced_through_event_id=${EVENT_ID},
      transfers_source_checked_at='2026-08-23T00:00:00.123455Z'
      WHERE season_id=${SEASON_ID} AND entry_id=${ENTRY_ID}`;
    const stale = await assessMyFplFinalizationReadiness(SEASON, EVENT_ID);
    expect(stale.missingTransferEntryIds).toEqual([ENTRY_ID]);
    expect(stale.dataCheckedAt).toBe('2026-08-23T00:00:00.123456Z');
    await sql`UPDATE competition.entries SET transfers_source_checked_at='2026-08-23T08:00:00.123456+08:00'
      WHERE season_id=${SEASON_ID} AND entry_id=${ENTRY_ID}`;
    const exact = await assessMyFplFinalizationReadiness(SEASON, EVENT_ID);
    expect(exact.missingTransferEntryIds).toEqual([]);
    expect(exact.ready).toBe(false);
  });
});
