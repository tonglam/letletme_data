import { readFileSync } from 'node:fs';

import { describe, expect, test } from 'bun:test';

import { parseArguments as parsePlayerAuthorityArguments } from '../../scripts/rebind-player-gameweek-authority';
import { parseArgs as parseRetirementArguments } from '../../scripts/retire-player-stats-active-obligations';
import {
  hasCompleteEnabledTournamentTrendRepair,
  isCompleteReusedTournamentTrendRepair,
  resolveTournamentTrendRepairEventId,
  resolveTournamentTrendRepairSourceCheckedAt,
} from '../../src/jobs/tournament-trends-repair.jobs';

import {
  isAuthoritativeUnrankedDeletedEntryResult,
  isAuthoritativeUnrankedFirstEventResult,
  isRetryableMyFplCaptureContention,
  isMatchingProvisionalMyFplPublication,
  isMyFplSnapshotRedisManifestForPublication,
  myFplSnapshotRedisManifestKey,
  overlayFinalResultPicks,
  serializeMyFplSnapshotCapture,
  resolveMyFplSnapshotCoverageState,
  getMyFplSnapshotTimeliness,
  projectedEventAutoSubPoints,
  type MyFplSnapshotPublication,
  type MyFplSnapshotRedisManifest,
} from '../../src/services/my-fpl-snapshot-publication.service';
import { normalizeAuthoritativeUnrankedEventRank } from '../../src/domain/entry-score';

const migration = readFileSync('migrations/0036_my_fpl_daily_snapshot_publications.sql', 'utf8');
const eligibilityMigration = readFileSync(
  'migrations/0064_my_fpl_entry_eligibility_counts.sql',
  'utf8',
);
const integrityMigration = readFileSync('migrations/0088_my_fpl_integrity_contract.sql', 'utf8');
const scopeGenerationMigration = readFileSync(
  'migrations/0092_my_fpl_scope_generation.sql',
  'utf8',
);
const queuePauseMigration = readFileSync('migrations/0095_queue_pause_evidence.sql', 'utf8');
const scopeGenerationView = scopeGenerationMigration.slice(
  scopeGenerationMigration.indexOf(
    'CREATE OR REPLACE VIEW reporting.my_fpl_active_snapshot_status',
  ),
);
const resultPicksMigration = readFileSync('migrations/0055_entry_event_result_picks.sql', 'utf8');
const retainedRevisionMigration = readFileSync(
  'migrations/0038_my_fpl_retained_revision_reads.sql',
  'utf8',
);
const publicationService = readFileSync(
  'src/services/my-fpl-snapshot-publication.service.ts',
  'utf8',
);
const jobsStatus = readFileSync('src/services/jobs-status.service.ts', 'utf8');
const controlProjection = publicationService.slice(
  publicationService.indexOf('async function readMyFplFinalizationControlState'),
  publicationService.indexOf('function resolveMyFplSnapshotScopeState'),
);
const statusProjection = publicationService.slice(
  publicationService.indexOf('function resolveMyFplSnapshotControlStatus'),
  publicationService.indexOf('export async function auditMyFplSnapshotIntegrity'),
);
const governanceService = readFileSync('src/services/data-governance.service.ts', 'utf8');
const scheduler = readFileSync('src/scheduler/job-registry.ts', 'utf8');
const schedulerService = readFileSync('src/scheduler/scheduler.service.ts', 'utf8');
const maintenanceJobs = readFileSync('src/jobs/maintenance.jobs.ts', 'utf8');
const worker = readFileSync('src/workers/maintenance.worker.ts', 'utf8');
const schedulerObligations = readFileSync('src/repositories/scheduler-obligations.ts', 'utf8');
const entryWorker = readFileSync('src/workers/entry-sync.worker.ts', 'utf8');
const queueRunBarrier = readFileSync('src/services/queue-run-barrier.ts', 'utf8');
const transaction = readFileSync('src/db/singleton.ts', 'utf8');
const trends = readFileSync('src/services/tournament-trends-publication.service.ts', 'utf8');
const tournamentWorker = readFileSync('src/workers/tournament-sync.worker.ts', 'utf8');
const tournamentSetupService = readFileSync('src/services/tournament-setup.service.ts', 'utf8');
const tournamentTransfers = readFileSync(
  'src/services/tournament-event-transfers.service.ts',
  'utf8',
);
const deployStateMachine = readFileSync('scripts/deploy-state-machine.sh', 'utf8');
const trendsRepairJob = readFileSync('src/jobs/tournament-trends-repair.jobs.ts', 'utf8');
const trendsCatalog = readFileSync('src/services/trends-catalog.service.ts', 'utf8');
const liveDataWorker = readFileSync('src/workers/live-data.worker.ts', 'utf8');
const governanceWorker = readFileSync('src/workers/data-governance.worker.ts', 'utf8');
const rebindPlayerAuthority = readFileSync('scripts/rebind-player-gameweek-authority.ts', 'utf8');
const retirePlayerStatsObligations = readFileSync(
  'scripts/retire-player-stats-active-obligations.ts',
  'utf8',
);
const schedulerObligationRepository = readFileSync(
  'src/repositories/scheduler-obligations.ts',
  'utf8',
);
const singleQuote = String.fromCharCode(39);

describe('My FPL daily snapshot publication contract', () => {
  test('keeps Public Trends freshness and repair evidence fail closed', () => {
    const trendsDefinition = scheduler.slice(
      scheduler.indexOf('name: MAINTENANCE_JOBS.TOURNAMENT_TRENDS'),
      scheduler.indexOf('name: MAINTENANCE_JOBS.TOURNAMENT_REVIEW'),
    );
    expect(trendsDefinition).toContain('freshnessWindowId');
    expect(trendsDefinition).toContain('enqueueTournamentTrendsRepair');
    expect(trendsDefinition).toContain('eventId: plan.eventId');
    expect(trendsRepairJob).toContain('findPublicTrendRepairTournamentIds');
    expect(trendsRepairJob).toContain('PUBLIC_TRENDS_NO_CURRENT_EVENT');
    expect(trendsRepairJob).toContain('PUBLIC_TRENDS_NO_ENABLED_COHORTS');
    expect(governanceWorker).toContain(
      'case ' + singleQuote + 'public-league-trends' + singleQuote + ':',
    );
    expect(governanceWorker).toContain('enqueueTournamentTrendsRepair');
    expect(governanceWorker).toContain('eventId,');
    expect(worker).toContain('const season = seasonRefFromJobData(job.data)');
    expect(worker).toContain('scope: { season, eventId: job.data.eventId ?? null }');
    expect(governanceService).toContain('PUBLIC_TRENDS_NO_SOURCE_WORK');
    expect(trendsCatalog).toContain('latest.source_watermark');
    expect(trendsCatalog).toContain('sourceCheckedAt: sourceWatermark');
    expect(trendsCatalog).not.toContain('sourceCheckedAt: publishedAt');
    expect(trendsCatalog).toContain('AND event.is_current');
    expect(trendsCatalog).not.toContain('current_event.deadline_time_epoch DESC');
    expect(trendsRepairJob).toContain('prepublicationFailedCount: result.failed');
    expect(trendsRepairJob).not.toContain('if (result.failed > 0)');
    const repairTargets = trendsCatalog.slice(
      trendsCatalog.indexOf('export async function findPublicTrendRepairTournamentIds'),
      trendsCatalog.indexOf('export async function getPublicTrendsCatalog'),
    );
    expect(repairTargets).not.toContain('catalog.enabled');
  });

  test('retires only a complete all-reused Public Trends repair pass', () => {
    const completeReused = {
      enabledCohorts: [
        {
          tournamentId: 11,
          publicationId: 101,
          publicationRevision: 4,
          sourceWatermark: new Date('2026-09-05T00:00:00.000Z'),
        },
        {
          tournamentId: 12,
          publicationId: 102,
          publicationRevision: 5,
          sourceWatermark: new Date('2026-09-05T00:01:00.000Z'),
        },
      ],
      publicationResults: [
        {
          tournamentId: 11,
          publicationId: 101,
          revision: 4,
          state: 'REUSED',
          publicationState: 'READY',
          isActive: true,
          validatedAt: new Date('2026-09-05T00:03:00.000Z'),
        },
        {
          tournamentId: 12,
          publicationId: 102,
          revision: 5,
          state: 'REUSED',
          publicationState: 'READY',
          isActive: true,
          validatedAt: new Date('2026-09-05T00:04:00.000Z'),
        },
      ],
      expectedCohortCount: 2,
      observedCohortCount: 2,
      complete: true,
    } as const;
    expect(isCompleteReusedTournamentTrendRepair(completeReused)).toBe(true);
    expect(hasCompleteEnabledTournamentTrendRepair(completeReused)).toBe(true);
    expect(
      isCompleteReusedTournamentTrendRepair({
        ...completeReused,
        publicationResults: [
          completeReused.publicationResults[0],
          { ...completeReused.publicationResults[1], state: 'READY' },
        ],
      }),
    ).toBe(false);
    expect(
      isCompleteReusedTournamentTrendRepair({
        ...completeReused,
        publicationResults: [
          ...completeReused.publicationResults,
          // Disabled prepublication remains separate from the enabled public
          // freshness decision, even when it creates a new READY row.
          {
            tournamentId: 13,
            publicationId: 103,
            revision: 1,
            state: 'READY',
            publicationState: 'READY',
            isActive: true,
            validatedAt: new Date('2026-09-05T00:05:00.000Z'),
          },
        ],
      }),
    ).toBe(true);
    expect(
      isCompleteReusedTournamentTrendRepair({
        ...completeReused,
        publicationResults: [completeReused.publicationResults[0]],
      }),
    ).toBe(false);
    expect(
      isCompleteReusedTournamentTrendRepair({ ...completeReused, observedCohortCount: 1 }),
    ).toBe(false);
    expect(
      hasCompleteEnabledTournamentTrendRepair({
        ...completeReused,
        publicationResults: [
          completeReused.publicationResults[0],
          {
            ...completeReused.publicationResults[1],
            publicationState: 'COLLECTING',
            isActive: false,
          },
        ],
      }),
    ).toBe(false);
    expect(
      hasCompleteEnabledTournamentTrendRepair({
        ...completeReused,
        publicationResults: [
          completeReused.publicationResults[0],
          { ...completeReused.publicationResults[1], publicationId: 999 },
        ],
      }),
    ).toBe(false);
  });

  test('uses within-window validation for reused cohorts in a mixed Trends repair', () => {
    const enabledCohorts = [
      {
        tournamentId: 11,
        publicationId: 101,
        publicationRevision: 4,
        sourceWatermark: new Date('2026-09-04T23:00:00.000Z'),
      },
      {
        tournamentId: 12,
        publicationId: 102,
        publicationRevision: 6,
        sourceWatermark: new Date('2026-09-05T00:04:00.000Z'),
      },
    ] as const;
    const publicationResults = [
      {
        tournamentId: 11,
        publicationId: 101,
        revision: 4,
        state: 'REUSED',
        publicationState: 'READY',
        isActive: true,
        validatedAt: new Date('2026-09-05T00:03:00.000Z'),
      },
      {
        tournamentId: 12,
        publicationId: 102,
        revision: 6,
        state: 'READY',
        publicationState: 'READY',
        isActive: true,
        validatedAt: new Date('2026-09-05T00:05:00.000Z'),
      },
    ] as const;

    expect(
      resolveTournamentTrendRepairSourceCheckedAt({ enabledCohorts, publicationResults }),
    ).toEqual(new Date('2026-09-05T00:03:00.000Z'));
    expect(
      resolveTournamentTrendRepairSourceCheckedAt({
        enabledCohorts,
        publicationResults: [
          { ...publicationResults[0], validatedAt: new Date('invalid') },
          publicationResults[1],
        ],
      }),
    ).toBeNull();
  });

  test('keeps Public Trends repairs on the event-scoped window across rollover', () => {
    expect(resolveTournamentTrendRepairEventId(2, 3)).toBe(2);
    expect(resolveTournamentTrendRepairEventId(undefined, 3)).toBe(3);
    expect(resolveTournamentTrendRepairEventId(null, null)).toBeNull();
    expect(() => resolveTournamentTrendRepairEventId(null, 3)).toThrow(
      'no-current-event scope changed to event 3',
    );
    expect(() => resolveTournamentTrendRepairEventId(39, 3)).toThrow('event scope is invalid');
  });

  test('binds live freshness and cleanup tools to exact bounded evidence', () => {
    expect(liveDataWorker).toContain('checkpointMatchesSnapshot');
    expect(liveDataWorker).toContain('checkpoint.publication.generation === snapshot.generation');
    expect(liveDataWorker).toContain('checkpoint.publication.generation > snapshot.generation');
    expect(liveDataWorker).toContain('checkpoint remains pending after coalescing');
    expect(liveDataWorker).toContain('checkpointIsAheadOfSnapshot || snapshot.checkpointed');
    expect(liveDataWorker).toContain('liveCheckpointPending: !(');
    expect(liveDataWorker).toContain('recordPendingLiveSnapshotCheckpointEvidence');
    expect(governanceService).toContain('LIVE_SNAPSHOT_CHECKPOINT_BACKLOG_BATCH_SIZE = 100');
    expect(governanceService).toContain(
      'evidence}->>' + singleQuote + 'liveCheckpointPending' + singleQuote + ' = ' + singleQuote,
    );
    expect(governanceService).toContain('contractKey, ' + singleQuote + 'live-snapshot');
    expect(governanceService).toContain('livePointsPublicationCheckpointsInCompetition');
    expect(governanceService).toContain('freshnessSloWindowsInOps.producerRevision, revision');
    expect(governanceService).toContain('freshnessSloWindowsInOps.redisRevision, revision');
    expect(rebindPlayerAuthority).toContain(
      'if (token === ' + singleQuote + '--apply' + singleQuote + ')',
    );
    const authorityApply = rebindPlayerAuthority.slice(
      rebindPlayerAuthority.indexOf('if (args.apply)'),
      rebindPlayerAuthority.indexOf('process.stdout.write'),
    );
    expect(authorityApply).toContain(
      'LOCK TABLE ${playerGameweekStatsInFpl} IN SHARE ROW EXCLUSIVE MODE',
    );
    expect(authorityApply.indexOf('pg_advisory_xact_lock')).toBeLessThan(
      authorityApply.indexOf('LOCK TABLE'),
    );
    expect(authorityApply.indexOf('LOCK TABLE')).toBeLessThan(
      authorityApply.indexOf('const { checkpoint, report: lockedReport }'),
    );
    expect(retirePlayerStatsObligations).toContain('BULL_SCAN_PAGE_SIZE');
    expect(retirePlayerStatsObligations).toContain('BULL_SCAN_MAX_PER_STATE');
    expect(retirePlayerStatsObligations).not.toContain('getJobs(JOB_TYPES, 0, -1');
    expect(entryWorker).toContain('persistLivePicksDurableFreshnessEvidence');
    expect(entryWorker).toContain('freshnessEvidenceRecorded');
    expect(entryWorker).toContain(
      'livePicksChildComplete ? livePicksCoverageComplete : scoped.value.scanComplete',
    );
    const orphanProjection = schedulerObligationRepository.slice(
      schedulerObligationRepository.indexOf('export async function schedulerOrphanState'),
      schedulerObligationRepository.indexOf('export async function schedulerObligationStatus'),
    );
    expect(orphanProjection).toContain(
      'WHERE status NOT IN (' +
        singleQuote +
        'succeeded' +
        singleQuote +
        ', ' +
        singleQuote +
        'skipped' +
        singleQuote +
        ', ' +
        singleQuote +
        'irrecoverable' +
        singleQuote +
        ')',
    );
    expect(orphanProjection).toContain(
      'set_config(' +
        singleQuote +
        'statement_timeout' +
        singleQuote +
        ', ' +
        singleQuote +
        '2000ms' +
        singleQuote +
        ', true)',
    );
  });

  test('keeps pre-migration queue pause evidence unknown', () => {
    expect(queuePauseMigration).toContain('ADD COLUMN IF NOT EXISTS consumer_paused boolean,');
    expect(queuePauseMigration).toContain('ALTER COLUMN consumer_paused DROP NOT NULL');
    expect(queuePauseMigration).toContain('ALTER COLUMN paused_count DROP NOT NULL');
    expect(queuePauseMigration).toContain('ALTER COLUMN pause_owner_state DROP NOT NULL');
    expect(queuePauseMigration).not.toContain('consumer_paused boolean NOT NULL DEFAULT false');
    expect(governanceService).toContain(
      'WHEN count(${queueHealthWindowsInOps.pauseOwnerState}) = 0 THEN NULL',
    );
  });

  test('keeps authority maintenance command lines explicit and fail closed', () => {
    expect(
      parsePlayerAuthorityArguments(['--season', '2627', '--events', '1,2', '--apply']),
    ).toEqual({ season: '2627', events: [1, 2], apply: true });
    expect(() =>
      parsePlayerAuthorityArguments(['--season', '2627', '--events', '1', '--apply=false']),
    ).toThrow();
    expect(() =>
      parsePlayerAuthorityArguments(['--season', '2627', '--events', '1', '--unknown', 'x']),
    ).toThrow();
    expect(parseRetirementArguments(['--expected-count', '2', '--apply'])).toEqual({
      apply: true,
      expectedCount: 2,
    });
    expect(() => parseRetirementArguments(['--apply'])).toThrow();
    expect(() => parseRetirementArguments(['--expected-count', '2', '--unexpected'])).toThrow();
  });

  test('counts projected auto-sub points before captain multipliers', () => {
    expect(
      projectedEventAutoSubPoints(
        [{ element: 7, total_points: 6 }],
        new Map([[7, { autoSub: true, effectiveMultiplier: 2 }]]),
      ),
    ).toBe(6);
  });

  test('persists late-entry eligibility separately from the eligible denominator', () => {
    expect(eligibilityMigration).toContain('not_applicable_entry_count');
    expect(eligibilityMigration).toContain('snapshot_entry.is_empty');
    expect(eligibilityMigration).toContain(
      'expected_entry_count = captured_counts.eligible_entry_count',
    );
    expect(eligibilityMigration).not.toContain('updated_at = clock_timestamp()');
    expect(publicationService).toContain('countEntryEligibility');
    expect(publicationService).toContain('notApplicableEntryCount');
  });

  test('accepts only the authoritative unranked first-event total edge', () => {
    expect(
      isAuthoritativeUnrankedFirstEventResult({
        firstScoringEvent: 1,
        eventId: 1,
        hasPreviousResult: false,
        overallPoints: 0,
        overallRank: 0,
      }),
    ).toBe(true);
    expect(
      isAuthoritativeUnrankedFirstEventResult({
        firstScoringEvent: 1,
        eventId: 1,
        hasPreviousResult: true,
        overallPoints: 0,
        overallRank: 0,
      }),
    ).toBe(false);
    expect(
      isAuthoritativeUnrankedFirstEventResult({
        firstScoringEvent: 1,
        eventId: 2,
        hasPreviousResult: false,
        overallPoints: 0,
        overallRank: 0,
      }),
    ).toBe(false);
    expect(
      isAuthoritativeUnrankedFirstEventResult({
        firstScoringEvent: 1,
        eventId: 1,
        hasPreviousResult: false,
        overallPoints: 1,
        overallRank: 0,
      }),
    ).toBe(false);
  });

  test('normalizes and accepts only the canonical deleted-entry rank sentinel', () => {
    expect(
      normalizeAuthoritativeUnrankedEventRank({
        rank: null,
        overallRank: 0,
        sourceTotalPoints: 0,
      }),
    ).toBe(0);
    expect(
      normalizeAuthoritativeUnrankedEventRank({
        rank: null,
        overallRank: 0,
        sourceTotalPoints: 56,
      }),
    ).toBeNull();
    expect(
      normalizeAuthoritativeUnrankedEventRank({
        rank: null,
        overallRank: null,
        sourceTotalPoints: 0,
      }),
    ).toBeNull();
    expect(
      isAuthoritativeUnrankedDeletedEntryResult({
        entryName: 'Deleted',
        playerName: 'Deleted Player',
        identityOverallPoints: 102,
        identityOverallRank: 0,
        resultOverallPoints: 0,
        eventRank: 0,
        overallRank: 0,
      }),
    ).toBe(true);
    expect(
      isAuthoritativeUnrankedDeletedEntryResult({
        entryName: 'Deleted',
        playerName: 'Deleted Player',
        identityOverallPoints: 82,
        identityOverallRank: 0,
        resultOverallPoints: 96,
        eventRank: null,
        overallRank: 0,
      }),
    ).toBe(true);
    expect(
      isAuthoritativeUnrankedDeletedEntryResult({
        entryName: 'Deleted',
        playerName: 'Deleted Player',
        identityOverallPoints: 0,
        identityOverallRank: 0,
        resultOverallPoints: 56,
        eventRank: null,
        overallRank: 0,
      }),
    ).toBe(true);
    expect(
      isAuthoritativeUnrankedDeletedEntryResult({
        entryName: 'Deleted',
        playerName: 'Deleted Player',
        identityOverallPoints: 102,
        identityOverallRank: 0,
        resultOverallPoints: 56,
        eventRank: 0,
        overallRank: 0,
      }),
    ).toBe(false);
    expect(
      isAuthoritativeUnrankedDeletedEntryResult({
        entryName: 'Deleted',
        playerName: 'Deleted Player',
        identityOverallPoints: null,
        identityOverallRank: 0,
        resultOverallPoints: 0,
        eventRank: 0,
        overallRank: 0,
      }),
    ).toBe(false);
    expect(
      isAuthoritativeUnrankedDeletedEntryResult({
        entryName: 'Deleted',
        playerName: 'Deleted Player',
        identityOverallPoints: -1,
        identityOverallRank: 0,
        resultOverallPoints: 0,
        eventRank: 0,
        overallRank: 0,
      }),
    ).toBe(false);
    expect(
      isAuthoritativeUnrankedDeletedEntryResult({
        entryName: 'A normal team',
        playerName: 'Manager',
        identityOverallPoints: 0,
        identityOverallRank: 0,
        resultOverallPoints: 0,
        eventRank: 0,
        overallRank: 0,
      }),
    ).toBe(false);
  });

  test('serializes in-process captures without hiding a newer data revision', async () => {
    const publication: MyFplSnapshotPublication = {
      seasonId: 2026,
      eventId: 1,
      revision: 1,
      snapshotDate: '2026-08-24',
      sourceCheckedAt: new Date('2026-08-23T02:00:00.000Z'),
      publishedAt: new Date('2026-08-24T00:00:01.000Z'),
      kind: 'PROVISIONAL',
      expectedEntryCount: 1,
      readyEntryCount: 1,
      emptyEntryCount: 0,
      notApplicableEntryCount: 0,
      expectedTournamentCount: 1,
      readyTournamentCount: 1,
      contentSha256: 'a'.repeat(64),
      scoreSource: 'FPL_EVENT_LIVE',
      livePublicationId: '00000000-0000-4000-8000-000000000001',
      liveRevision: '8',
      algorithmVersion: 'live-points-v2-algorithm-1',
      sourceMinCheckedAt: new Date('2026-08-23T02:00:00.000Z'),
      sourceMaxCheckedAt: new Date('2026-08-23T02:05:00.000Z'),
      entryScopeSha256: 'c'.repeat(64),
      tournamentScopeSha256: 'd'.repeat(64),
    };
    let calls = 0;
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const updatedPublication = { ...publication, revision: 2, contentSha256: 'b'.repeat(64) };
    const operation = async () => {
      calls += 1;
      if (calls === 1) {
        await barrier;
        return { status: 'published' as const, publication };
      }
      return { status: 'published' as const, publication: updatedPublication };
    };

    const first = serializeMyFplSnapshotCapture('same-event', operation);
    const second = serializeMyFplSnapshotCapture('same-event', operation);
    expect(first).not.toBe(second);
    await Promise.resolve();
    expect(calls).toBe(1);
    release();
    const [leader, follower] = await Promise.all([first, second]);
    expect(leader).toEqual({ status: 'published', publication });
    expect(follower).toEqual({ status: 'published', publication: updatedPublication });
    expect(calls).toBe(2);

    const failed = serializeMyFplSnapshotCapture('failed-capture', async () => {
      throw new Error('capture failed');
    });
    const retry = serializeMyFplSnapshotCapture('failed-capture', async () => {
      calls += 1;
      return { status: 'noop', publication };
    });
    await expect(failed).rejects.toThrow('capture failed');
    await expect(retry).resolves.toEqual({ status: 'noop', publication });
    await expect(
      serializeMyFplSnapshotCapture('fresh-failure', async () => {
        throw new Error('capture failed');
      }),
    ).rejects.toThrow('capture failed');
    await serializeMyFplSnapshotCapture('fresh-failure', async () => {
      calls += 1;
      return { status: 'noop', publication };
    });
    expect(calls).toBe(4);
  });

  test('keeps one active revision and a durable Redis handoff per gameweek', () => {
    expect(migration).toContain('my_fpl_snapshot_publications_active_key');
    expect(migration).toContain('my_fpl_snapshot_publication_outbox');
    expect(migration).toContain('my_fpl_snapshot_publication_outbox_revision_key');
    expect(migration).toContain('status text NOT NULL DEFAULT');
    expect(migration).toContain('DELIVERED');
    expect(migration).toContain('ON DELETE CASCADE');
    expect(publicationService).toContain('24 * 60 * 60_000');
    expect(publicationService).toContain('publication.active = true');
    expect(publicationService).toContain('Publication is no longer the active My FPL revision');
  });

  test('keeps pinned superseded revisions readable for the bounded retention window', () => {
    expect(retainedRevisionMigration).toMatch(
      /updated_at >= CURRENT_TIMESTAMP - INTERVAL '24 hours'/,
    );
    expect(retainedRevisionMigration).toContain('my_fpl_snapshot_publications_retention_idx');
    expect(retainedRevisionMigration).toContain(
      'CREATE POLICY my_fpl_snapshot_publications_graphql_readable',
    );
    expect(retainedRevisionMigration).toContain(
      'CREATE POLICY my_fpl_snapshot_entries_graphql_readable',
    );
    expect(retainedRevisionMigration).toContain(
      'CREATE POLICY my_fpl_snapshot_tournament_rows_graphql_readable',
    );
    expect(retainedRevisionMigration).toContain(
      'CREATE POLICY my_fpl_snapshot_tournament_aggregates_graphql_readable',
    );
    expect(retainedRevisionMigration).not.toMatch(/USING\s*\(\s*true\s*\)/i);
    expect(retainedRevisionMigration).not.toMatch(
      /published_at >= CURRENT_TIMESTAMP - INTERVAL '24 hours'/,
    );
    expect(publicationService).toContain('function normalizedSnapshotRevision');
    expect(publicationService).toContain(
      'const lockedRevision = normalizedSnapshotRevision(lockedCandidate.revision)',
    );
    expect(publicationService).toContain('redisManifest?.revision === lockedRevision');
    expect(worker).toContain(
      'const retention = await cleanupMyFplSnapshotRevisions({ limit: 100 });',
    );
  });

  test('captures official auto substitutions without inferring Bench Boost', () => {
    expect(publicationService).toContain('automatic_substitutions');
    expect(publicationService).toContain('element_in');
    expect(publicationService).toContain('entryPicks.length === 15');
    expect(publicationService).toContain('entryPicks.every((pick) => pick.total_points !== null');
    expect(publicationService).toContain('same transaction as the immutable');
    expect(publicationService).toContain('contractVersion: 2');
    expect(publicationService).toContain('buildMyFplManagerReview');
  });

  test('binds final picks to the immutable result row', () => {
    expect(resultPicksMigration).toContain('ADD COLUMN IF NOT EXISTS event_picks jsonb');
    expect(resultPicksMigration).toContain('entry_event_results_event_picks_array');
    expect(publicationService).toContain('result.event_picks');
    expect(publicationService).toContain('overlayFinalResultPicks');
    expect(publicationService).toContain('final result picks are incomplete or changed for event');
  });

  test('overlays finalized automatic-substitution order by element identity', () => {
    const deadlineRows = Array.from({ length: 15 }, (_, index) => ({
      element: 101 + index,
      position: index + 1,
      active_chip: index === 0 ? 'wildcard' : null,
      transfers: index === 0 ? 2 : null,
      transfers_cost: index === 0 ? 4 : null,
      display: `player-${101 + index}`,
    }));
    const finalElements = [
      112,
      ...Array.from({ length: 10 }, (_, index) => 102 + index),
      101,
      113,
      114,
      115,
    ];
    const eventPicks = finalElements.map((element, index) => ({
      element,
      position: index + 1,
      multiplier: index < 11 ? 1 : 0,
      is_captain: index === 1,
      is_vice_captain: index === 2,
    }));

    const overlaid = overlayFinalResultPicks(
      {
        event_picks: eventPicks,
        automatic_substitutions: [{ element_in: 112, element_out: 101 }],
      },
      deadlineRows,
    );

    expect(overlaid).not.toBeNull();
    expect(overlaid?.map((pick) => pick.element)).toEqual(finalElements);
    expect(overlaid?.[0]).toMatchObject({
      element: 112,
      position: 1,
      multiplier: 1,
      display: 'player-112',
      active_chip: 'wildcard',
      transfers: 2,
      transfers_cost: 4,
    });
    expect(overlaid?.[11]).toMatchObject({
      element: 101,
      position: 12,
      multiplier: 0,
      display: 'player-101',
      active_chip: null,
      transfers: null,
      transfers_cost: null,
    });
    expect(overlaid?.[1]).toMatchObject({ is_captain: true, is_vice_captain: false });
    expect(overlaid?.[2]).toMatchObject({ is_captain: false, is_vice_captain: true });
  });

  test('rejects a finalized pick set that changes the selected elements', () => {
    const deadlineRows = Array.from({ length: 15 }, (_, index) => ({
      element: 101 + index,
      position: index + 1,
      active_chip: null,
      transfers: null,
      transfers_cost: null,
    }));
    const eventPicks = deadlineRows.map((pick, index) => ({
      element: index === 11 ? 999 : pick.element,
      position: index + 1,
      multiplier: index < 11 ? 1 : 0,
      is_captain: index === 0,
      is_vice_captain: index === 1,
    }));

    expect(
      overlayFinalResultPicks(
        { event_picks: eventPicks, automatic_substitutions: [] },
        deadlineRows,
      ),
    ).toBeNull();
  });

  test('accepts official position reordering within an unchanged lineup and bench', () => {
    const displayRows = Array.from({ length: 15 }, (_, index) => ({
      element: 101 + index,
      position: index + 1,
      active_chip: index === 0 ? 'wildcard' : null,
      transfers: index === 0 ? 2 : null,
      transfers_cost: index === 0 ? 4 : null,
      display: `player-${101 + index}`,
    }));
    const finalElements = [
      102,
      101,
      ...displayRows.slice(2, 11).map((row) => row.element),
      113,
      112,
      114,
      115,
    ];
    const eventPicks = finalElements.map((element, index) => ({
      element,
      position: index + 1,
      multiplier: index === 0 ? 2 : index < 11 ? 1 : 0,
      is_captain: index === 0,
      is_vice_captain: index === 1,
    }));
    const overlaid = overlayFinalResultPicks(
      { event_picks: eventPicks, automatic_substitutions: [] },
      displayRows,
    );
    expect(overlaid?.map((row) => row.element)).toEqual(finalElements);
    expect(overlaid?.[0]).toMatchObject({
      element: 102,
      position: 1,
      multiplier: 2,
      is_captain: true,
      display: 'player-102',
      active_chip: 'wildcard',
      transfers: 2,
      transfers_cost: 4,
    });
    expect(overlaid?.[1]).toMatchObject({
      element: 101,
      position: 2,
      is_vice_captain: true,
      active_chip: null,
      transfers: null,
      transfers_cost: null,
    });
  });

  test('rejects an undeclared change to starting-lineup membership', () => {
    const displayRows = Array.from({ length: 15 }, (_, index) => ({
      element: 101 + index,
      position: index + 1,
      active_chip: null,
      transfers: null,
      transfers_cost: null,
    }));
    const finalElements = [
      112,
      ...displayRows.slice(1, 11).map((row) => row.element),
      101,
      113,
      114,
      115,
    ];
    const eventPicks = finalElements.map((element, index) => ({
      element,
      position: index + 1,
      multiplier: index < 11 ? 1 : 0,
      is_captain: index === 1,
      is_vice_captain: index === 2,
    }));
    expect(
      overlayFinalResultPicks(
        { event_picks: eventPicks, automatic_substitutions: [] },
        displayRows,
      ),
    ).toBeNull();
  });

  test('rejects a same-team reorder without matching official substitutions', () => {
    const deadlineRows = Array.from({ length: 15 }, (_, index) => ({
      element: 101 + index,
      position: index + 1,
      active_chip: null,
      transfers: null,
      transfers_cost: null,
    }));
    const reordered = [
      112,
      ...deadlineRows.slice(1, 11).map((pick) => pick.element),
      101,
      113,
      114,
      115,
    ];
    const eventPicks = reordered.map((element, index) => ({
      element,
      position: index + 1,
      multiplier: index < 11 ? 1 : 0,
      is_captain: index === 1,
      is_vice_captain: index === 2,
    }));

    expect(
      overlayFinalResultPicks(
        {
          event_picks: eventPicks,
          automatic_substitutions: [{ element_in: 113, element_out: 101 }],
        },
        deadlineRows,
      ),
    ).toBeNull();
  });

  test('serializes publication timestamps for the production postgres adapter', () => {
    expect(publicationService).toContain('const nowIso = now.toISOString()');
    expect(publicationService).toContain(
      'const sourceCheckedAtIso = sourceCheckedAt.toISOString()',
    );
    expect(publicationService).toContain('const supersededBeforeIso = new Date(');
    expect(publicationService).toContain('${sourceCheckedAtIso}::timestamptz');
    expect(publicationService).toContain('${nowIso}::timestamptz');
    expect(publicationService).toContain('${supersededBeforeIso}::timestamptz');
    expect(publicationService).toContain(
      'WHERE publication.active = false\n        AND publication.updated_at < ${candidateBeforeIso}::timestamptz',
    );
    expect(publicationService).toContain(
      'AND publication.updated_at < ${supersededBeforeIso}::timestamptz',
    );
    expect(publicationService).toContain('publication.updated_at::text AS updated_at');
    expect(publicationService).toContain('has_pending_invalidation');
    expect(publicationService).toContain(
      'lockedCandidate.has_pending_invalidation || lockedCandidate.idempotency_key !== null',
    );
    const quote = String.fromCharCode(39);
    expect(publicationService).toContain(`if (kind === ${quote}FINAL${quote})`);
    expect(publicationService).toContain('pg_try_advisory_xact_lock');
    expect(publicationService).toContain('lockedCandidate.idempotency_key !== null');
    expect(publicationService).not.toContain('${sourceCheckedAt}, ${now},');
    expect(publicationService).not.toContain('${new Date(now.getTime() - 24 * 60 * 60_000)}');
  });

  test('bounds immutable child inserts without weakening publication atomicity', () => {
    expect(publicationService).toContain('MY_FPL_SNAPSHOT_CHILD_INSERT_BATCH_SIZE = 100');
    expect(publicationService).toContain('for (const entryBatch of batches(');
    expect(publicationService).toContain('for (const tournamentBatch of batches(');
    expect(publicationService).toContain('for (const aggregateBatch of batches(');
    const quote = String.fromCharCode(39);
    expect(publicationService).toContain(
      'client.begin(' + quote + 'isolation level repeatable read' + quote,
    );
    expect(publicationService).not.toContain('JSON.stringify(entryInsertRows)}::jsonb');
    expect(publicationService).not.toContain('JSON.stringify(tournamentInsertRows)}::jsonb');
    expect(publicationService).not.toContain('JSON.stringify(aggregateInsertRows)}::jsonb');
  });

  test('uses the daily 10:45 obligation, finalization reconciliation, and outbox retry worker', () => {
    expect(scheduler).toContain('name: MAINTENANCE_JOBS.MY_FPL_SNAPSHOT');
    expect(scheduler).toContain('my-fpl-finalization');
    expect(scheduler).toContain('name: MAINTENANCE_JOBS.MY_FPL_SNAPSHOT_OUTBOX');
    expect(scheduler).toContain('utc8DueAt(context.now, 10, 45)');
    expect(scheduler).toContain('event.finished && event.dataChecked');
    expect(worker).toContain('dispatchMyFplSnapshotPublicationOutbox');
    expect(worker).toContain('My FPL snapshot outbox left ${result.failed}');
    expect(worker).toContain('recordMyFplOutboxRedisEvidence');
    expect(worker).toContain('deliveredEvidence: result.deliveredEvidence');
    expect(worker).toContain('OUTBOX_NO_PENDING_ACTIVE_PUBLICATION');
    expect(worker).toContain('maintenanceCompletionEvidence');
    expect(publicationService).toContain('getActiveMyFplSnapshotRedisManifest');
    expect(publicationService).toContain('remaining?: number');
    expect(governanceService).toContain('retireEmptyMyFplOutboxFreshnessWindows');
  });

  test('isolates My FPL scope control from periodic audits with transactional generations', () => {
    expect(scopeGenerationMigration).toContain('my_fpl_snapshot_scope_state');
    expect(scopeGenerationMigration).toContain('REFERENCING NEW TABLE AS new_rows');
    expect(scopeGenerationMigration).toContain('REFERENCING OLD TABLE AS old_rows');
    expect(scopeGenerationMigration).toContain('FOR EACH STATEMENT');
    expect(scopeGenerationMigration).toContain(
      'verified_entry_scope_generation <= entry_scope_generation',
    );
    expect(scopeGenerationMigration).toContain('ON CONFLICT (season_id, event_id) DO NOTHING');
    expect(scopeGenerationMigration).toContain(
      'REFERENCES competition.my_fpl_snapshot_publications(season_id, event_id, revision)\n    ON DELETE CASCADE',
    );
    expect(scopeGenerationMigration).toContain('was_terminal IS DISTINCT FROM is_terminal');
    expect(scopeGenerationMigration).toContain('verified_revision = NULL');
    expect(scopeGenerationMigration).toContain(
      'CREATE OR REPLACE VIEW reporting.my_fpl_active_snapshot_status',
    );
    expect(scopeGenerationView).not.toContain('array_agg(');
    expect(scopeGenerationView).not.toContain('extensions.digest');
    expect(scopeGenerationView).not.toContain('competition.entries');
    expect(scopeGenerationView).not.toContain('competition.tournament_entries');
    expect(scheduler).toContain('entryScopeGeneration');
    expect(scheduler).toContain('verifiedRevision === control.activeRevision');
    expect(scheduler).toContain('scope-e${control.entryScopeGeneration');
    expect(scheduler).toContain('latestFinalizedEventId');
    expect(scheduler).toContain('const finalizationEvents = [...context.events]');
    expect(scheduler).toContain('eventPriority');
    expect(publicationService).toContain('current_tournament_scope_sha256');
    expect(publicationService).toContain('current_not_applicable_entry_count');
    expect(publicationService).toContain(
      'publication.not_applicable_entry_count AS publication_not_applicable_entry_count',
    );
    expect(publicationService).toContain(
      'row.current_not_applicable_entry_count !== row.publication_not_applicable_entry_count',
    );
    expect(publicationService).not.toContain('includeScopeState');
    expect(publicationService).toContain('return readMyFplFinalizationControlState(season)');
    expect(scheduler).toContain('getMyFplFinalizationControlState(context.season)');
    expect(scheduler).not.toContain('auditMyFplSnapshotIntegrity(');
    expect(jobsStatus).toContain('getMyFplSnapshotControlStatus(season)');
    expect(worker).not.toContain('captureMyFplSnapshotWithScopeGeneration');
    expect(worker).toContain('verifyMyFplSnapshotScopeGeneration');
    const workerNoopStart = worker.indexOf('const finalizationControl');
    const workerReadinessStart = worker.indexOf('const finalizationReadiness');
    expect(workerNoopStart).toBeGreaterThanOrEqual(0);
    expect(workerReadinessStart).toBeGreaterThan(workerNoopStart);
    expect(worker.slice(workerNoopStart, workerReadinessStart)).toContain(
      'verifyMyFplSnapshotScopeGeneration',
    );
    expect(worker.slice(workerNoopStart, workerReadinessStart)).toContain(
      String.raw`return { status: 'noop', publication: active }`,
    );
    expect(worker.slice(workerNoopStart, workerReadinessStart)).not.toContain(
      'captureMyFplSnapshot(',
    );
    expect(worker.slice(workerNoopStart, workerReadinessStart)).not.toContain(
      'assessMyFplFinalizationReadiness',
    );
    const scopeVerifierStart = publicationService.indexOf(
      'export async function verifyMyFplSnapshotScopeGeneration',
    );
    const scopeVerifierEnd = publicationService.indexOf(
      'function resolveMyFplSnapshotScopeState',
      scopeVerifierStart,
    );
    const scopeVerifier = publicationService.slice(scopeVerifierStart, scopeVerifierEnd);
    expect(scopeVerifier).not.toContain('competition.entries');
    expect(scopeVerifier).not.toContain('competition.tournaments');
    expect(scopeVerifier).not.toContain('competition.tournament_entries');
    expect(scopeVerifier).not.toContain('my_fpl_snapshot_entries');
    expect(publicationService).toContain('FINAL is the rebuild-only path');
    expect(publicationService).not.toContain('isManagerReviewV2MyFplPublication');
    expect(publicationService).not.toContain(String.raw`payload->>'contractVersion'`);
    const captureStart = publicationService.indexOf('async function captureMyFplSnapshotOnce');
    const captureDeepScanStart = publicationService.indexOf(
      'FROM competition.entries',
      captureStart,
    );
    expect(captureDeepScanStart).toBeGreaterThan(captureStart);
    expect(publicationService.slice(captureStart, captureDeepScanStart)).not.toContain(
      'competition.my_fpl_snapshot_entries',
    );
    expect(publicationService.slice(captureStart, captureDeepScanStart)).toContain(
      'Explicit FINAL retries are idempotent by durable key',
    );
    expect(publicationService).not.toContain(
      'export function captureMyFplSnapshotWithScopeGeneration',
    );
    expect(publicationService).not.toContain('useScopeGeneration');
    expect(publicationService).toContain(
      ['if (kind === ', singleQuote, 'FINAL', singleQuote, ') {'].join(''),
    );
    expect(publicationService).toContain(
      ['kind === ', singleQuote, 'FINAL', singleQuote, '\n      ? []'].join(''),
    );
    expect(scopeVerifier).not.toContain('myFplSnapshotSeasonLockScope');
    expect(publicationService).toContain('scopeVerified &&');
    expect(controlProjection).toContain(String.raw`SET LOCAL statement_timeout = '2s'`);
    expect(controlProjection).toContain('my_fpl_snapshot_publication_outbox');
    expect(controlProjection).not.toContain('reporting.my_fpl_active_snapshot_status');
    expect(controlProjection).not.toContain('competition.entries');
    expect(controlProjection).not.toContain('competition.tournament_entries');
  });

  test('retires a stale FINAL obligation when its event reopens before provider work', () => {
    const initialFenceStart = worker.indexOf('const finalizationControl');
    const readinessStart = worker.indexOf('const finalizationReadiness', initialFenceStart);
    const initialFence = worker.slice(initialFenceStart, readinessStart);
    expect(initialFence).toContain('!finalizationControl.finished');
    expect(initialFence).toContain('!finalizationControl.dataChecked');
    const quote = String.fromCharCode(39);
    expect(initialFence).toContain(`reason: ${quote}superseded-by-scope-generation${quote}`);
  });

  test('rebuilds dirty finals directly and keeps provisional transfer facts on one authority', () => {
    expect(publicationService).not.toContain('isManagerReviewV2MyFplPublication');
    expect(publicationService).not.toContain('readActiveFinalManagerReviewV2');
    expect(worker).toContain('getMyFplFinalizationControlStateForEvent(season, eventId)');
    expect(worker).toContain('verifyMyFplSnapshotScopeGeneration');
    expect(scheduler).toContain('getMyFplFinalizationControlState(context.season)');
    expect(scheduler).toContain('periodKey = myFplFinalizationPeriodKey({');
    expect(scheduler).toContain(String.raw`control?.activeKind === 'FINAL'`);
    expect(scheduler).not.toContain('auditMyFplSnapshotIntegrity(');
    expect(controlProjection).toContain(String.raw`SET LOCAL statement_timeout = '2s'`);
    expect(statusProjection).toContain('getMyFplSnapshotControlStatus');
    expect(statusProjection).toContain(String.raw`: 'UNVERIFIED'`);
    expect(controlProjection).toContain('my_fpl_snapshot_publication_outbox');
    expect(controlProjection).not.toContain('reporting.my_fpl_active_snapshot_status');
    expect(controlProjection).not.toContain('competition.entries');
    expect(controlProjection).not.toContain('competition.tournament_entries');
    expect(schedulerService).toContain('schedulerPlanKey(definition, plan)');
    expect(schedulerService).not.toContain('refreshMyFplEventPriority');
    const finalizationDefinition = scheduler.slice(
      scheduler.indexOf('function myFplFinalizationDefinition'),
      scheduler.indexOf('function myFplSnapshotOutboxDefinition'),
    );
    expect(finalizationDefinition).not.toContain('getSchedulerObligationByIdentity');
    expect(finalizationDefinition).not.toContain('priority-refresh');
    expect(integrityMigration).toContain('expected_not_applicable_entry_count');
    expect(integrityMigration).toContain(
      'COALESCE(active.not_applicable_entry_count, 0) IS DISTINCT FROM',
    );
    expect(integrityMigration).toContain(
      'AND (entry.started_event IS NULL OR entry.started_event <= event.event_id)',
    );
    expect(integrityMigration).toContain('ON entry.season_id = event.season_id');
    expect(integrityMigration).toContain('AND NOT snapshot_entry.is_empty');
    expect(integrityMigration).toContain('YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
    expect(schedulerObligations).toContain(
      'leaseOwner: sql`COALESCE(${schedulerObligationsInOps.leaseOwner}, ${randomUUID()})`',
    );
    expect(worker).toContain('const publicationForDelivery');
    expect(worker).toContain('isMyFplSnapshotRedisManifestForPublication');
    expect(publicationService).toContain('provisionalEventPointsByElement');
    expect(publicationService).toContain('Event-live publication is missing transfer points');
    expect(publicationService).toMatch(/chip\(row\.event_chip\) === 'FREE_HIT'/);
    expect(publicationService).toContain('pick.event_team_id AS team_id');
    expect(publicationService).not.toContain(
      'COALESCE(pick.event_team_id, player.team_id) AS team_id',
    );
  });

  test('replays a delivered manifest when the derived Redis pointer is lost', () => {
    expect(publicationService).toContain('requeueDeliveredMyFplSnapshotPublication');
    expect(publicationService).toMatch(/status = 'DELIVERED'/);
    expect(publicationService).toMatch(/status = 'PENDING'/);
    expect(worker).toContain('const replay = await dispatchMyFplSnapshotPublicationOutbox');
    expect(worker).toContain('Redis replay left ${replay.failed}');
    expect(worker).toContain('My FPL snapshot Redis outbox remains incomplete');
  });

  test('keeps provisional refreshes separate from the zero-provider-request finalizer', () => {
    expect(queueRunBarrier).toContain('QUEUE_RUN_WAIT_TIMEOUT_MS = 30 * 60_000');
    expect(queueRunBarrier).not.toContain('QUEUE_RUN_WAIT_TIMEOUT_MS = 10 * 60_000');
    expect(worker).toContain('renewSchedulerObligation');
    expect(worker).toContain('SCHEDULER_LEASE_HEARTBEAT_MS = 60_000');
    expect(worker).toContain('runQueueRunPhase(attemptKey');
    expect(worker).not.toContain('await Promise.all([\n          enqueueCoreSnapshotJob');
    expect(worker).toContain('eventRepository.findLatestFinalized(season)');
    expect(worker).toContain('eventId: entryInfoTargetEventId');
    expect(worker).toMatch(
      /enqueueEntryTransfersSyncJob\(season, source, \{[\s\S]{0,120}freshAfter,/,
    );
    expect(worker).toContain('assessMyFplFinalizationReadiness');
    expect(worker).toMatch(/status: 'waiting-dependencies'/);
    expect(worker).not.toContain('enqueueTournamentEventResults');
    expect(worker).not.toContain('enqueueTournamentEventPicks');
    expect(worker).not.toContain('enqueueTournamentTransfersPre');
    expect(entryWorker).toContain('findEntryIdsNeedingSourceRefresh');
    expect(tournamentWorker).toContain('job.name === TOURNAMENT_JOBS.TRANSFERS_PRE');
    expect(tournamentWorker).toContain('const freshAfter = await resolveJobFreshAfter(job)');
    expect(tournamentWorker).toContain('perEntryMutationScopes: true');
    expect(tournamentTransfers).toContain('findEntryIdsNeedingSourceRefresh');
    expect(tournamentTransfers).toContain('requiredUnits: entryIds.length');
    expect(scheduler).toMatch(/executionLanes: \['my-fpl-orchestration'\]/);
    expect(scheduler).toMatch(
      /name: 'my-fpl-finalization',[\s\S]{0,300}queueName: 'my-fpl-orchestration'/,
    );
    expect(maintenanceJobs).toMatch(/options\?\.snapshotKind === 'FINAL'/);
    expect(worker).toMatch(/'my-fpl-orchestration', 'publication-outbox'/);
    expect(tournamentSetupService).toContain(
      'Skipped global tournament materialized-view refresh during setup',
    );
    expect(tournamentSetupService).toContain(
      'Requested scheduler delivery for tournament materialized-view refresh',
    );
    expect(tournamentSetupService).toContain('reserveSchedulerObligation');
    expect(tournamentSetupService).toContain('runCompatibilitySchedulerPass');
    expect(tournamentSetupService).not.toContain('await refreshTournamentMaterializedViews()');
  });

  test('decides same-day provisional noops only after normalized content hashing', () => {
    const contentHash = publicationService.indexOf(
      'const contentSha256 = postgresJsonbContentHash(content)',
    );
    const matchingGuard = publicationService.lastIndexOf(
      'isMatchingProvisionalMyFplPublication(active',
    );
    const publicationInsert = publicationService.indexOf(
      'INSERT INTO competition.my_fpl_snapshot_publications',
    );
    expect(contentHash).toBeGreaterThan(0);
    expect(matchingGuard).toBeGreaterThan(contentHash);
    expect(publicationInsert).toBeGreaterThan(matchingGuard);
    expect(publicationService).not.toContain(
      'active.snapshotDate === snapshotDate &&\n        kind === \u0027PROVISIONAL\u0027',
    );
  });

  test('retries a fresh repeatable-read transaction when the pooler-safe lock is busy', () => {
    const helper = publicationService.slice(
      publicationService.indexOf('async function runMyFplCaptureTransaction'),
      publicationService.indexOf('type EntryIdentity'),
    );
    expect(helper).toContain('client.begin(\u0027isolation level repeatable read\u0027');
    expect(helper).toContain('pg_try_advisory_xact_lock');
    expect(helper).toContain('throw new MyFplCaptureLockBusyError()');
    expect(helper).toContain('record.code === \u002740001\u0027');
    expect(helper).toContain('my_fpl_snapshot_publications_active_key');
    expect(helper).toContain('my_fpl_snapshot_publications_idempotency_key');
    expect(publicationService).toContain('MY_FPL_CAPTURE_LOCK_WAIT_TIMEOUT_MS = 2 * 60_000');
    expect(publicationService).toContain('MAX_MY_FPL_CAPTURE_COMMIT_CONFLICT_RETRIES = 3');
    expect(helper).toContain('let lockWaitRemainingMs = MY_FPL_CAPTURE_LOCK_WAIT_TIMEOUT_MS');
    expect(helper).toContain('let commitBoundaryConflictRetries = 0');
    expect(helper).toContain('let idempotencyConflictRetries = 0');
    expect(helper.indexOf('const lockAttemptStartedAt = Date.now()')).toBeLessThan(
      helper.indexOf('client.begin('),
    );
    expect(helper).toContain('lockWaitRemainingMs -= Date.now() - lockAttemptStartedAt');
    expect(helper).toMatch(/contention === 'idempotency'/);
    expect(helper).toContain('idempotencyConflictRetries >= 1');
    expect(publicationService).toContain('loadPublicationByIdempotencyKey');
    expect(helper).not.toContain('const deadline = Date.now()');
    expect(helper).not.toContain('pg_advisory_lock(');
    expect(helper).not.toContain('client.reserve()');
  });

  test('retries only the active-publication unique conflict from a stale snapshot', () => {
    expect(isRetryableMyFplCaptureContention({ code: '40001' })).toBe(true);
    expect(
      isRetryableMyFplCaptureContention({
        code: '23505',
        constraint_name: 'my_fpl_snapshot_publications_active_key',
      }),
    ).toBe(true);
    expect(
      isRetryableMyFplCaptureContention({
        code: '23505',
        constraint_name: 'my_fpl_snapshot_publications_idempotency_key',
      }),
    ).toBe(true);
    expect(
      isRetryableMyFplCaptureContention({
        cause: {
          code: '23505',
          constraint: 'my_fpl_snapshot_publications_active_key',
        },
      }),
    ).toBe(true);
    expect(
      isRetryableMyFplCaptureContention({
        code: '23505',
        constraint_name: 'some_other_unique_constraint',
      }),
    ).toBe(false);
  });

  test('reuses only an identical provisional revision and reports coverage state', () => {
    const active: MyFplSnapshotPublication = {
      seasonId: 2026,
      eventId: 20,
      revision: 7,
      snapshotDate: '2026-08-23',
      sourceCheckedAt: new Date('2026-08-23T02:00:00.000Z'),
      publishedAt: new Date('2026-08-23T02:05:00.000Z'),
      kind: 'PROVISIONAL',
      expectedEntryCount: 10,
      readyEntryCount: 10,
      emptyEntryCount: 0,
      notApplicableEntryCount: 0,
      expectedTournamentCount: 1,
      readyTournamentCount: 1,
      contentSha256: 'a'.repeat(64),
      scoreSource: 'FPL_EVENT_LIVE',
      livePublicationId: '00000000-0000-4000-8000-000000000001',
      liveRevision: '8',
      algorithmVersion: 'live-points-v2-algorithm-1',
      sourceMinCheckedAt: new Date('2026-08-23T02:00:00.000Z'),
      sourceMaxCheckedAt: new Date('2026-08-23T02:05:00.000Z'),
      entryScopeSha256: 'c'.repeat(64),
      tournamentScopeSha256: 'd'.repeat(64),
    };
    expect(
      isMatchingProvisionalMyFplPublication(active, {
        kind: 'PROVISIONAL',
        snapshotDate: active.snapshotDate,
        contentSha256: active.contentSha256,
        scoreSource: active.scoreSource,
        livePublicationId: active.livePublicationId,
        liveRevision: active.liveRevision,
        algorithmVersion: active.algorithmVersion,
        sourceMinCheckedAt: active.sourceMinCheckedAt!.toISOString(),
        sourceMaxCheckedAt: active.sourceMaxCheckedAt!.toISOString(),
        entryScopeSha256: active.entryScopeSha256!,
        tournamentScopeSha256: active.tournamentScopeSha256!,
      }),
    ).toBe(true);
    expect(
      isMatchingProvisionalMyFplPublication(active, {
        kind: 'PROVISIONAL',
        snapshotDate: active.snapshotDate,
        contentSha256: 'b'.repeat(64),
        scoreSource: active.scoreSource,
        livePublicationId: active.livePublicationId,
        liveRevision: active.liveRevision,
        algorithmVersion: active.algorithmVersion,
        sourceMinCheckedAt: active.sourceMinCheckedAt!.toISOString(),
        sourceMaxCheckedAt: active.sourceMaxCheckedAt!.toISOString(),
        entryScopeSha256: active.entryScopeSha256!,
        tournamentScopeSha256: active.tournamentScopeSha256!,
      }),
    ).toBe(false);
    expect(
      isMatchingProvisionalMyFplPublication(active, {
        kind: 'FINAL',
        snapshotDate: active.snapshotDate,
        contentSha256: active.contentSha256,
        scoreSource: 'FPL_FINAL_RESULT',
        livePublicationId: null,
        liveRevision: null,
        algorithmVersion: null,
        sourceMinCheckedAt: active.sourceMinCheckedAt!.toISOString(),
        sourceMaxCheckedAt: active.sourceMaxCheckedAt!.toISOString(),
        entryScopeSha256: active.entryScopeSha256!,
        tournamentScopeSha256: active.tournamentScopeSha256!,
      }),
    ).toBe(false);
    expect(resolveMyFplSnapshotCoverageState(null, 0)).toBe('NO_PUBLICATION');
    expect(resolveMyFplSnapshotCoverageState('FINAL', 1)).toBe('IMMUTABLE_FINAL');
    expect(resolveMyFplSnapshotCoverageState('PROVISIONAL', 1)).toBe('CORRECTION_PENDING');
    expect(resolveMyFplSnapshotCoverageState('PROVISIONAL', 0)).toBe('COMPLETE');
  });

  test('requires Redis noop evidence to match every active publication field', () => {
    const publication: MyFplSnapshotPublication = {
      seasonId: 2026,
      eventId: 2,
      revision: 9,
      snapshotDate: '2026-08-25',
      sourceCheckedAt: new Date('2026-08-24T02:00:00.000Z'),
      publishedAt: new Date('2026-08-25T00:00:00.000Z'),
      kind: 'FINAL',
      expectedEntryCount: 2,
      readyEntryCount: 2,
      emptyEntryCount: 0,
      notApplicableEntryCount: 0,
      expectedTournamentCount: 1,
      readyTournamentCount: 1,
      contentSha256: 'a'.repeat(64),
      entryScopeSha256: 'b'.repeat(64),
      tournamentScopeSha256: 'c'.repeat(64),
      scoreSource: 'FPL_FINAL_RESULT',
      livePublicationId: null,
      liveRevision: null,
      algorithmVersion: null,
      sourceMinCheckedAt: new Date('2026-08-24T02:00:00.000Z'),
      sourceMaxCheckedAt: new Date('2026-08-24T02:05:00.000Z'),
    };
    const manifest: MyFplSnapshotRedisManifest = {
      dataset: 'fpl:my-fpl',
      seasonCode: '2627',
      eventId: 2,
      revision: 9,
      snapshotDate: publication.snapshotDate,
      sourceCheckedAt: publication.sourceCheckedAt.toISOString(),
      publishedAt: publication.publishedAt.toISOString(),
      kind: publication.kind,
      contentSha256: publication.contentSha256,
      expectedEntryCount: publication.expectedEntryCount,
      observedEntryCount: publication.readyEntryCount + publication.emptyEntryCount,
      expectedTournamentCount: publication.expectedTournamentCount,
      observedTournamentCount: publication.readyTournamentCount,
      entryScopeSha256: publication.entryScopeSha256!,
      tournamentScopeSha256: publication.tournamentScopeSha256!,
      scoreSource: publication.scoreSource,
      livePublicationId: publication.livePublicationId,
      liveRevision: publication.liveRevision,
      algorithmVersion: publication.algorithmVersion,
      sourceMinCheckedAt: publication.sourceMinCheckedAt!.toISOString(),
      sourceMaxCheckedAt: publication.sourceMaxCheckedAt!.toISOString(),
    };
    expect(isMyFplSnapshotRedisManifestForPublication(manifest, publication, '2627', 2)).toBe(true);
    expect(
      isMyFplSnapshotRedisManifestForPublication(
        { ...manifest, contentSha256: 'd'.repeat(64) },
        publication,
        '2627',
        2,
      ),
    ).toBe(false);
    expect(
      isMyFplSnapshotRedisManifestForPublication(
        { ...manifest, observedEntryCount: 1 },
        publication,
        '2627',
        2,
      ),
    ).toBe(false);
    expect(
      isMyFplSnapshotRedisManifestForPublication(
        { ...manifest, sourceCheckedAt: '2026-08-24T02:00:01.000Z' },
        publication,
        '2627',
        2,
      ),
    ).toBe(false);
  });

  test('fences FINAL readiness and capture on durable historical/player evidence', () => {
    expect(publicationService).toContain('fresh_points_count');
    expect(publicationService).toContain('history_ready_count');
    expect(publicationService).toContain('past_seasons_checked_at');
    expect(publicationService).toContain('stats.updated_at >= ${dataCheckedAt}::timestamptz');
    expect(publicationService).toContain(
      'final player stats are older than data_checked_at for event',
    );
    expect(publicationService).toContain(
      'points result is stale or inconsistent with the final entry result',
    );
  });

  test('does not cast a nullable tournament group enum through an invalid empty value', () => {
    expect(publicationService).toContain(String.raw`group_mode IS DISTINCT FROM 'points_races'`);
    expect(publicationService).not.toContain(String.raw`COALESCE(group_mode, '')`);
  });

  test('fails Redis delivery when the active pointer is not the captured publication', () => {
    expect(worker).toContain(
      'const activeRedisManifest = await getActiveMyFplSnapshotRedisManifest',
    );
    expect(worker).toContain(
      'My FPL snapshot Redis pointer does not match PostgreSQL publication revision',
    );
    expect(publicationService).toContain('season.season_code AS canonical_season_code');
    expect(publicationService).toContain(
      'myFplSnapshotRedisManifestKey(canonicalSeasonCode, currentPublication.eventId)',
    );
  });

  test('keeps the daily provisional freshness boundary deterministic', () => {
    expect(
      getMyFplSnapshotTimeliness('2026-08-31', 'PROVISIONAL', new Date('2026-09-01T03:59:59.000Z')),
    ).toBe('CURRENT');
    expect(
      getMyFplSnapshotTimeliness('2026-08-31', 'PROVISIONAL', new Date('2026-09-01T04:00:00.000Z')),
    ).toBe('STALE');
    expect(
      getMyFplSnapshotTimeliness('2026-08-31', 'FINAL', new Date('2026-09-05T00:00:00.000Z')),
    ).toBe('CURRENT');
    expect(getMyFplSnapshotTimeliness(null, null, new Date('2026-09-01T00:00:00.000Z'))).toBe(
      'STALE',
    );
  });

  test('checks the Redis outbox manifest against the locked PostgreSQL publication', () => {
    expect(publicationService).toContain('publication.entry_scope_sha256');
    expect(publicationService).toContain(
      'My FPL Redis manifest does not match the active PostgreSQL publication',
    );
    expect(publicationService).toContain('mapMyFplPublication(ownership[0])');
  });

  test('serializes tournament result and transfer writes', () => {
    const resultPhase = 'if (requiredResultEntryIds.length > 0)';
    const transferPhase = 'if (plan.requiredTransferEntryIds.length > 0)';
    expect(tournamentWorker).toContain('perEntryMutationScopes: true');
    const source = readFileSync('src/services/tournament-event-results.service.ts', 'utf8');
    expect(source).toContain(resultPhase);
    expect(source).toContain(transferPhase);
    expect(source.indexOf(resultPhase)).toBeLessThan(source.indexOf(transferPhase));
    expect(source).toContain('advisory-lock cycle');
  });

  test('keeps trend publication repeatable-read safe across savepoints', () => {
    const repeatableRead = 'repeatable read';
    expect(transaction).toContain(`options: { isolationLevel?: '${repeatableRead}' } = {}`);
    expect(transaction).toContain('client.begin(beginOptions, operation)');
    expect(trends).toContain(`isolationLevel: '${repeatableRead}'`);
    expect(trends).not.toContain('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    expect(tournamentWorker).not.toContain('TREND_PUBLICATION_JOB_NAMES');
  });

  test('waits through transient API port-proxy teardown before rejecting an unknown listener', () => {
    expect(deployStateMachine).toContain(
      'remove_exact_stopped_container api\n    remove_stale_api_run_containers\n    wait_for_port_3000_free',
    );
    expect(deployStateMachine).not.toContain(
      'remove_exact_stopped_container api\n    assert_port_3000_free',
    );
  });

  test('names Redis manifests by season and event', () => {
    expect(myFplSnapshotRedisManifestKey('2627', 1)).toBe('llm:data:fpl:my-fpl:2627:1:active');
    expect(() => myFplSnapshotRedisManifestKey('26', 1)).toThrow();
    expect(() => myFplSnapshotRedisManifestKey('2627', 0)).toThrow();
  });
});
