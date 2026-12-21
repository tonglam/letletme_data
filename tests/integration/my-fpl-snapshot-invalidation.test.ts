import { assertIntegrationEnv } from './helpers/env-guard';

assertIntegrationEnv();

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

import { redisSingleton } from '../../src/cache/singleton';
import { getDbClient } from '../../src/db/singleton';
import { explicitSeasonRef } from '../../src/domain/fpl-season';
import { myFplSnapshotSeasonLockScope } from '../../src/domain/my-fpl-locks';
import {
  closeRemovedMyFplRows,
  writeMyFplAggregateChanges,
  writeMyFplBoardChanges,
  writeMyFplEntryChanges,
} from '../../src/repositories/my-fpl-snapshot-versions';
import {
  createTournamentManagementRepository,
  type TournamentDeleteResult,
} from '../../src/repositories/tournament-management';
import {
  createMyFplSnapshotInvalidationDispatcher,
  dispatchMyFplSnapshotInvalidationOutbox,
} from '../../src/services/my-fpl-snapshot-invalidation.service';
import {
  auditMyFplSnapshotIntegrity,
  cleanupMyFplSnapshotRevisions,
  myFplSnapshotRedisManifestKey,
} from '../../src/services/my-fpl-snapshot-publication.service';

/**
 * This suite deliberately uses a disposable season and high, namespaced IDs.
 * It proves the cross-store ordering that unit fakes cannot prove: the
 * PostgreSQL delete commits with a durable receipt even when Redis is down,
 * then the receipt is retried with revision-safe CAS semantics.
 */
const SEASON_CODE = '9394';
const SEASON = explicitSeasonRef(SEASON_CODE);
const EVENT_ID = 1;
const ENTRY_ID = 993_901;
const TOURNAMENT_ID = 993_901;
const LEAGUE_ID = 993_901;
const REVISION = 9_390_001;
const KEY = myFplSnapshotRedisManifestKey(SEASON_CODE, EVENT_ID);

async function cleanup(): Promise<void> {
  const sql = await getDbClient();
  await sql`
    DELETE FROM competition.my_fpl_snapshot_invalidation_outbox
    WHERE season_id = ${SEASON.seasonId}
  `;
  await sql`
    DELETE FROM competition.my_fpl_snapshot_publications
    WHERE season_id = ${SEASON.seasonId}
  `;
  await sql`
    DELETE FROM fpl.manager_live_tournament_coverage
    WHERE season_id = ${SEASON.seasonId} AND tournament_id = ${TOURNAMENT_ID}
  `;
  await sql`
    DELETE FROM competition.tournament_knockout_results
    WHERE season_id = ${SEASON.seasonId} AND tournament_id = ${TOURNAMENT_ID}
  `;
  await sql`
    DELETE FROM competition.tournament_knockouts
    WHERE season_id = ${SEASON.seasonId} AND tournament_id = ${TOURNAMENT_ID}
  `;
  await sql`
    DELETE FROM competition.tournament_battle_group_results
    WHERE season_id = ${SEASON.seasonId} AND tournament_id = ${TOURNAMENT_ID}
  `;
  await sql`
    DELETE FROM competition.tournament_points_group_results
    WHERE season_id = ${SEASON.seasonId} AND tournament_id = ${TOURNAMENT_ID}
  `;
  await sql`
    DELETE FROM competition.tournament_groups
    WHERE season_id = ${SEASON.seasonId} AND tournament_id = ${TOURNAMENT_ID}
  `;
  await sql`
    DELETE FROM competition.tournament_entries
    WHERE season_id = ${SEASON.seasonId} AND tournament_id = ${TOURNAMENT_ID}
  `;
  await sql`
    DELETE FROM competition.entry_event_pick_heads
    WHERE season_id = ${SEASON.seasonId} AND entry_id = ${ENTRY_ID}
  `;
  await sql`
    DELETE FROM competition.entry_event_pick_repairs
    WHERE season_id = ${SEASON.seasonId} AND entry_id = ${ENTRY_ID}
  `;
  await sql`
    DELETE FROM competition.tournaments
    WHERE season_id = ${SEASON.seasonId} AND tournament_id = ${TOURNAMENT_ID}
  `;
  await sql`
    DELETE FROM competition.entries
    WHERE season_id = ${SEASON.seasonId} AND entry_id = ${ENTRY_ID}
  `;
  await sql`
    DELETE FROM fpl.events
    WHERE season_id = ${SEASON.seasonId} AND event_id = ${EVENT_ID}
  `;
  await sql`
    DELETE FROM fpl.seasons
    WHERE season_id = ${SEASON.seasonId}
  `;
  const redis = await redisSingleton.getClient();
  await redis.unlink(KEY);
}

async function seed(): Promise<void> {
  const sql = await getDbClient();
  await cleanup();
  await sql`
    INSERT INTO fpl.seasons (
      season_id, season_code, display_name, start_year, end_year, lifecycle_state, is_current
    ) VALUES (
      ${SEASON.seasonId}, ${SEASON_CODE}, 'My FPL invalidation integration',
      ${SEASON.seasonId}, ${SEASON.seasonId + 1}, 'completed', false
    )
  `;
  await sql`
    INSERT INTO fpl.events (season_id, event_id, name, finished, data_checked)
    VALUES (${SEASON.seasonId}, ${EVENT_ID}, 'Invalidation GW 1', false, false)
  `;
  await sql`
    INSERT INTO competition.entries (season_id, entry_id, entry_name, player_name)
    VALUES (${SEASON.seasonId}, ${ENTRY_ID}, 'Invalidation Entry', 'Invalidation Manager')
  `;
  await sql`
    INSERT INTO competition.tournaments (
      tournament_id, season_id, name, creator, admin_entry_id, league_id,
      league_type, total_team_num, tournament_mode, group_mode,
      group_auto_averages, state
    ) VALUES (
      ${TOURNAMENT_ID}, ${SEASON.seasonId}, 'Invalidation Tournament', 'integration-test',
      ${ENTRY_ID}, ${LEAGUE_ID}, 'classic', 1, 'normal', 'no_group', false, 'active'
    )
  `;
  await sql`
    INSERT INTO competition.my_fpl_snapshot_publications (
      season_id, event_id, revision, snapshot_date, source_checked_at, published_at,
      kind, active, expected_entry_count, ready_entry_count, empty_entry_count,
      expected_tournament_count, ready_tournament_count, content_sha256
    ) VALUES (
      ${SEASON.seasonId}, ${EVENT_ID}, ${REVISION}, '2026-08-28', now(), now(),
      'PROVISIONAL', true, 1, 1, 0, 1, 1,
      'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    )
  `;
  await sql`
    INSERT INTO competition.my_fpl_snapshot_tournament_row_versions (
      season_id, event_id, revision, tournament_id, entry_id, payload
    ) VALUES (
      ${SEASON.seasonId}, ${EVENT_ID}, ${REVISION}, ${TOURNAMENT_ID}, ${ENTRY_ID}, '{}'::jsonb
    )
  `;
}

async function readOutbox(outboxId: string): Promise<{
  status: string;
  attempts: number;
  available_at: Date;
}> {
  const sql = await getDbClient();
  const rows = await sql<{ status: string; attempts: number; available_at: Date }[]>`
    SELECT status, attempts, available_at
    FROM competition.my_fpl_snapshot_invalidation_outbox
    WHERE outbox_id = ${outboxId}::uuid
  `;
  if (!rows[0]) throw new Error(`missing invalidation outbox ${outboxId}`);
  return rows[0];
}

async function insertReceipt(revision: number): Promise<string> {
  const sql = await getDbClient();
  const rows = await sql<{ outbox_id: string }[]>`
    INSERT INTO competition.my_fpl_snapshot_invalidation_outbox (
      season_id, event_id, revision, tournament_id, reason, status, available_at
    ) VALUES (
      ${SEASON.seasonId}, ${EVENT_ID}, ${revision}, ${TOURNAMENT_ID},
      'TOURNAMENT_DELETED', 'PENDING', now()
    )
    RETURNING outbox_id
  `;
  return rows[0].outbox_id;
}

beforeAll(seed);
afterAll(cleanup);

describe('My FPL snapshot invalidation outbox', () => {
  test('commits deletion before Redis delivery and retries after Redis failure', async () => {
    const repository = createTournamentManagementRepository();
    const redis = await redisSingleton.getClient();
    await redis.set(KEY, JSON.stringify({ revision: REVISION }));

    // Hold the same season lock used by capture. The delete must wait before
    // publication discovery so an event's first capture cannot appear in the
    // gap and publish a now-deleted tournament.
    const sql = await getDbClient();
    let releaseSeasonLock!: () => void;
    let markSeasonLockAcquired!: () => void;
    const seasonLockAcquired = new Promise<void>((resolve) => {
      markSeasonLockAcquired = resolve;
    });
    const seasonLockRelease = new Promise<void>((resolve) => {
      releaseSeasonLock = resolve;
    });
    const blocker = sql.begin(async (tx) => {
      await tx`
        SELECT pg_advisory_xact_lock(
          hashtextextended(${myFplSnapshotSeasonLockScope(SEASON.seasonId)}, 0)
        )
      `;
      markSeasonLockAcquired();
      await seasonLockRelease;
    });
    await seasonLockAcquired;
    let deleteSettled = false;
    const deletion = repository
      .deleteOwned(SEASON, TOURNAMENT_ID, ENTRY_ID)
      .finally(() => (deleteSettled = true));
    await Bun.sleep(75);
    expect(deleteSettled).toBe(false);
    releaseSeasonLock();
    await blocker;

    const result = (await deletion) as Extract<TournamentDeleteResult, { status: 'deleted' }>;
    expect(result.status).toBe('deleted');
    expect(result.invalidationOutboxIds).toHaveLength(1);
    const outboxId = result.invalidationOutboxIds?.[0];
    expect(outboxId).toBeString();
    if (!outboxId) throw new Error('delete did not return an invalidation outbox id');

    const [deletedTournament, deletedPublication, pointerBeforeRetry] = await Promise.all([
      (await getDbClient())`
        SELECT 1 FROM competition.tournaments
        WHERE season_id = ${SEASON.seasonId} AND tournament_id = ${TOURNAMENT_ID}
      `,
      (await getDbClient())`
        SELECT 1 FROM competition.my_fpl_snapshot_publications
        WHERE season_id = ${SEASON.seasonId} AND event_id = ${EVENT_ID}
      `,
      redis.get(KEY),
    ]);
    expect(deletedTournament).toHaveLength(0);
    expect(deletedPublication).toHaveLength(0);
    expect(pointerBeforeRetry).toBe(JSON.stringify({ revision: REVISION }));

    const failedDispatcher = createMyFplSnapshotInvalidationDispatcher({
      getRedisClient: async () => {
        throw new Error('redis intentionally unavailable');
      },
    });
    const failed = await failedDispatcher({ outboxIds: [outboxId], limit: 1 });
    expect(failed).toMatchObject({ claimed: 1, failed: 1, delivered: 0 });
    expect((await readOutbox(outboxId!)).status).toBe('FAILED');
    const failedOperationalStatus = (await auditMyFplSnapshotIntegrity(SEASON)).find(
      (status) => status.eventId === EVENT_ID,
    );
    expect(failedOperationalStatus).toMatchObject({
      pendingInvalidationCount: 1,
      invalidationAttempts: 1,
    });

    await sql`
      UPDATE competition.my_fpl_snapshot_invalidation_outbox
      SET available_at = now()
      WHERE outbox_id = ${outboxId}::uuid
    `;
    const delivered = await dispatchMyFplSnapshotInvalidationOutbox({
      outboxIds: [outboxId],
      limit: 1,
    });
    expect(delivered).toMatchObject({ claimed: 1, delivered: 1, failed: 0 });
    expect((await readOutbox(outboxId!)).status).toBe('DELIVERED');
    expect(await redis.get(KEY)).toBeNull();
  });

  test('supersedes a receipt when Redis already points at another revision', async () => {
    const revision = REVISION + 1;
    const outboxId = await insertReceipt(revision);
    const redis = await redisSingleton.getClient();
    await redis.set(KEY, JSON.stringify({ revision: revision + 1 }));

    const result = await dispatchMyFplSnapshotInvalidationOutbox({ outboxIds: [outboxId] });
    expect(result).toMatchObject({ claimed: 1, superseded: 1, delivered: 0, failed: 0 });
    expect((await readOutbox(outboxId)).status).toBe('SUPERSEDED');
    expect(await redis.get(KEY)).toBe(JSON.stringify({ revision: revision + 1 }));
  });

  test('deletes malformed pointers, reclaims expired leases, and claims once concurrently', async () => {
    const malformedRevision = REVISION + 2;
    const malformedId = await insertReceipt(malformedRevision);
    const redis = await redisSingleton.getClient();
    await redis.set(KEY, 'not-json');
    const malformed = await dispatchMyFplSnapshotInvalidationOutbox({ outboxIds: [malformedId] });
    expect(malformed).toMatchObject({ claimed: 1, delivered: 1, failed: 0 });
    expect(await redis.get(KEY)).toBeNull();

    const reclaimedRevision = REVISION + 3;
    const reclaimedId = await insertReceipt(reclaimedRevision);
    const sql = await getDbClient();
    await sql`
      UPDATE competition.my_fpl_snapshot_invalidation_outbox
      SET status = 'PROCESSING', attempts = 4, lease_owner = 'dead-worker',
          lease_expires_at = now() - interval '1 second'
      WHERE outbox_id = ${reclaimedId}::uuid
    `;
    const reclaimed = await dispatchMyFplSnapshotInvalidationOutbox({
      outboxIds: [reclaimedId],
      limit: 1,
    });
    expect(reclaimed).toMatchObject({ claimed: 1, delivered: 1, failed: 0 });
    expect((await readOutbox(reclaimedId)).attempts).toBe(5);

    const concurrentRevision = REVISION + 4;
    const concurrentId = await insertReceipt(concurrentRevision);
    const concurrent = await Promise.all([
      dispatchMyFplSnapshotInvalidationOutbox({ outboxIds: [concurrentId], limit: 1 }),
      dispatchMyFplSnapshotInvalidationOutbox({ outboxIds: [concurrentId], limit: 1 }),
    ]);
    expect(concurrent.reduce((sum, item) => sum + item.delivered, 0)).toBe(1);
    expect((await readOutbox(concurrentId)).status).toBe('DELIVERED');
    expect((await readOutbox(concurrentId)).attempts).toBe(1);
  });

  test('renews a Redis-served revision while its invalidation remains pending', async () => {
    const revision = REVISION + 10;
    const sql = await getDbClient();
    await sql`
      INSERT INTO competition.my_fpl_snapshot_publications (
        season_id, event_id, revision, snapshot_date, source_checked_at, published_at,
        kind, active, expected_entry_count, ready_entry_count, empty_entry_count,
        expected_tournament_count, ready_tournament_count, content_sha256,
        entry_scope_sha256, tournament_scope_sha256, score_source,
        source_min_checked_at, source_max_checked_at
      ) VALUES (
        ${SEASON.seasonId}, ${EVENT_ID}, ${revision}, '2026-07-31',
        '2026-07-31T00:00:00.123456Z', '2026-07-31T00:00:00.123456Z',
        'FINAL', false, 0, 0, 0, 0, 0,
        'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
        'dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd',
        'FPL_FINAL_RESULT', '2026-07-31T00:00:00.123456Z',
        '2026-07-31T00:00:00.123456Z'
      )
    `;
    await sql`
      UPDATE competition.my_fpl_snapshot_publications
      SET updated_at = '2026-07-31T00:00:00.123456Z'::timestamptz
      WHERE season_id = ${SEASON.seasonId}
        AND event_id = ${EVENT_ID}
        AND revision = ${revision}
    `;
    await insertReceipt(revision);
    const redis = await redisSingleton.getClient();
    await redis.set(
      KEY,
      JSON.stringify({
        dataset: 'fpl:my-fpl',
        seasonCode: SEASON_CODE,
        eventId: EVENT_ID,
        revision,
        snapshotDate: '2026-07-31',
        sourceCheckedAt: '2026-07-31T00:00:00.123Z',
        publishedAt: '2026-07-31T00:00:00.123Z',
        kind: 'FINAL',
        contentSha256: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        expectedEntryCount: 0,
        observedEntryCount: 0,
        expectedTournamentCount: 0,
        observedTournamentCount: 0,
        entryScopeSha256: 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
        tournamentScopeSha256: 'dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd',
        scoreSource: 'FPL_FINAL_RESULT',
        livePublicationId: null,
        liveRevision: null,
        algorithmVersion: null,
        sourceMinCheckedAt: '2026-07-31T00:00:00.123Z',
        sourceMaxCheckedAt: '2026-07-31T00:00:00.123Z',
      }),
    );

    const result = await cleanupMyFplSnapshotRevisions({
      limit: 1,
      now: new Date('2026-08-02T00:00:00.000Z'),
    });
    expect(result.deleted).toBe(0);

    const rows = await sql<{ updated_at: string }[]>`
      SELECT updated_at::text AS updated_at
      FROM competition.my_fpl_snapshot_publications
      WHERE season_id = ${SEASON.seasonId}
        AND event_id = ${EVENT_ID}
        AND revision = ${revision}
    `;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.updated_at).not.toBe('2026-07-31 00:00:00.123456+00');
  });

  test('renews a Redis-served manual override without making it deletable', async () => {
    const revision = REVISION + 11;
    const sql = await getDbClient();
    await sql`
      INSERT INTO competition.my_fpl_snapshot_publications (
        season_id, event_id, revision, snapshot_date, source_checked_at, published_at,
        kind, active, expected_entry_count, ready_entry_count, empty_entry_count,
        expected_tournament_count, ready_tournament_count, content_sha256,
        entry_scope_sha256, tournament_scope_sha256, score_source,
        source_min_checked_at, source_max_checked_at,
        override_actor, override_reason, idempotency_key
      ) VALUES (
        ${SEASON.seasonId}, ${EVENT_ID}, ${revision}, '2026-07-31',
        '2026-07-31T00:00:00.123456Z', '2026-07-31T00:00:00.123456Z',
        'FINAL', false, 0, 0, 0, 0, 0,
        'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
        'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff',
        '1111111111111111111111111111111111111111111111111111111111111111',
        'FPL_FINAL_RESULT', '2026-07-31T00:00:00.123456Z',
        '2026-07-31T00:00:00.123456Z', 'integration', 'manual retention test',
        ${'manual-retention-' + revision}
      )
    `;
    await sql`
      UPDATE competition.my_fpl_snapshot_publications
      SET updated_at = '2026-07-31T00:00:00.123456Z'::timestamptz
      WHERE season_id = ${SEASON.seasonId}
        AND event_id = ${EVENT_ID}
        AND revision = ${revision}
    `;
    const redis = await redisSingleton.getClient();
    await redis.set(
      KEY,
      JSON.stringify({
        dataset: 'fpl:my-fpl',
        seasonCode: SEASON_CODE,
        eventId: EVENT_ID,
        revision,
        snapshotDate: '2026-07-31',
        sourceCheckedAt: '2026-07-31T00:00:00.123Z',
        publishedAt: '2026-07-31T00:00:00.123Z',
        kind: 'FINAL',
        contentSha256: 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
        expectedEntryCount: 0,
        observedEntryCount: 0,
        expectedTournamentCount: 0,
        observedTournamentCount: 0,
        entryScopeSha256: 'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff',
        tournamentScopeSha256: '1111111111111111111111111111111111111111111111111111111111111111',
        scoreSource: 'FPL_FINAL_RESULT',
        livePublicationId: null,
        liveRevision: null,
        algorithmVersion: null,
        sourceMinCheckedAt: '2026-07-31T00:00:00.123Z',
        sourceMaxCheckedAt: '2026-07-31T00:00:00.123Z',
      }),
    );

    const result = await cleanupMyFplSnapshotRevisions({
      limit: 1,
      now: new Date('2026-08-02T00:00:00.000Z'),
    });
    expect(result.deleted).toBe(0);

    const rows = await sql<{ updated_at: string; idempotency_key: string | null }[]>`
      SELECT updated_at::text AS updated_at, idempotency_key
      FROM competition.my_fpl_snapshot_publications
      WHERE season_id = ${SEASON.seasonId}
        AND event_id = ${EVENT_ID}
        AND revision = ${revision}
    `;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.idempotency_key).toBe(`manual-retention-${revision}`);
    expect(rows[0]?.updated_at).not.toBe('2026-07-31 00:00:00.123456+00');
  });
});

test('shares unchanged My FPL bodies across retained revisions and collects only unreferenced rows', async () => {
  await seed();
  const sql = await getDbClient();
  const seasonId = SEASON.seasonId;
  await sql.begin(async (tx) => {
    await tx`SET LOCAL ROLE letletme_data_writer`;
    const range = { seasonId, eventId: EVENT_ID, firstRevision: REVISION, revision: REVISION };
    const entry = (checked: string, score: number) => ({
      entry_id: ENTRY_ID,
      picks_count: 1,
      is_empty: false,
      payload: JSON.stringify({
        entry: { id: ENTRY_ID, totalTransfers: 3, pastSeasonsCheckedAt: checked },
        review: { score },
      }),
    });
    const board = [{ tournament_id: TOURNAMENT_ID, entry_id: ENTRY_ID, payload: {} }];
    const aggregate = [{ tournament_id: TOURNAMENT_ID, payload: { score: 1 } }];
    await writeMyFplEntryChanges(tx, range, [entry('first', 1)]);
    await writeMyFplAggregateChanges(tx, range, aggregate);
    const advance = async (offset: number, checked: string, score: number) => {
      const revision = REVISION + offset;
      await tx`
        UPDATE competition.my_fpl_snapshot_publications SET active = false, updated_at = now()
        WHERE season_id = ${seasonId} AND active
      `;
      await tx`
        INSERT INTO competition.my_fpl_snapshot_publications (
          season_id, event_id, revision, first_data_revision, snapshot_date, source_checked_at,
          published_at, kind, active, expected_entry_count, ready_entry_count, empty_entry_count,
          expected_tournament_count, ready_tournament_count, content_sha256
        ) VALUES (
          ${seasonId}, ${EVENT_ID}, ${revision}, ${REVISION}, CURRENT_DATE, now(), now(),
          'PROVISIONAL', true, 1, 1, 0, 1, 1, repeat('a', 64)
        )
      `;
      const current = { ...range, revision };
      const entries = [entry(checked, score)];
      const rows = score === 1 ? board : [{ ...board[0]!, payload: { score } }];
      const aggregates = [{ tournament_id: TOURNAMENT_ID, payload: { score } }];
      await writeMyFplEntryChanges(tx, current, entries);
      await writeMyFplBoardChanges(tx, current, rows);
      await writeMyFplAggregateChanges(tx, current, aggregates);
      await closeRemovedMyFplRows(tx, current, entries, rows, aggregates);
    };
    const counts = async () =>
      (
        await tx`
      SELECT
        (SELECT count(*)::int FROM competition.my_fpl_snapshot_entry_versions WHERE season_id = ${seasonId}) AS bodies,
        (SELECT count(*)::int FROM competition.my_fpl_snapshot_entry_patches WHERE season_id = ${seasonId}) AS patches,
        (SELECT count(*)::int FROM competition.my_fpl_snapshot_tournament_row_versions WHERE season_id = ${seasonId}) AS rows,
        (SELECT count(*)::int FROM competition.my_fpl_snapshot_aggregate_versions WHERE season_id = ${seasonId}) AS aggregates
    `
      )[0];

    await advance(1, 'second', 1);
    await advance(2, 'second', 1);
    expect(await counts()).toEqual({ bodies: 1, patches: 1, rows: 1, aggregates: 1 });
    const [patch] = await tx`
      SELECT fields FROM competition.my_fpl_snapshot_entry_patches WHERE season_id = ${seasonId}
    `;
    expect(patch.fields).toEqual({ pastSeasonsCheckedAt: 'second' });
    await tx`SET LOCAL ROLE letletme_graphql_reader`;
    const read = async () => tx`
      SELECT e.revision::integer, e.payload #>> '{entry,pastSeasonsCheckedAt}' AS checked,
             e.payload #>> '{review,score}' AS score, r.payload AS row, a.payload AS aggregate
      FROM competition.my_fpl_snapshot_entries e
      JOIN competition.my_fpl_snapshot_tournament_rows r USING (season_id, event_id, revision, entry_id)
      JOIN competition.my_fpl_snapshot_tournament_aggregates a USING (season_id, event_id, revision, tournament_id)
      WHERE e.season_id = ${seasonId} AND e.event_id = ${EVENT_ID}
      ORDER BY e.revision
    `;
    expect((await read()).map((row) => row.checked)).toEqual(['first', 'second', 'second']);
    const [access] = await tx`
      SELECT has_table_privilege(current_user, 'competition.my_fpl_snapshot_entry_versions', 'SELECT') AS raw,
        has_table_privilege(current_user, 'competition.my_fpl_snapshot_entry_patches', 'SELECT') AS patches,
        has_table_privilege(current_user, 'competition.my_fpl_snapshot_entries', 'UPDATE') AS writable
    `;
    expect(access).toEqual({ raw: false, patches: false, writable: false });
    await tx`SET LOCAL ROLE letletme_data_writer`;
    await tx`
      UPDATE competition.my_fpl_snapshot_publications SET updated_at = now() - interval '25 hours'
      WHERE season_id = ${seasonId} AND revision <= ${REVISION + 1}
    `;
    await tx`SET LOCAL ROLE letletme_graphql_reader`;
    expect((await read()).map((row) => row.revision)).toEqual([REVISION + 2]);
    await tx`SET LOCAL ROLE letletme_data_writer`;
    await tx`
      DELETE FROM competition.my_fpl_snapshot_publications
      WHERE season_id = ${seasonId} AND revision <= ${REVISION + 1}
    `;
    expect(await counts()).toEqual({ bodies: 1, patches: 1, rows: 1, aggregates: 1 });
    await advance(3, 'first', 1);
    await advance(4, 'third', 2);
    expect(await counts()).toEqual({ bodies: 2, patches: 1, rows: 2, aggregates: 2 });
    await tx`SET LOCAL ROLE letletme_graphql_reader`;
    expect([...(await read())]).toEqual([
      { revision: REVISION + 2, checked: 'second', score: '1', row: {}, aggregate: { score: 1 } },
      { revision: REVISION + 3, checked: 'first', score: '1', row: {}, aggregate: { score: 1 } },
      {
        revision: REVISION + 4,
        checked: 'third',
        score: '2',
        row: { score: 2 },
        aggregate: { score: 2 },
      },
    ]);
    await tx`SET LOCAL ROLE letletme_data_writer`;
    await advance(5, 'fourth', 2);
    await advance(6, 'fourth', 2);
    await closeRemovedMyFplRows(tx, { ...range, revision: REVISION + 6 }, [], [], []);
    await advance(7, 'fifth', 1);
    expect((await read()).map((row) => row.revision - REVISION)).toEqual([2, 3, 4, 5, 7]);
    await tx`
      DELETE FROM competition.my_fpl_snapshot_publications WHERE season_id = ${seasonId} AND NOT active
    `;
    expect(await counts()).toEqual({ bodies: 1, patches: 0, rows: 1, aggregates: 1 });
    await tx`DELETE FROM competition.my_fpl_snapshot_publications WHERE season_id = ${seasonId}`;
    expect(await counts()).toEqual({ bodies: 0, patches: 0, rows: 0, aggregates: 0 });
  });
});
