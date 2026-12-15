import { assertIntegrationEnv } from './helpers/env-guard';

assertIntegrationEnv();

import { afterAll, beforeEach, describe, expect, test } from 'bun:test';

import { getDbClient } from '../../src/db/singleton';
import { withMutationScopes } from '../../src/utils/mutation-scopes';
import { seasonRepository } from '../../src/repositories/seasons';
import { refreshTournamentEntryEventSummariesMaterializedView } from '../../src/services/tournament-materialized-views.service';
import {
  refreshTournamentSelectionStatsMaterializedView,
  syncTournamentSelectionStats,
} from '../../src/services/tournament-selection-stats.service';
import { publishTournamentTrendScope } from '../../src/services/tournament-trends-publication.service';
import { IncompleteDataSyncError } from '../../src/utils/errors';

const SEASON_ID = 2011;
const EVENT_ID = 1;
const TEAM_ID = 990_101;
const TOURNAMENT_ID = 990_101;
const LEAGUE_ID = 990_101;
const ENTRY_IDS = [990_101, 990_102] as const;
const PLAYER_IDS = Array.from({ length: 15 }, (_, index) => 990_201 + index);

async function cleanup(): Promise<void> {
  const sql = await getDbClient();
  await sql`
    DELETE FROM competition.entry_event_transfers
    WHERE season_id = ${SEASON_ID} AND entry_id = ANY(${[...ENTRY_IDS]}::integer[])
  `;
  await sql`
    DELETE FROM competition.entry_event_pick_heads
    WHERE season_id = ${SEASON_ID}
      AND entry_id = ANY(${sql.array([...ENTRY_IDS])}::integer[])
  `;
  await sql`
    DELETE FROM competition.entry_event_pick_repairs
    WHERE season_id = ${SEASON_ID}
      AND entry_id = ANY(${sql.array([...ENTRY_IDS])}::integer[])
  `;
  await sql`
    DELETE FROM competition.entry_event_picks
    WHERE season_id = ${SEASON_ID}
      AND entry_id = ANY(${[...ENTRY_IDS]}::integer[])
  `;
  await sql`
    DELETE FROM competition.entry_event_results
    WHERE season_id = ${SEASON_ID}
      AND entry_id = ANY(${[...ENTRY_IDS]}::integer[])
  `;
  await sql`
    DELETE FROM competition.tournament_entries
    WHERE tournament_id = ${TOURNAMENT_ID}
  `;
  await sql`
    DELETE FROM competition.tournaments
    WHERE tournament_id = ${TOURNAMENT_ID}
  `;
  await sql`
    DELETE FROM competition.entries
    WHERE season_id = ${SEASON_ID}
      AND entry_id = ANY(${[...ENTRY_IDS]}::integer[])
  `;
  await sql`
    DELETE FROM fpl.players
    WHERE season_id = ${SEASON_ID}
      AND element_id = ANY(${sql.array(PLAYER_IDS)}::integer[])
  `;
  await sql`
    DELETE FROM fpl.events
    WHERE season_id = ${SEASON_ID}
      AND event_id = ${EVENT_ID}
  `;
  await sql`
    DELETE FROM fpl.teams
    WHERE season_id = ${SEASON_ID}
      AND team_id = ${TEAM_ID}
  `;
  await sql`
    DELETE FROM fpl.seasons
    WHERE season_id = ${SEASON_ID}
      AND season_code = '1112'
  `;
  await refreshTournamentSelectionStatsMaterializedView();
  await refreshTournamentEntryEventSummariesMaterializedView();
}

async function seed(): Promise<void> {
  const sql = await getDbClient();
  await cleanup();

  await sql`
    INSERT INTO fpl.seasons (
      season_id,
      season_code,
      display_name,
      start_year,
      end_year,
      lifecycle_state,
      is_current
    )
    VALUES (
      ${SEASON_ID},
      '1112',
      '2011/12 tournament selection integration',
      ${SEASON_ID},
      ${SEASON_ID + 1},
      'completed',
      false
    )
  `;
  await sql`
    INSERT INTO fpl.teams (season_id, team_id, code, name, short_name)
    VALUES (${SEASON_ID}, ${TEAM_ID}, ${TEAM_ID}, 'Integration Team', 'INT')
  `;
  await sql`
    INSERT INTO fpl.players (
      season_id,
      element_id,
      code,
      element_type,
      team_id,
      web_name
    )
    SELECT
      ${SEASON_ID},
      player.element_id,
      player.element_id + 100000,
      ((player.ordinality - 1) % 4 + 1)::integer,
      ${TEAM_ID},
      'Integration ' || player.ordinality::text
    FROM unnest(${PLAYER_IDS}::integer[]) WITH ORDINALITY AS player(element_id, ordinality)
  `;
  await sql`
    INSERT INTO fpl.events (
      season_id,
      event_id,
      name,
      finished,
      data_checked,
      live_snapshot_finalized_at
    )
    VALUES (
      ${SEASON_ID},
      ${EVENT_ID},
      'Integration GW 1',
      true,
      true,
      timestamptz '2026-08-09 01:00:00+00'
    )
  `;
  await sql`
    INSERT INTO competition.entries (
      season_id,
      entry_id,
      entry_name,
      player_name,
      started_event,
      last_event_id,
      snapshot_synced_through_event_id,
      transfers_synced_through_event_id,
      transfers_source_checked_at
    )
    SELECT
      ${SEASON_ID},
      entry.entry_id,
      'Integration Entry ' || entry.ordinality::text,
      'Integration Manager ' || entry.ordinality::text,
      1,
      1,
      1,
      1,
      timestamptz '2026-08-09 01:00:00+00'
    FROM unnest(${[...ENTRY_IDS]}::integer[]) WITH ORDINALITY AS entry(entry_id, ordinality)
  `;
  await sql`
    INSERT INTO competition.tournaments (
      tournament_id,
      season_id,
      name,
      creator,
      admin_entry_id,
      league_id,
      league_type,
      total_team_num,
      tournament_mode,
      group_mode,
      group_auto_averages,
      state
    )
    VALUES (
      ${TOURNAMENT_ID},
      ${SEASON_ID},
      'Integration Selection Contract',
      'integration-test',
      ${ENTRY_IDS[0]},
      ${LEAGUE_ID},
      'classic',
      2,
      'normal',
      'no_group',
      false,
      'active'
    )
  `;
  await sql`
    INSERT INTO competition.tournament_entries (
      tournament_id,
      season_id,
      league_id,
      entry_id
    )
    SELECT ${TOURNAMENT_ID}, ${SEASON_ID}, ${LEAGUE_ID}, entry_id
    FROM unnest(${[...ENTRY_IDS]}::integer[]) AS entry(entry_id)
  `;
  await sql`
    INSERT INTO competition.entry_event_picks (
      season_id,
      entry_id,
      event_id,
      position,
      element_id,
      multiplier,
      is_captain,
      is_vice_captain,
      source_created_at,
      source_updated_at
    )
    SELECT
      ${SEASON_ID},
      entry.entry_id,
      ${EVENT_ID},
      player.ordinality::smallint,
      player.element_id,
      CASE
        WHEN player.ordinality > 11 THEN 0
        WHEN (entry.entry_id = ${ENTRY_IDS[0]} AND player.ordinality = 1)
          OR (entry.entry_id = ${ENTRY_IDS[1]} AND player.ordinality = 2)
        THEN 2
        ELSE 1
      END::smallint,
      (
        (entry.entry_id = ${ENTRY_IDS[0]} AND player.ordinality = 1)
        OR (entry.entry_id = ${ENTRY_IDS[1]} AND player.ordinality = 2)
      ),
      (
        (entry.entry_id = ${ENTRY_IDS[0]} AND player.ordinality = 2)
        OR (entry.entry_id = ${ENTRY_IDS[1]} AND player.ordinality = 1)
      ),
      timestamptz '2026-08-09 01:00:00+00',
      timestamptz '2026-08-09 01:00:00+00'
    FROM unnest(${[...ENTRY_IDS]}::integer[]) AS entry(entry_id)
    CROSS JOIN unnest(${PLAYER_IDS}::integer[])
      WITH ORDINALITY AS player(element_id, ordinality)
  `;
  await sql`
    INSERT INTO competition.entry_event_results (
      season_id,
      entry_id,
      event_id,
      event_points,
      event_net_points,
      overall_points,
      overall_rank,
      rich_synced_at
    )
    SELECT
      ${SEASON_ID},
      entry.entry_id,
      ${EVENT_ID},
      60 - entry.ordinality::integer,
      60 - entry.ordinality::integer,
      60 - entry.ordinality::integer,
      entry.ordinality::integer,
      timestamptz '2026-08-09 01:00:00+00'
    FROM unnest(${[...ENTRY_IDS]}::integer[]) WITH ORDINALITY AS entry(entry_id, ordinality)
  `;
}

beforeEach(seed);
afterAll(cleanup);

describe('tournament Trends publication identity', () => {
  async function publish() {
    return publishTournamentTrendScope(
      await seasonRepository.requireByCode('1112'),
      TOURNAMENT_ID,
      EVENT_ID,
    );
  }

  async function active() {
    const sql = await getDbClient();
    return sql`
      SELECT publication_id::int, revision::int, source_checksum, source_watermark::text,
             element_id, selected_count, effective_selection_count, captain_count,
             vice_captain_count, transfer_in_count, transfer_out_count, player_name
      FROM reporting.tournament_selection_stat_publications JOIN reporting.tournament_selection_stat_rows USING (publication_id)
      WHERE season_id = ${SEASON_ID} AND tournament_id = ${TOURNAMENT_ID} AND event_id = ${EVENT_ID} AND is_active
      ORDER BY element_id
    `;
  }

  test('publishes a correction once even when the maximum source time is unchanged', async () => {
    const sql = await getDbClient();
    await sql`
      UPDATE competition.entry_event_picks
      SET is_captain = position = 1, is_vice_captain = position = 2,
          multiplier = CASE WHEN position = 1 THEN 2 ELSE 1 END
      WHERE season_id = ${SEASON_ID} AND event_id = ${EVENT_ID} AND entry_id = ${ENTRY_IDS[1]} AND position <= 2
    `;
    const first = await publish();
    expect(first).toMatchObject({ state: 'READY', revision: 1, rows: 15 });
    const before = await active();
    expect(before[0]).toMatchObject({
      captain_count: 2,
      vice_captain_count: 0,
      effective_selection_count: 4,
    });
    await sql`
      UPDATE competition.entry_event_picks
      SET is_captain = position = 2, is_vice_captain = position = 1,
          multiplier = CASE WHEN position = 2 THEN 2 ELSE 1 END
      WHERE season_id = ${SEASON_ID} AND event_id = ${EVENT_ID} AND entry_id = ${ENTRY_IDS[1]} AND position <= 2
    `;
    const pair = await Promise.all([publish(), publish()]);
    expect(pair.map((result) => result.state).sort()).toEqual(['READY', 'REUSED']);
    const after = await active();
    expect(after).toHaveLength(15);
    for (const row of after.slice(0, 2)) {
      expect(row).toMatchObject({
        revision: 2,
        source_watermark: before[0].source_watermark,
        captain_count: 1,
        vice_captain_count: 1,
        effective_selection_count: 3,
        selected_count: 2,
      });
      expect(row.source_checksum).not.toBe(before[0].source_checksum);
    }
    expect(await publish()).toMatchObject({
      state: 'REUSED',
      publicationId: after[0].publication_id,
      rows: 0,
    });
  });

  test('uses separate transfer totals and ignores timestamp-only changes', async () => {
    const sql = await getDbClient();
    await sql`
      UPDATE competition.entries SET transfers_synced_through_event_id = 0
      WHERE season_id = ${SEASON_ID} AND entry_id = ${ENTRY_IDS[1]}
    `;
    const partial = await publish();
    expect(partial).toMatchObject({ state: 'READY', revision: 1, transfersState: 'NOT_READY' });
    expect((await active())[0].transfer_in_count).toBeNull();
    await sql`
      UPDATE competition.entries SET transfers_synced_through_event_id = 1
      WHERE season_id = ${SEASON_ID} AND entry_id = ${ENTRY_IDS[1]}
    `;
    expect(await publish()).toMatchObject({
      revision: 2,
      transfersState: 'READY',
    });
    expect((await active())[0].transfer_in_count).toBe(0);
    await sql`
      INSERT INTO competition.entry_event_transfers
        (season_id, transfer_id, entry_id, event_id, element_in_id, element_out_id, transfer_time)
      VALUES
        (${SEASON_ID}, 1, ${ENTRY_IDS[0]}, ${EVENT_ID}, ${PLAYER_IDS[0]}, ${PLAYER_IDS[1]}, now()),
        (${SEASON_ID}, 2, ${ENTRY_IDS[0]}, ${EVENT_ID}, ${PLAYER_IDS[3]}, ${PLAYER_IDS[4]}, now())
    `;
    const withMoves = await publish();
    expect(withMoves).toMatchObject({ state: 'READY', revision: 3 });
    const before = await active();
    expect(before[0]).toMatchObject({
      selected_count: 2,
      transfer_in_count: 1,
      transfer_out_count: 0,
    });
    expect(before[1]).toMatchObject({
      selected_count: 2,
      transfer_in_count: 0,
      transfer_out_count: 1,
    });
    await sql`
      UPDATE competition.entry_event_transfers SET updated_at = now() + interval '1 minute'
      WHERE season_id = ${SEASON_ID} AND entry_id = ${ENTRY_IDS[0]} AND event_id = ${EVENT_ID}
    `;
    const replay = await publish();
    expect(replay).toMatchObject({
      state: 'REUSED',
      publicationId: withMoves.publicationId,
      rows: 0,
    });
    expect(await active()).toEqual(before);
    await sql`
      UPDATE competition.entry_event_transfers SET element_in_id = ${PLAYER_IDS[2]}
      WHERE season_id = ${SEASON_ID} AND transfer_id = 1
    `;
    expect(await publish()).toMatchObject({ state: 'READY', revision: 4 });
    expect((await active())[0].transfer_in_count).toBe(0);
  });

  test('excludes later starters and binds identical stats to the eligible roster and metadata', async () => {
    const sql = await getDbClient();
    await sql`
      UPDATE competition.entries SET started_event = 2 WHERE season_id = ${SEASON_ID} AND entry_id = ${ENTRY_IDS[1]}
    `;
    const first = await publish();
    expect(first).toMatchObject({ state: 'READY', revision: 1, rows: 15 });
    expect((await active())[0].selected_count).toBe(1);
    await sql`
      UPDATE competition.entry_event_picks
      SET is_captain = position = 1, is_vice_captain = position = 2,
          multiplier = CASE WHEN position = 1 THEN 2 ELSE 1 END, source_updated_at = now() + interval '1 hour'
      WHERE season_id = ${SEASON_ID} AND entry_id = ${ENTRY_IDS[1]} AND event_id = ${EVENT_ID} AND position <= 2
    `;
    expect(await publish()).toMatchObject({ state: 'REUSED', publicationId: first.publicationId });
    await sql`
      UPDATE competition.entry_event_picks SET source_updated_at = source_created_at
      WHERE season_id = ${SEASON_ID} AND entry_id = ${ENTRY_IDS[1]} AND event_id = ${EVENT_ID}
    `;
    await sql`
      UPDATE competition.entries SET started_event = CASE WHEN entry_id = ${ENTRY_IDS[0]} THEN 2 ELSE 1 END
      WHERE season_id = ${SEASON_ID} AND entry_id = ANY(${[...ENTRY_IDS]}::int[])
    `;
    const swapped = await publish();
    expect(swapped).toMatchObject({ state: 'READY', revision: 2 });
    await sql`
      UPDATE fpl.players SET first_name = 'New', second_name = 'Name'
      WHERE season_id = ${SEASON_ID} AND element_id = ${PLAYER_IDS[0]}
    `;
    expect(await publish()).toMatchObject({ state: 'READY', revision: 3 });
    expect((await active())[0].player_name).toBe('New Name');
    await sql`
      UPDATE fpl.players SET first_name = NULL, second_name = NULL
      WHERE season_id = ${SEASON_ID} AND element_id = ${PLAYER_IDS[0]}
    `;
    // The matching second revision is inactive and cannot acknowledge this publish.
    expect(await publish()).toMatchObject({ state: 'READY', revision: 4, isActive: true });
  });

  test('keeps the last active rows on a failed insert or incomplete picks', async () => {
    const sql = await getDbClient();
    const first = await publish();
    expect(first).toMatchObject({ state: 'READY', revision: 1, rows: 15 });
    const before = await active();
    await sql`
      UPDATE fpl.players SET first_name = ' ', second_name = ' '
      WHERE season_id = ${SEASON_ID} AND element_id = ${PLAYER_IDS[14]}
    `;
    await expect(publish()).rejects.toThrow('tournament_selection_stat_rows_player_name_nonempty');
    expect(await active()).toEqual(before);
    await sql`
      DELETE FROM competition.entry_event_picks
      WHERE season_id = ${SEASON_ID} AND entry_id = ${ENTRY_IDS[1]} AND event_id = ${EVENT_ID} AND position = 15
    `;
    expect(await publish()).toMatchObject({
      revision: 2,
      state: 'COLLECTING',
      publicationState: 'COLLECTING',
      isActive: false,
      rows: 0,
    });
    expect(await active()).toEqual(before);
  });
});

describe('tournament selection reporting materialized view', () => {
  test('the concurrent refresh leaves merge joins available for the non-hashable record comparison', async () => {
    // Before/after settings alone cannot detect a bad transient setting
    // inside the savepoint. Small fixtures also finish with a nested loop.
    const source = await Bun.file(
      new URL('../../src/services/tournament-selection-stats.service.ts', import.meta.url),
    ).text();
    expect(source).not.toMatch(/set_config\(\s*'enable_mergejoin'\s*,\s*'off'/i);
  });

  test('refresh respects the surrounding mutation transaction and restores its planner settings', async () => {
    await withMutationScopes(
      { queueName: 'tournament-sync', jobName: 'tournament-selection-stats', eventId: EVENT_ID },
      async () => {
        const client = await getDbClient();
        await client`SET LOCAL enable_nestloop = on`;
        await client`SET LOCAL enable_mergejoin = off`;
        await client`SET LOCAL jit = on`;
        const readSettings = async () =>
          (
            await client`
          SELECT pg_backend_pid() AS pid, txid_current()::text AS tx,
                 current_setting('enable_nestloop') AS loops,
                 current_setting('enable_mergejoin') AS merges,
                 current_setting('jit') AS jit,
                 current_setting('statement_timeout') AS timeout
        `
          )[0];
        const before = await readSettings();
        await refreshTournamentSelectionStatsMaterializedView();
        expect(await readSettings()).toEqual(before);
      },
    );
  });

  test('calculates once, uses eligible-entry denominators, and fails closed on incomplete sources', async () => {
    const sql = await getDbClient();
    const season = await seasonRepository.requireByCode('1112');

    const result = await syncTournamentSelectionStats(season, EVENT_ID, {
      tournamentIds: [TOURNAMENT_ID],
    });
    expect(result).toMatchObject({
      eventId: EVENT_ID,
      tournaments: 1,
      sourceEntries: 2,
      rows: 15,
      requiredUnits: 1,
      succeededUnits: 1,
      failedUnits: 0,
    });

    const [totals] = await sql<
      Array<{ selections: number; captains: number; vice_captains: number }>
    >`
      SELECT
        sum(selected_count)::integer AS selections,
        sum(captain_count)::integer AS captains,
        sum(vice_captain_count)::integer AS vice_captains
      FROM reporting.tournament_selection_stats
      WHERE tournament_id = ${TOURNAMENT_ID}
        AND season_id = ${SEASON_ID}
        AND event_id = ${EVENT_ID}
    `;
    expect(totals).toEqual({ selections: 30, captains: 2, vice_captains: 2 });

    const readPlayer = async () => {
      const rows = await sql<
        Array<{
          total_entries: number;
          selected_count: number;
          captain_count: number;
          vice_captain_count: number;
          effective_selection_count: number;
          selection_percentage: string;
          captain_percentage: string;
          vice_captain_percentage: string;
          effective_ownership_percentage: string;
        }>
      >`
        SELECT
          total_entries,
          selected_count,
          captain_count,
          vice_captain_count,
          effective_selection_count,
          selection_percentage,
          captain_percentage,
          vice_captain_percentage,
          effective_ownership_percentage
        FROM reporting.tournament_selection_stats
        WHERE tournament_id = ${TOURNAMENT_ID}
          AND season_id = ${SEASON_ID}
          AND event_id = ${EVENT_ID}
          AND element_id = ${PLAYER_IDS[0]}
      `;
      return rows[0];
    };

    const bothEntries = await readPlayer();
    expect(bothEntries).toMatchObject({
      total_entries: 2,
      selected_count: 2,
      captain_count: 1,
      vice_captain_count: 1,
      effective_selection_count: 3,
    });
    expect(Number(bothEntries?.selection_percentage)).toBe(100);
    expect(Number(bothEntries?.captain_percentage)).toBe(50);
    expect(Number(bothEntries?.vice_captain_percentage)).toBe(50);
    expect(Number(bothEntries?.effective_ownership_percentage)).toBe(150);

    await refreshTournamentEntryEventSummariesMaterializedView();
    const bothEntrySummaries = await sql<Array<{ entry_id: number; total_entries: number }>>`
      SELECT entry_id, total_entries
      FROM reporting.tournament_entry_event_summaries
      WHERE tournament_id = ${TOURNAMENT_ID}
        AND season_id = ${SEASON_ID}
        AND event_id = ${EVENT_ID}
      ORDER BY entry_id
    `;
    expect([...bothEntrySummaries]).toEqual([
      { entry_id: ENTRY_IDS[0], total_entries: 2 },
      { entry_id: ENTRY_IDS[1], total_entries: 2 },
    ]);

    await sql`
      UPDATE competition.entries
      SET started_event = 2
      WHERE season_id = ${SEASON_ID}
        AND entry_id = ${ENTRY_IDS[1]}
    `;
    await refreshTournamentSelectionStatsMaterializedView();
    await refreshTournamentEntryEventSummariesMaterializedView();
    const eligibleEntryOnly = await readPlayer();
    expect(eligibleEntryOnly).toMatchObject({
      total_entries: 1,
      selected_count: 1,
      captain_count: 1,
      vice_captain_count: 0,
      effective_selection_count: 2,
    });
    expect(Number(eligibleEntryOnly?.selection_percentage)).toBe(100);
    expect(Number(eligibleEntryOnly?.effective_ownership_percentage)).toBe(200);

    const eligibleEntrySummaries = await sql<Array<{ entry_id: number; total_entries: number }>>`
      SELECT entry_id, total_entries
      FROM reporting.tournament_entry_event_summaries
      WHERE tournament_id = ${TOURNAMENT_ID}
        AND season_id = ${SEASON_ID}
        AND event_id = ${EVENT_ID}
      ORDER BY entry_id
    `;
    expect([...eligibleEntrySummaries]).toEqual([{ entry_id: ENTRY_IDS[0], total_entries: 1 }]);

    await sql`
      UPDATE competition.entries
      SET started_event = 1,
          transfers_synced_through_event_id = CASE
            WHEN entry_id = ${ENTRY_IDS[1]} THEN NULL
            ELSE transfers_synced_through_event_id
          END
      WHERE season_id = ${SEASON_ID}
        AND entry_id = ANY(${[...ENTRY_IDS]}::integer[])
    `;
    await expect(
      syncTournamentSelectionStats(season, EVENT_ID, { tournamentIds: [TOURNAMENT_ID] }),
    ).rejects.toBeInstanceOf(IncompleteDataSyncError);
    await refreshTournamentSelectionStatsMaterializedView();
    const checkpointBlocked = await sql<Array<{ count: number }>>`
      SELECT count(*)::integer AS count
      FROM reporting.tournament_selection_stats
      WHERE tournament_id = ${TOURNAMENT_ID}
        AND event_id = ${EVENT_ID}
    `;
    expect(checkpointBlocked[0]?.count).toBe(0);

    await sql`
      UPDATE competition.entries
      SET transfers_synced_through_event_id = 1
      WHERE season_id = ${SEASON_ID}
        AND entry_id = ${ENTRY_IDS[1]}
    `;
    await refreshTournamentSelectionStatsMaterializedView();
    await sql`
      DELETE FROM competition.entry_event_picks
      WHERE season_id = ${SEASON_ID}
        AND entry_id = ${ENTRY_IDS[1]}
        AND event_id = ${EVENT_ID}
        AND position = 15
    `;
    await expect(
      syncTournamentSelectionStats(season, EVENT_ID, { tournamentIds: [TOURNAMENT_ID] }),
    ).rejects.toBeInstanceOf(IncompleteDataSyncError);
    await refreshTournamentSelectionStatsMaterializedView();
    const picksBlocked = await sql<Array<{ count: number }>>`
      SELECT count(*)::integer AS count
      FROM reporting.tournament_selection_stats
      WHERE tournament_id = ${TOURNAMENT_ID}
        AND event_id = ${EVENT_ID}
    `;
    expect(picksBlocked[0]?.count).toBe(0);
  });
});
