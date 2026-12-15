import * as tournamentJobs from '../../src/jobs/tournament-sync.jobs';
import * as priceChangeService from '../../src/services/price-change-predictions.service';
import { readFileSync } from 'node:fs';

import { describe, expect, mock, spyOn, test } from 'bun:test';

import {
  createSchedulerRegistry,
  officialH2HDefinition,
  myFplFinalizationPeriodKey,
  resolvePriceChangeWatchPlans,
  resolveEntryInfoSnapshotTargetEventId,
  selectLiveSnapshotEventIds,
  resolveLiveFinalizationCatchupPlans,
  resolvePostMatchResultPlans,
  playerPricesDefinition,
  schedulerQueueLaneOverride,
  understatDailyDefinition,
  type ScheduledJobDefinition,
} from '../../src/scheduler/job-registry';
import {
  isSchedulerDefinitionEnabled,
  orderSchedulerDefinitionsByEarliestDue,
  orderSchedulerDefinitionsForClaim,
  postMatchReservationWasPersisted,
  resolveSchedulerDefinition,
  schedulerDueProgress,
  schedulerExecutionLanes,
  schedulerPlanKey,
  schedulerPlanObservationCanBeRemembered,
  shouldRevisitSchedulerPlan,
  resumedLiveSnapshotPlan,
} from '../../src/scheduler/scheduler.service';
import { singleTransformedEventFixture } from '../fixtures/events.fixtures';
import { eventRepository } from '../../src/repositories/events';
import { fixtureRepository } from '../../src/repositories/fixtures';
import type { SchedulerObligation } from '../../src/repositories/scheduler-obligations';
import { mockFixture1 } from '../fixtures/fixtures.fixtures';
import { TEST_SEASON } from '../fixtures/seasons.fixtures';
import {
  LIVE_FINAL_RETENTION_POLICY_VERSION,
  LIVE_FINAL_RETENTION_RENEW_THRESHOLD_MS,
  liveFinalRetentionDueAt,
  liveFinalRetentionPeriodKey,
} from '../../src/domain/live-final-retention-policy';
import { finalDependencyRetryDelayMs } from '../../src/domain/data-contracts';
import { schedulerObligationAuthorityAt } from '../../src/repositories/scheduler-lanes';
import { playerStatsRepository } from '../../src/repositories/player-stats';
import * as dataSyncEnqueue from '../../src/jobs/data-sync-enqueue';

describe('standalone scheduler registry', () => {
  const registry = createSchedulerRegistry();

  test('does not initialize a future or absent current event', async () => {
    const publication = spyOn(playerStatsRepository, 'findPublication').mockResolvedValue(null);
    try {
      const definition = registry.find((item) => item.name === 'player-stats')!;
      for (const currentEventId of [undefined, 5]) {
        const plans = await definition.resolve({
          season: TEST_SEASON,
          now: new Date('2026-09-18T17:00:00.000Z'),
          currentEventId,
          events: [{ id: 5, deadlineTime: new Date('2026-09-18T17:30:00.000Z') }],
        });
        expect(plans).toHaveLength(1);
        expect(plans[0]?.eventId).toBeUndefined();
      }
      expect(publication).not.toHaveBeenCalled();
    } finally {
      publication.mockRestore();
    }
  });

  test('does not interpret a publication read failure as missing data', async () => {
    const publication = spyOn(playerStatsRepository, 'findPublication').mockRejectedValue(
      new Error('read unavailable'),
    );
    try {
      const definition = registry.find((item) => item.name === 'player-stats')!;
      await expect(
        definition.resolve({
          season: TEST_SEASON,
          now: new Date('2026-09-18T22:00:00.000Z'),
          currentEventId: 5,
          events: [{ id: 5, deadlineTime: new Date('2026-09-18T17:30:00.000Z') }],
        }),
      ).rejects.toThrow('read unavailable');
    } finally {
      publication.mockRestore();
    }
  });

  test('binds initialization enqueue to the planned event and durable generation', async () => {
    const enqueue = spyOn(dataSyncEnqueue, 'enqueuePlayerStatsSyncJob').mockRejectedValue(
      new Error('queue unavailable'),
    );
    try {
      const definition = registry.find((item) => item.name === 'player-stats')!;
      await expect(
        definition.enqueue({
          context: { season: TEST_SEASON, now: new Date(), events: [], currentEventId: 6 },
          plan: {
            scopeKey: '2627:event:5',
            periodKey: 'initial',
            eventId: 5,
            dueAt: new Date(),
            source: 'reconcile',
          },
          obligationId: 'test-obligation',
          generation: 2,
          freshnessWindowId: 12,
        }),
      ).rejects.toThrow('queue unavailable');
      expect(enqueue).toHaveBeenCalledWith(
        TEST_SEASON,
        'catchup',
        expect.objectContaining({
          eventId: 5,
          obligationId: 'test-obligation',
          obligationGeneration: 2,
          freshnessWindowId: 12,
          jobId: 'scheduler-test-obligation-g2',
        }),
      );
    } finally {
      enqueue.mockRestore();
    }
  });

  test('bootstraps missing current-event player stats before the next daily checkpoint', async () => {
    const publication = spyOn(playerStatsRepository, 'findPublication').mockResolvedValue(null);
    try {
      const definition = registry.find((item) => item.name === 'player-stats')!;
      const context = {
        season: TEST_SEASON,
        now: new Date('2026-09-18T22:00:00.000Z'),
        currentEventId: 5,
        events: [{ id: 5, deadlineTime: new Date('2026-09-18T17:30:00.000Z') }],
      };
      const plans = await definition.resolve(context);
      expect(plans).toContainEqual(expect.objectContaining({ periodKey: '20260918' }));
      expect(plans).toContainEqual(
        expect.objectContaining({
          scopeKey: `${TEST_SEASON.seasonCode}:event:5`,
          periodKey: 'initial',
          eventId: 5,
          dueAt: new Date('2026-09-18T17:30:00.000Z'),
        }),
      );
      expect(await definition.resolve(context)).toEqual(plans);
      publication.mockResolvedValue({
        seasonId: TEST_SEASON.seasonId,
        eventId: 5,
        revision: 12379,
        sourceCheckedAt: context.now,
        publishedAt: context.now,
        rowCount: 662,
        expectedRowCount: 662,
        contentSha256: 'a'.repeat(64),
        baselineVerifiedAt: null,
        createdAt: context.now,
        updatedAt: context.now,
      });
      const afterPublication = await definition.resolve(context);
      expect(afterPublication).toHaveLength(1);
      expect(afterPublication[0]?.periodKey).toBe('20260918');
    } finally {
      publication.mockRestore();
    }
  });

  test('includes the next deadline event for pre-deadline Match observations', () => {
    const now = new Date('2026-08-23T12:00:00.000Z');
    expect(
      selectLiveSnapshotEventIds({
        now,
        currentEventId: 3,
        events: [
          { id: 3, deadlineTime: new Date('2026-08-20T12:00:00.000Z') },
          { id: 4, deadlineTime: new Date('2026-08-30T12:00:00.000Z') },
          { id: 5, deadlineTime: new Date('2026-09-06T12:00:00.000Z') },
        ],
      }),
    ).toEqual([3, 4, 5]);
    expect(
      selectLiveSnapshotEventIds({
        now,
        events: [{ id: 4, deadlineTime: new Date('2026-08-30T12:00:00.000Z') }],
      }),
    ).toEqual([4]);
  });

  test('keeps picks and transfers on the same event-checkpoint window', () => {
    const picks = registry.find((definition) => definition.name === 'entry-picks');
    const transfers = registry.find((definition) => definition.name === 'entry-transfers');

    expect(picks).toMatchObject({
      catchUpPolicy: 'checkpoint',
      queueName: 'entry-sync',
      cadence: 'post-deadline window',
    });
    expect(transfers).toMatchObject({
      catchUpPolicy: 'checkpoint',
      queueName: 'entry-sync',
      cadence: 'post-deadline window',
    });
    expect(picks?.successPredicate).toContain('entry picks checkpoint');
    expect(transfers?.successPredicate).toContain('entry transfers checkpoint');
  });

  test('reserves historical picks catch-up before the Redis bootstrap projection exists', async () => {
    const picks = registry.find((definition) => definition.name === 'entry-picks');
    const plans = await picks!.resolve({
      season: TEST_SEASON,
      now: new Date('2026-08-23T13:00:00.000Z'),
      events: [
        {
          id: 1,
          deadlineTime: new Date('2026-08-23T12:00:00.000Z'),
          finished: false,
          dataChecked: false,
        },
      ],
    });

    expect(plans).toHaveLength(1);
    expect(plans[0]).toMatchObject({
      eventId: 1,
      source: 'catchup',
      scopeKey: `${TEST_SEASON.seasonCode}:event:1`,
    });
  });

  test('runs one distributed daily retention plan for every finalized current-season event', async () => {
    const retention = registry.find((definition) => definition.name === 'live-final-retention');
    expect(retention).toMatchObject({
      cadence: 'daily per finalized current-season event',
      catchUpPolicy: 'latest-authoritative',
      criticality: 'critical',
      queueName: 'live-data',
      executionLanes: ['queue:live-data'],
    });
    expect(retention?.successPredicate).toContain('above seven days');

    const now = new Date('2026-08-23T12:00:00.000Z');
    const finalized = await retention!.resolve({
      season: TEST_SEASON,
      now,
      currentEventId: 12,
      events: [
        {
          id: 11,
          deadlineTime: new Date('2026-08-13T12:00:00.000Z'),
          finished: true,
          dataChecked: true,
          dataCheckedAt: new Date('2026-08-14T12:00:00.000Z'),
        },
        {
          id: 12,
          deadlineTime: new Date('2026-08-20T12:00:00.000Z'),
          finished: true,
          dataChecked: true,
          dataCheckedAt: new Date('2026-08-21T12:00:00.000Z'),
        },
        {
          id: 13,
          deadlineTime: new Date('2026-08-27T12:00:00.000Z'),
          finished: false,
          dataChecked: false,
          dataCheckedAt: null,
        },
      ],
    });
    expect(finalized).toHaveLength(2);
    expect(finalized[1]).toMatchObject({
      scopeKey: `${TEST_SEASON.seasonCode}:event:12`,
      eventId: 12,
      source: 'reconcile',
      evidence: {
        retentionOnly: true,
        retentionPolicyVersion: LIVE_FINAL_RETENTION_POLICY_VERSION,
        renewThresholdMs: LIVE_FINAL_RETENTION_RENEW_THRESHOLD_MS,
      },
    });
    const event12DueAt = liveFinalRetentionDueAt({
      eventId: 12,
      dataCheckedAt: new Date('2026-08-21T12:00:00.000Z'),
      now,
    });
    expect(finalized[1]?.dueAt).toEqual(event12DueAt);
    expect(finalized[1]?.periodKey).toBe(liveFinalRetentionPeriodKey(12, event12DueAt));
    expect(finalized[0]?.dueAt.getUTCHours()).toBe(10);
    expect(finalized[1]?.dueAt.getUTCHours()).toBe(11);

    const repeated = await retention!.resolve({
      season: TEST_SEASON,
      now: new Date(now.getTime() + 30 * 60_000),
      currentEventId: 12,
      events: [
        {
          id: 12,
          deadlineTime: null,
          finished: true,
          dataChecked: true,
          dataCheckedAt: new Date('2026-08-21T12:00:00.000Z'),
        },
      ],
    });
    expect(repeated[0]?.periodKey).toBe(finalized[1]?.periodKey);

    const nonFinal = await retention!.resolve({
      season: TEST_SEASON,
      now,
      currentEventId: 12,
      events: [
        {
          id: 12,
          deadlineTime: null,
          finished: true,
          dataChecked: false,
          dataCheckedAt: new Date('2026-08-21T12:00:00.000Z'),
        },
      ],
    });
    expect(nonFinal).toEqual([]);

    const rotated = await retention!.resolve({
      season: TEST_SEASON,
      now,
      currentEventId: 13,
      events: [
        {
          id: 12,
          deadlineTime: null,
          finished: true,
          dataChecked: true,
          dataCheckedAt: new Date('2026-08-21T12:00:00.000Z'),
        },
      ],
    });
    expect(rotated).toHaveLength(1);
    expect(rotated[0]?.scopeKey).toBe(`${TEST_SEASON.seasonCode}:event:12`);
  });

  test('declares semantic recovery finalizers for durable scheduler chains', () => {
    const modes = new Map(
      registry.map((definition) => [definition.name, definition.recoveryCompletionMode]),
    );
    for (const jobName of ['entry-info', 'entry-picks', 'entry-transfers', 'entry-results']) {
      expect(modes.get(jobName)).toBe('entry-scan-finalizer');
    }
    expect(modes.get('tournament-event-results')).toBe('tournament-cascade-finalizer');
    expect(modes.get('understat-team-incremental')).toBe('understat-finalizer');
    expect(modes.get('understat-player-incremental')).toBe('understat-finalizer');
    expect(modes.get('core-snapshot')).toBeUndefined();
  });

  test('serializes post-match stages and lets My FPL reserve every child queue lane', () => {
    const byName = new Map(registry.map((definition) => [definition.name, definition]));
    expect(byName.get('my-fpl-finalization')?.queueName).toBe('my-fpl-orchestration');
    expect(schedulerExecutionLanes(byName.get('entry-results')!)).toEqual([
      'post-match-results',
      'queue:entry-sync',
    ]);
    expect(schedulerExecutionLanes(byName.get('my-fpl-snapshot')!)).toEqual([
      'post-match-results',
      'queue:data-sync',
      'queue:entry-sync',
      'queue:league-sync',
      'queue:tournament-sync',
    ]);
    expect(schedulerExecutionLanes(byName.get('my-fpl-finalization')!)).toEqual([
      'my-fpl-orchestration',
    ]);
    expect(schedulerExecutionLanes(byName.get('entry-picks')!)).toEqual(['queue:entry-sync']);

    const postMatchOrder = orderSchedulerDefinitionsForClaim(registry)
      .filter((definition) => definition.executionLanes?.includes('post-match-results'))
      .map((definition) => definition.name);
    expect(postMatchOrder).toEqual([
      'live-finalization',
      'entry-results',
      'tournament-event-results',
      'league-event-results',
      'my-fpl-snapshot',
    ]);
  });

  test('uses one stable identity for one My FPL scope generation', () => {
    const base = {
      eventId: 2,
      dataCheckedAt: '2026-09-01T13:06:20.040Z',
      scopeFence: 'entries-tournaments-na0',
    };
    expect(myFplFinalizationPeriodKey(base)).toBe(
      'final-2-2026-09-01T13:06:20.040Z-entries-tournaments-na0',
    );
    expect(myFplFinalizationPeriodKey(base)).toBe(
      'final-2-2026-09-01T13:06:20.040Z-entries-tournaments-na0',
    );
  });

  test('orders claims by dispatch deadline, criticality, priority and stable name', () => {
    const definitions: ScheduledJobDefinition[] = [
      {
        name: 'market-daily',
        cadence: 'test-only',
        timezone: 'UTC',
        catchUpPolicy: 'none',
        criticality: 'critical',
        queueName: 'data-sync',
        successPredicate: 'test',
        resolve: async () => [],
        enqueue: async () => undefined,
      },
      {
        name: 'tournament-official-h2h-live',
        cadence: 'test-only',
        timezone: 'UTC',
        catchUpPolicy: 'none',
        criticality: 'critical',
        queueName: 'official-h2h-live',
        successPredicate: 'test',
        resolve: async () => [],
        enqueue: async () => undefined,
      },
      {
        name: 'normal-a',
        cadence: 'test-only',
        timezone: 'UTC',
        catchUpPolicy: 'none',
        criticality: 'normal',
        queueName: 'test-only',
        successPredicate: 'test',
        resolve: async () => [],
        enqueue: async () => undefined,
      },
      {
        name: 'critical-b',
        cadence: 'test-only',
        timezone: 'UTC',
        catchUpPolicy: 'none',
        criticality: 'critical',
        queueName: 'test-only',
        successPredicate: 'test',
        resolve: async () => [],
        enqueue: async () => undefined,
      },
      {
        name: 'critical-a',
        cadence: 'test-only',
        timezone: 'UTC',
        catchUpPolicy: 'none',
        criticality: 'critical',
        queueName: 'test-only',
        claimPriority: 10,
        successPredicate: 'test',
        resolve: async () => [],
        enqueue: async () => undefined,
      },
      {
        name: 'deadline-late',
        cadence: 'test-only',
        timezone: 'UTC',
        catchUpPolicy: 'none',
        criticality: 'critical',
        queueName: 'test-only',
        successPredicate: 'test',
        resolve: async () => [],
        enqueue: async () => undefined,
      },
    ];
    const deadlineOrdered = orderSchedulerDefinitionsByEarliestDue(definitions.slice(0, 2), [
      // H2H is due one second later, but its 15-second dispatch budget makes
      // its actual deadline much earlier than market's 10-minute budget.
      { jobName: 'market-daily', earliestDueAt: new Date('2026-08-23T00:00:00.000Z') },
      {
        jobName: 'tournament-official-h2h-live',
        earliestDueAt: new Date('2026-08-23T00:00:01.000Z'),
      },
    ]);
    expect(deadlineOrdered.map((definition) => definition.name)).toEqual([
      'tournament-official-h2h-live',
      'market-daily',
    ]);

    const retryDeadlineOrdered = orderSchedulerDefinitionsByEarliestDue(definitions.slice(0, 2), [
      {
        jobName: 'market-daily',
        // A retry moved mutable due_at past the newer H2H bucket. The
        // immutable schedule must still determine its dispatch deadline.
        earliestDueAt: new Date('2026-08-23T00:20:00.000Z'),
        earliestScheduledDueAt: new Date('2026-08-23T00:00:00.000Z'),
      },
      {
        jobName: 'tournament-official-h2h-live',
        earliestDueAt: new Date('2026-08-23T00:10:00.000Z'),
        earliestScheduledDueAt: new Date('2026-08-23T00:10:00.000Z'),
      },
    ]);
    expect(retryDeadlineOrdered.map((definition) => definition.name)).toEqual([
      'market-daily',
      'tournament-official-h2h-live',
    ]);

    const ordered = orderSchedulerDefinitionsByEarliestDue(definitions.slice(2), [
      // Unknown test definitions have a zero dispatch budget. The equal
      // deadline is resolved by criticality, priority, then stable name.
      { jobName: 'deadline-late', earliestDueAt: new Date('2026-08-23T00:00:01.000Z') },
      { jobName: 'critical-b', earliestDueAt: new Date('2026-08-23T00:00:00.000Z') },
      { jobName: 'normal-a', earliestDueAt: new Date('2026-08-23T00:00:00.000Z') },
      { jobName: 'critical-a', earliestDueAt: new Date('2026-08-23T00:00:00.000Z') },
    ]);
    expect(ordered.map((definition) => definition.name)).toEqual([
      'critical-a',
      'critical-b',
      'normal-a',
      'deadline-late',
    ]);
  });

  test('recomputes due progress from the post-pass candidate set', () => {
    const dueAt = new Date('2026-08-23T00:00:00.000Z');
    const progress = schedulerDueProgress(
      registry,
      [
        { jobName: 'tournament-official-h2h-live', earliestDueAt: dueAt },
        {
          jobName: 'tournament-official-h2h-live',
          earliestDueAt: new Date('2026-08-23T00:00:02.000Z'),
          earliestScheduledDueAt: dueAt,
        },
      ],
      new Date('2026-08-23T00:00:16.000Z'),
    );

    expect(progress).toEqual({
      dueCount: 1,
      lateCount: 1,
      oldestUnfinishedDueAt: dueAt,
    });
    expect(schedulerDueProgress(registry, [], new Date('2026-08-23T00:00:16.000Z'))).toEqual({
      dueCount: 0,
      lateCount: 0,
      oldestUnfinishedDueAt: null,
    });
  });

  test('routes My FPL finalization status and admission to its dedicated lane', () => {
    expect(schedulerQueueLaneOverride('my-fpl-finalization')).toBe('my-fpl-orchestration');
    expect(schedulerQueueLaneOverride('my-fpl-snapshot')).toBeUndefined();
  });

  test('keeps My FPL outbox period identities distinct for governance repair routing', async () => {
    const outbox = registry.find((definition) => definition.name === 'my-fpl-snapshot-outbox');
    expect(outbox).toBeDefined();
    const plans = await outbox!.resolve({
      season: TEST_SEASON,
      now: new Date('2026-08-23T00:07:00.000Z'),
      events: [],
    });
    expect(plans).toHaveLength(1);
    expect(plans[0]?.periodKey).toMatch(/^outbox-\d+$/);
  });

  test('schedules price changes as a critical five-minute latest-authoritative job', async () => {
    const priceChanges = registry.find(
      (definition) => definition.name === 'price-change-predictions',
    );
    expect(priceChanges).toMatchObject({
      cadence: 'every five minutes at UTC minute 01/06/11...',
      timezone: 'UTC',
      catchUpPolicy: 'latest-authoritative',
      criticality: 'critical',
      queueName: 'fpl-critical-sync',
      manualTrigger: true,
    });
    expect(priceChanges?.executionPolicy).toMatchObject({
      kind: 'single-flight-latest',
      maxTargetsPerDispatch: 2,
    });
    const plans = await priceChanges!.resolve({
      season: TEST_SEASON,
      now: new Date('2026-08-23T00:07:00.000Z'),
      events: [],
    });
    expect(plans).toHaveLength(1);
    expect(plans[0]).toMatchObject({
      scopeKey: TEST_SEASON.seasonCode,
      dueAt: new Date('2026-08-23T00:06:00.000Z'),
      source: 'catchup',
      evidence: { cadence: 'five-minute', offsetMs: 60_000 },
    });
  });

  test('resumes the same settled bucket once per newer active target', () => {
    const scopeKey = 'test:event:3';
    const at = Date.parse('2026-12-14T22:00:22Z');
    const now = at + 150_000;
    const plan = {
      eventId: 3,
      scopeKey,
      source: 'reconcile' as const,
      periodKey: 'live-3-GW_REVIEW-3600000-1-live',
      dueAt: new Date(at - 22_000),
      evidence: {
        lifecycleState: 'GW_REVIEW',
        decisionObservedAtMs: now,
        expectedNextCheckAt: new Date(now + 3_600_000).toISOString(),
        picksGateRequired: true,
      },
    };
    const prior = {
      ...plan,
      jobName: 'live-snapshot',
      obligationId: 'review',
      cadence: 'hourly',
      timezone: 'UTC',
      generation: 1,
      attempts: 1,
      bullJobId: null,
      runId: null,
      completedAt: new Date(at + 20_000),
      leaseOwner: null,
      leaseExpiresAt: null,
      status: 'succeeded',
      evidence: { decisionObservedAtMs: at },
    } satisfies SchedulerObligation;
    const live = {
      ...prior,
      periodKey: 'live-3-LIVE_ACTIVE-30000-2-live',
      obligationId: 'live',
      evidence: { decisionObservedAtMs: now - 30_000 },
    };
    const resumed = resumedLiveSnapshotPlan(plan, prior, live)!;
    expect(resumed.periodKey).toBe(plan.periodKey + '-resume-live');
    expect(resumed.dueAt).toEqual(new Date(now));
    expect(resumed.evidence).toEqual(plan.evidence);
    expect(resumedLiveSnapshotPlan(plan, prior, live)?.periodKey).toBe(resumed.periodKey);
    expect(
      resumedLiveSnapshotPlan(resumed, { ...prior, periodKey: resumed.periodKey }, live),
    ).toBeNull();
    expect(
      resumedLiveSnapshotPlan(plan, prior, { ...live, periodKey: resumed.periodKey }),
    ).toBeNull();
    expect(resumedLiveSnapshotPlan(plan, prior, prior)).toBeNull();
    expect(resumedLiveSnapshotPlan(plan, { ...prior, status: 'pending' }, live)).toBeNull();
    expect(resumedLiveSnapshotPlan(plan, prior, { ...live, scopeKey: 'test:event:4' })).toBeNull();
    for (const decisionObservedAtMs of [at - 1, at, now, now + 1]) {
      expect(
        resumedLiveSnapshotPlan(plan, prior, { ...live, evidence: { decisionObservedAtMs } }),
      ).toBeNull();
    }
  });

  test('skips duplicate provisional cascade while retaining final post-match work', async () => {
    const coordinator = registry.find(
      (definition) => definition.name === 'post-match-consolidation',
    )!;
    const context = {
      season: TEST_SEASON,
      currentEventId: 1,
      events: [],
      now: new Date('2025-08-16T00:00:22Z'),
    };
    const event = spyOn(eventRepository, 'findById').mockResolvedValue(
      singleTransformedEventFixture,
    );
    const fixtures = spyOn(fixtureRepository, 'findAll').mockResolvedValue([mockFixture1]);
    try {
      expect(await coordinator.resolve({ ...context })).toEqual([]);
      event.mockResolvedValue({
        ...singleTransformedEventFixture,
        finished: true,
        dataChecked: true,
        dataCheckedAt: new Date('2025-08-15T23:00:00Z'),
      });
      const final = await coordinator.resolve({ ...context });
      expect(final).toHaveLength(1);
      expect(final[0]?.evidence?.resultSlot).toMatch(/^final-/);
      event.mockResolvedValue({
        ...singleTransformedEventFixture,
        finished: true,
        dataChecked: true,
      });
      expect(await coordinator.resolve({ ...context })).toHaveLength(1);
    } finally {
      fixtures.mockRestore();
      event.mockRestore();
    }
  });

  test('orders live snapshot targets by the observed scheduler decision time', () => {
    const obligation = {
      jobName: 'live-snapshot',
      dueAt: new Date('2026-08-23T00:00:00.000Z'),
      evidence: {
        scheduledDueAtMs: Date.parse('2026-08-23T00:00:00.000Z'),
        decisionObservedAtMs: Date.parse('2026-08-23T00:04:59.000Z'),
      },
    } as never;
    expect(schedulerObligationAuthorityAt(obligation)).toEqual(
      new Date('2026-08-23T00:04:59.000Z'),
    );
  });

  test('uses an independent bounded FINAL dependency backoff sequence', () => {
    expect([0, 1, 2, 3, 4].map(finalDependencyRetryDelayMs)).toEqual([
      60_000, 180_000, 600_000, 900_000, 900_000,
    ]);
  });

  test('declares live snapshots as one latest-authoritative lane', () => {
    const live = registry.find((definition) => definition.name === 'live-snapshot');
    expect(live?.executionPolicy).toMatchObject({
      kind: 'single-flight-latest',
    });
    expect(
      live?.executionPolicy?.laneKey({
        context: { season: TEST_SEASON, now: new Date(), events: [] },
        plan: {
          scopeKey: `${TEST_SEASON.seasonCode}:event:3`,
          periodKey: 'live-3',
          dueAt: new Date(),
          source: 'reconcile',
        },
      }),
    ).toBe(`live-snapshot-${TEST_SEASON.seasonCode}:event:3`);
  });

  test('opens the dedicated price-change watcher five minutes before deadline', () => {
    const deadline = new Date('2026-08-23T07:00:00.000Z');
    const plans = resolvePriceChangeWatchPlans({
      now: new Date('2026-08-23T06:55:00.000Z'),
      seasonCode: TEST_SEASON.seasonCode,
      deadlineCandidates: [deadline.toISOString()],
    });

    expect(registry.find((definition) => definition.name === 'price-change-watch')).toMatchObject({
      cadence: 'deadline window (5 minutes before each official price-change deadline)',
      queueName: 'fpl-price-watch',
      criticality: 'critical',
    });
    expect(plans).toEqual([
      {
        scopeKey: TEST_SEASON.seasonCode,
        periodKey: `price-change-watch-${deadline.getTime()}`,
        dueAt: new Date('2026-08-23T06:55:00.000Z'),
        source: 'catchup',
        evidence: {
          deadlineAt: deadline.toISOString(),
          leadMs: 5 * 60_000,
          watchWindowMs: 5 * 60_000,
        },
      },
    ]);
  });

  test('discovers price-watch plans through context only and skips failed discovery', async () => {
    const now = new Date('2026-08-23T06:55:00.000Z');
    const deadline = '2026-08-23T07:00:00.000Z';
    const context = { season: TEST_SEASON, now, events: [] };
    const enabled = process.env.PRICE_CHANGE_HOT_WATCH_ENABLED;
    process.env.PRICE_CHANGE_HOT_WATCH_ENABLED = 'true';
    const read = spyOn(priceChangeService, 'getPriceChangeWatchDeadlines').mockResolvedValue({
      status: 'READY',
      nextDeadlines: [deadline],
    });
    const fullBoard = spyOn(priceChangeService, 'getPriceChangePredictions').mockImplementation(
      async () => {
        throw new Error('Full board must not be used for scheduler discovery');
      },
    );
    try {
      const definition = createSchedulerRegistry().find(
        (item) => item.name === 'price-change-watch',
      )!;
      expect(await definition.resolve(context)).toEqual(
        resolvePriceChangeWatchPlans({
          now,
          seasonCode: TEST_SEASON.seasonCode,
          deadlineCandidates: [deadline],
        }),
      );
      expect(read).toHaveBeenCalledWith(TEST_SEASON, now);
      expect(fullBoard).not.toHaveBeenCalled();
      read.mockRejectedValueOnce(new Error('database deadline exceeded'));
      expect(await definition.resolve(context)).toEqual([]);
      read.mockResolvedValueOnce(null);
      expect(await definition.resolve(context)).toEqual([]);
    } finally {
      read.mockRestore();
      fullBoard.mockRestore();
      if (enabled === undefined) delete process.env.PRICE_CHANGE_HOT_WATCH_ENABLED;
      else process.env.PRICE_CHANGE_HOT_WATCH_ENABLED = enabled;
    }
  });

  test('treats definitions without an enablement hook as always enabled', () => {
    const priceChanges = registry.find(
      (definition) => definition.name === 'price-change-predictions',
    );
    expect(priceChanges?.isEnabled).toBeUndefined();
    expect(isSchedulerDefinitionEnabled(priceChanges!)).toBe(true);
    expect(isSchedulerDefinitionEnabled({ isEnabled: () => false })).toBe(false);
  });

  test('registers maintenance work on the queue-owned scheduler', () => {
    const maintenance = registry.filter((definition) => definition.queueName === 'maintenance');
    expect(maintenance.map((definition) => definition.name)).toEqual(
      expect.arrayContaining([
        'player-market-freshness-watchdog',
        'player-season-summary-repair',
        'tournament-trends-repair',
        'bug-report-cleanup',
        'bug-report-screenshot-retention',
        'client-signal-retention',
        'launch-monitor',
        'post-match-consolidation',
      ]),
    );
    expect(registry.find((definition) => definition.name === 'content-acquisition')).toMatchObject({
      manualTrigger: false,
      queueName: 'content-*',
    });
  });

  test('pins Public Trends obligations and freshness windows to the current event', async () => {
    const trends = registry.find((definition) => definition.name === 'tournament-trends-repair');
    const plans = await trends!.resolve({
      season: TEST_SEASON,
      now: new Date('2026-08-23T12:03:00.000Z'),
      currentEventId: 3,
      events: [],
    });

    expect(plans).toEqual([
      expect.objectContaining({
        scopeKey: TEST_SEASON.seasonCode,
        eventId: 3,
        source: 'catchup',
      }),
    ]);
  });

  test('schedules Understat lanes at staggered UTC+8 incremental checkpoints', async () => {
    const enqueue = mock(async (_input: { seasonCode?: string }) => ({
      id: 'understat-job',
      data: { runId: 'understat-run' },
    }));
    const definition = understatDailyDefinition(
      {
        name: 'understat-team-incremental-test',
        hour: 11,
        minute: 15,
        queueName: 'understat-team-sync',
        successPredicate: 'finalizer',
        enqueue: enqueue as never,
      },
      () => true,
      () => '2526',
    );
    const disabled = understatDailyDefinition(
      {
        name: 'understat-team-incremental-disabled-test',
        hour: 11,
        minute: 15,
        queueName: 'understat-team-sync',
        successPredicate: 'finalizer',
        enqueue: enqueue as never,
      },
      () => false,
    );
    const before = await disabled.resolve({
      season: TEST_SEASON,
      now: new Date('2026-08-23T02:00:00.000Z'),
      events: [],
    });
    expect(before).toEqual([]);
    const plans = await definition.resolve({
      season: TEST_SEASON,
      now: new Date('2026-08-23T04:00:00.000Z'),
      events: [],
    });
    expect(plans).toEqual([
      expect.objectContaining({
        scopeKey: '2526',
        periodKey: '20260823',
        dueAt: new Date('2026-08-23T03:15:00.000Z'),
        source: 'catchup',
      }),
    ]);
    await definition.enqueue({
      context: {
        season: TEST_SEASON,
        now: new Date('2026-08-23T04:00:00.000Z'),
        events: [],
      },
      plan: plans[0]!,
      obligationId: 'understat-obligation',
      generation: 2,
    });
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue.mock.calls[0]?.[0]).toMatchObject({ seasonCode: '2526' });
    expect(definition).toMatchObject({ manualTrigger: false });
    expect(disabled).toMatchObject({ manualTrigger: false });
  });

  test('does not claim downstream completion for the post-match coordinator', () => {
    const coordinator = registry.find(
      (definition) => definition.name === 'post-match-consolidation',
    );
    expect(coordinator?.successPredicate).toContain('enqueues downstream checkpoint jobs');
    expect(coordinator?.successPredicate).not.toContain('checkpoints advance');
  });

  test('isolates one resolver failure so unrelated definitions can continue', async () => {
    const expectedError = new Error('source-specific read unavailable');
    const definition: ScheduledJobDefinition = {
      name: 'controlled-failure',
      cadence: 'test-only',
      timezone: 'UTC',
      catchUpPolicy: 'none',
      criticality: 'normal',
      queueName: 'test-only',
      successPredicate: 'never reached',
      resolve: async () => {
        throw expectedError;
      },
      enqueue: async () => undefined,
    };
    const resolution = await resolveSchedulerDefinition(definition, {
      season: TEST_SEASON,
      now: new Date('2026-08-23T01:00:00.000Z'),
      events: [],
    });

    expect(resolution).toEqual({ ok: false, error: expectedError });
    const schedulerSource = readFileSync('src/scheduler.ts', 'utf8');
    expect(schedulerSource).toContain('runIndependentSchedulerStage');
    expect(schedulerSource).toContain('obligation-registry');
  });

  test('does not await a hung single-flight resolver after its pass budget expires', async () => {
    let release: ((plans: readonly never[]) => void) | undefined;
    let calls = 0;
    const pending = new Promise<readonly never[]>((resolve) => {
      release = resolve;
    });
    const definition: ScheduledJobDefinition = {
      name: 'hung-resolution',
      cadence: 'test-only',
      timezone: 'UTC',
      catchUpPolicy: 'none',
      criticality: 'normal',
      queueName: 'test-only',
      successPredicate: 'never reached',
      resolve: async () => {
        calls += 1;
        return pending;
      },
      enqueue: async () => undefined,
    };
    const context = {
      season: TEST_SEASON,
      now: new Date('2026-08-23T01:00:00.000Z'),
      events: [],
    };

    const first = await Promise.race([
      resolveSchedulerDefinition(definition, context, { timeoutMs: 10 }),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 250)),
    ]);
    expect(first).not.toBeNull();
    expect(first && 'ok' in first && first.ok).toBe(false);

    const second = await resolveSchedulerDefinition(definition, context, { timeoutMs: 10 });
    expect(second).toMatchObject({ ok: false });
    // The second pass reuses the still-running operation instead of starting
    // a duplicate provider/DB request.
    expect(calls).toBe(1);

    release?.([]);
  });

  test('reuses a hung resolver across scheduler contexts with unchanged inputs', async () => {
    let release: ((plans: readonly never[]) => void) | undefined;
    let calls = 0;
    const pending = new Promise<readonly never[]>((resolve) => {
      release = resolve;
    });
    const definition: ScheduledJobDefinition = {
      name: 'context-bound-resolution',
      cadence: 'test-only',
      timezone: 'UTC',
      catchUpPolicy: 'none',
      criticality: 'normal',
      queueName: 'test-only',
      successPredicate: 'never reached',
      resolve: async () => {
        calls += 1;
        return pending;
      },
      enqueue: async () => undefined,
    };
    const firstContext = {
      season: TEST_SEASON,
      now: new Date('2026-08-23T01:00:00.000Z'),
      events: [],
    };
    const secondContext = {
      ...firstContext,
      now: new Date('2026-08-23T01:00:30.000Z'),
    };

    await resolveSchedulerDefinition(definition, firstContext, { timeoutMs: 10 });
    await resolveSchedulerDefinition(definition, secondContext, { timeoutMs: 10 });

    // A new scheduler pass has a new object and clock, but unchanged season
    // and event inputs must still reuse the in-flight provider/DB operation.
    expect(calls).toBe(1);
    release?.([]);
  });

  test('invalidates a hung resolver when scheduler inputs change', async () => {
    let release: ((plans: readonly never[]) => void) | undefined;
    let calls = 0;
    const pending = new Promise<readonly never[]>((resolve) => {
      release = resolve;
    });
    const definition: ScheduledJobDefinition = {
      name: 'input-bound-resolution',
      cadence: 'test-only',
      timezone: 'UTC',
      catchUpPolicy: 'none',
      criticality: 'normal',
      queueName: 'test-only',
      successPredicate: 'never reached',
      resolve: async () => {
        calls += 1;
        return pending;
      },
      enqueue: async () => undefined,
    };
    const firstContext = {
      season: TEST_SEASON,
      now: new Date('2026-08-23T01:00:00.000Z'),
      currentEventId: 1,
      events: [],
    };
    const secondContext = {
      ...firstContext,
      now: new Date('2026-08-23T01:00:30.000Z'),
      currentEventId: 2,
    };

    await resolveSchedulerDefinition(definition, firstContext, { timeoutMs: 10 });
    await resolveSchedulerDefinition(definition, secondContext, { timeoutMs: 10 });

    expect(calls).toBe(2);
    release?.([]);
  });

  test('keeps optional price-watch planning provider-free', () => {
    const schedulerSource = readFileSync('src/scheduler/job-registry.ts', 'utf8');
    expect(schedulerSource).not.toMatch(/from ['"]\.\.\/clients\/fpl['"]/);
    expect(schedulerSource).not.toContain('fplClient.getBootstrap');
  });

  test('does not schedule official H2H during live match windows', async () => {
    const event = {
      id: 1,
      name: 'GW1',
      deadlineTime: '2026-08-23T12:00:00.000Z',
      averageEntryScore: null,
      finished: false,
      dataChecked: false,
      highestScoringEntry: null,
      deadlineTimeEpoch: null,
      deadlineTimeGameOffset: null,
      highestScore: null,
      isPrevious: false,
      isCurrent: true,
      isNext: false,
      cupLeagueCreate: false,
      h2hKoMatchesCreated: false,
      chipPlays: null,
      mostSelected: null,
      mostTransferredIn: null,
      topElement: null,
      topElementInfo: null,
      transfersMade: null,
      mostCaptained: null,
      mostViceCaptained: null,
      createdAt: null,
      updatedAt: null,
      dataCheckedAt: null,
    };
    const fixtures = [
      {
        id: 101,
        code: 101,
        event: 1,
        finished: false,
        finishedProvisional: false,
        kickoffTime: new Date('2026-08-23T18:00:00.000Z'),
        minutes: 30,
        provisionalStartTime: false,
        started: true,
        teamA: 1,
        teamAScore: 0,
        teamH: 2,
        teamHScore: 0,
        stats: [],
        teamHDifficulty: null,
        teamADifficulty: null,
        pulseId: 101,
        createdAt: null,
        updatedAt: null,
      },
    ];
    const officialJobPending = false;
    const hasPending = mock(async () => officialJobPending);
    const enqueue = mock(async (..._args: unknown[]) => ({
      id: 'official-job',
      data: { runId: 'official-run' },
    }));
    const definition = officialH2HDefinition({
      findEvent: async () => event,
      findFixtures: async () => fixtures,
      hasPending,
      enqueue: enqueue as never,
    });
    const context = {
      season: TEST_SEASON,
      currentEventId: 1,
      now: new Date('2026-08-23T18:30:42.000Z'),
      events: [{ id: 1, deadlineTime: new Date('2026-08-23T12:00:00.000Z') }],
    };

    expect(definition).toMatchObject({
      name: 'tournament-official-h2h-live',
      catchUpPolicy: 'latest-authoritative',
      queueName: 'tournament-sync',
      manualTrigger: false,
    });
    const plans = await definition.resolve(context);
    expect(plans).toEqual([]);
    expect(enqueue).not.toHaveBeenCalled();
    expect(hasPending).not.toHaveBeenCalled();
  });

  test('resolves one explicit official H2H refresh after event finalization', async () => {
    const definition = officialH2HDefinition();
    const plans = await definition.resolve({
      season: TEST_SEASON,
      currentEventId: 1,
      now: new Date('2026-08-24T00:00:00.000Z'),
      events: [
        {
          id: 1,
          deadlineTime: new Date('2026-08-23T12:00:00.000Z'),
          finished: true,
          dataChecked: true,
          dataCheckedAt: new Date('2026-08-23T19:00:00.000Z'),
        },
        {
          id: 2,
          deadlineTime: new Date('2026-08-23T13:00:00.000Z'),
          finished: true,
          dataChecked: true,
          dataCheckedAt: null,
        },
      ],
    });

    expect(plans).toMatchObject([
      {
        eventId: 1,
        source: 'reconcile',
        evidence: {
          lifecycleState: 'FINALIZED',
          trigger: 'event-data-checked',
          freshAfter: '2026-08-23T19:00:00.000Z',
        },
      },
    ]);
  });

  test('does not schedule final official H2H without dataCheckedAt', async () => {
    const definition = officialH2HDefinition();
    const plans = await definition.resolve({
      season: TEST_SEASON,
      currentEventId: 2,
      now: new Date('2026-08-24T00:00:00.000Z'),
      events: [
        {
          id: 2,
          deadlineTime: new Date('2026-08-23T12:00:00.000Z'),
          finished: true,
          dataChecked: true,
          dataCheckedAt: null,
        },
      ],
    });

    expect(plans).toEqual([]);
  });

  test('catches up an hourly maintenance bucket after its scheduled minute', async () => {
    const summary = registry.find(
      (definition) => definition.name === 'player-season-summary-repair',
    );
    const plans = await summary!.resolve({
      season: TEST_SEASON,
      now: new Date('2026-08-22T10:18:00.000Z'),
      events: [],
    });

    expect(plans).toHaveLength(1);
    expect(plans[0]?.dueAt).toEqual(new Date('2026-08-22T10:17:00.000Z'));
  });

  test('records expired market dates without replaying them', async () => {
    const market = registry.find((definition) => definition.name === 'market-daily');
    const plans = await market!.resolve({
      season: TEST_SEASON,
      // 10:00 UTC is already after the 06:55 UTC+8 window on 2026-08-22.
      now: new Date('2026-08-22T10:00:00.000Z'),
      events: [],
    });

    expect(plans).toHaveLength(32);
    expect(plans.find((plan) => plan.periodKey === '20260821')).toMatchObject({
      source: 'reconcile',
      terminalStatus: 'irrecoverable',
    });
    expect(plans.find((plan) => plan.periodKey === '20260822')).toMatchObject({
      source: 'catchup',
    });
    expect(plans.find((plan) => plan.periodKey === '20260822')?.terminalStatus).toBeUndefined();
  });

  test('reserves the current-day player price replay after the market window', async () => {
    const replay = playerPricesDefinition(async () => ({
      event: { id: 1 } as never,
      phase: 'current' as const,
    }));
    expect(replay).toMatchObject({
      cadence: 'daily',
      timezone: 'Asia/Shanghai',
      catchUpPolicy: 'current-day-only',
      queueName: 'data-sync',
    });

    const plans = await replay!.resolve({
      season: TEST_SEASON,
      now: new Date('2026-08-22T23:20:00.000Z'),
      events: [],
    });
    expect(plans.find((plan) => plan.periodKey === '20260823')).toMatchObject({
      source: 'catchup',
    });
    expect(plans.find((plan) => plan.periodKey === '20260823')?.terminalStatus).toBeUndefined();
  });

  test('catches up the latest authoritative daily checkpoint before today is due', async () => {
    const core = registry.find((definition) => definition.name === 'core-snapshot');
    const plans = await core!.resolve({
      season: TEST_SEASON,
      // 05:00 UTC+8 on Aug 23 is before today's 06:35 checkpoint.
      now: new Date('2026-08-22T21:00:00.000Z'),
      events: [],
    });

    expect(plans).toEqual([
      expect.objectContaining({
        periodKey: '20260822',
        dueAt: new Date('2026-08-21T22:35:00.000Z'),
        source: 'catchup',
      }),
    ]);
  });

  test('never replays the market watchdog for an expired date', async () => {
    const watchdog = registry.find(
      (definition) => definition.name === 'player-market-freshness-watchdog',
    );
    const beforeDue = await watchdog!.resolve({
      season: TEST_SEASON,
      now: new Date('2026-08-22T21:00:00.000Z'),
      events: [],
    });
    const afterDue = await watchdog!.resolve({
      season: TEST_SEASON,
      now: new Date('2026-08-23T01:37:00.000Z'),
      events: [],
    });

    expect(beforeDue).toHaveLength(31);
    expect(beforeDue.every((plan) => plan.terminalStatus === 'irrecoverable')).toBe(true);
    expect(beforeDue.some((plan) => plan.periodKey === '20260823')).toBe(false);
    const today = afterDue.find((plan) => plan.periodKey === '20260823');
    expect(today).toBeDefined();
    expect(today?.dueAt).toEqual(new Date('2026-08-22T23:06:00.000Z'));
    expect(today?.terminalStatus).toBeUndefined();
  });

  test('uses terminal status in the observed-plan LRU key', () => {
    const definition = { name: 'market-daily' };
    const active = schedulerPlanKey(definition, {
      scopeKey: '2627',
      periodKey: '20260823',
    });
    const expired = schedulerPlanKey(definition, {
      scopeKey: '2627',
      periodKey: '20260823',
      terminalStatus: 'irrecoverable',
    });

    expect(active).not.toBe(expired);
  });

  test('uses durable result authority in the observed-plan LRU key', () => {
    const definition = { name: 'entry-results' };
    const stale = schedulerPlanKey(definition, {
      scopeKey: '2627:event:1',
      periodKey: 'event-1-final-14',
      evidence: {
        resultSlot: 'final-14',
        resultAuthorityAtMs: 1_787_645_600_000,
        resultScheduleAnchorMs: 1_787_638_400_000,
      },
    });
    const fresh = schedulerPlanKey(definition, {
      scopeKey: '2627:event:1',
      periodKey: 'event-1-final-14',
      evidence: {
        resultSlot: 'final-14',
        resultAuthorityAtMs: 1_787_649_200_000,
        resultScheduleAnchorMs: 1_787_638_400_000,
      },
    });

    expect(stale).not.toBe(fresh);
    expect(
      schedulerPlanKey(definition, {
        scopeKey: '2627:event:1',
        periodKey: 'event-1-final',
        evidence: {
          resultSlot: 'final-checkpoint',
          resultAuthorityAtMs: 1_787_645_600_000,
          resultScheduleAnchorMs: 1_787_638_400_000,
        },
      }),
    ).toBe(
      schedulerPlanKey(definition, {
        scopeKey: '2627:event:1',
        periodKey: 'event-1-final',
        evidence: {
          resultSlot: 'final-checkpoint',
          resultAuthorityAtMs: 1_787_649_200_000,
          resultScheduleAnchorMs: 1_787_642_000_000,
        },
      }),
    );
  });

  test('revisits a My FPL obligation when event priority changes', () => {
    const definition = { name: 'my-fpl-finalization' };
    const base = {
      scopeKey: '2627:event:1',
      periodKey: 'event-1-final',
    };
    expect(
      schedulerPlanKey(definition, {
        ...base,
        evidence: { eventPriority: 0 },
      }),
    ).not.toBe(
      schedulerPlanKey(definition, {
        ...base,
        evidence: { eventPriority: 1 },
      }),
    );
    expect(
      schedulerPlanKey(
        { name: 'entry-results' },
        {
          ...base,
          evidence: { eventPriority: 0 },
        },
      ),
    ).toBe(
      schedulerPlanKey(
        { name: 'entry-results' },
        {
          ...base,
          evidence: { eventPriority: 1 },
        },
      ),
    );
  });

  test('does not hide an unpersisted My FPL priority on an in-flight obligation', () => {
    const definition = { name: 'my-fpl-finalization' };
    const plan = {
      terminalStatus: undefined,
      evidence: { eventPriority: 0 },
    };
    expect(
      schedulerPlanObservationCanBeRemembered(definition, plan, {
        status: 'running',
        evidence: { eventPriority: 1 },
      }),
    ).toBe(false);
    expect(
      schedulerPlanObservationCanBeRemembered(definition, plan, {
        status: 'retrying',
        evidence: { eventPriority: 1 },
      }),
    ).toBe(false);
    expect(
      schedulerPlanObservationCanBeRemembered(definition, plan, {
        status: 'failed',
        evidence: { eventPriority: 0 },
      }),
    ).toBe(true);
    expect(
      schedulerPlanObservationCanBeRemembered(definition, plan, {
        status: 'succeeded',
        evidence: { eventPriority: 1 },
      }),
    ).toBe(true);
  });

  test('revisits a stable My FPL FINAL plan for dependency backoff expiry', () => {
    expect(shouldRevisitSchedulerPlan({ name: 'my-fpl-finalization' }, true)).toBe(true);
    expect(shouldRevisitSchedulerPlan({ name: 'entry-results' }, true)).toBe(false);
    expect(
      shouldRevisitSchedulerPlan(
        {
          name: 'price-change-predictions',
          executionPolicy: {
            kind: 'single-flight-latest',
            laneKey: () => 'test-lane',
            maxTargetsPerDispatch: 1,
          },
        },
        true,
      ),
    ).toBe(true);
  });

  test('keeps a corrected post-match plan retryable until its authority is persisted', () => {
    const plan = {
      evidence: {
        resultSlot: 'final-14',
        resultAuthorityAtMs: 1_787_649_200_000,
        resultScheduleAnchorMs: 1_787_642_000_000,
      },
    };
    expect(
      postMatchReservationWasPersisted(plan, {
        evidence: {
          resultSlot: 'final-14',
          resultAuthorityAtMs: 1_787_645_600_000,
          resultScheduleAnchorMs: 1_787_638_400_000,
        },
      }),
    ).toBe(false);
    expect(postMatchReservationWasPersisted(plan, { evidence: plan.evidence })).toBe(true);
    expect(
      postMatchReservationWasPersisted(
        {
          evidence: {
            resultSlot: 'final-checkpoint',
            resultAuthorityAtMs: 1_787_649_200_000,
            resultScheduleAnchorMs: 1_787_642_000_000,
          },
        },
        { evidence: {} },
      ),
    ).toBe(true);
  });

  test('targets entry snapshots at the latest finalized event', () => {
    expect(resolveEntryInfoSnapshotTargetEventId({ latestFinalizedEventId: 8 })).toBe(8);
    expect(resolveEntryInfoSnapshotTargetEventId({})).toBe(0);
  });

  test('opens result checkpoints only after the final fixture expected end', async () => {
    const baseContext = {
      season: TEST_SEASON,
      now: new Date('2026-08-22T18:01:00.000Z'),
      events: [
        {
          id: 1,
          deadlineTime: new Date('2026-08-22T17:30:00.000Z'),
          finished: false,
          dataChecked: false,
          dataCheckedAt: null,
        },
      ],
    };
    const authorityAt = new Date('2026-08-22T19:59:30.000Z');
    const fixtures = [
      {
        ...mockFixture1,
        kickoffTime: new Date('2026-08-22T18:00:00.000Z'),
        updatedAt: authorityAt,
      },
    ];
    const loadFixtures = async () => fixtures;

    expect(await resolvePostMatchResultPlans(baseContext, loadFixtures)).toEqual([]);
    expect(
      await resolvePostMatchResultPlans(
        { ...baseContext, now: new Date('2026-08-22T20:10:00.000Z') },
        loadFixtures,
      ),
    ).toEqual([
      expect.objectContaining({
        periodKey: 'event-1-provisional-0',
        dueAt: new Date('2026-08-22T20:00:00.000Z'),
        eventId: 1,
        source: 'reconcile',
        evidence: expect.objectContaining({
          resultAuthorityAtMs: authorityAt.getTime(),
          resultScheduleAnchorMs: Date.parse('2026-08-22T18:00:00.000Z'),
        }),
      }),
    ]);
  });

  test('keeps provisional and incomplete-final result slots in the base planner', async () => {
    const checkedAt = new Date('2026-08-22T22:00:00.000Z');
    const plans = await resolvePostMatchResultPlans(
      {
        season: TEST_SEASON,
        now: new Date('2026-08-23T12:00:00.000Z'),
        events: [
          {
            id: 1,
            deadlineTime: new Date('2026-08-22T17:30:00.000Z'),
            finished: true,
            dataChecked: true,
            dataCheckedAt: checkedAt,
          },
          {
            id: 2,
            deadlineTime: new Date('2026-08-22T17:30:00.000Z'),
            finished: true,
            dataChecked: true,
            dataCheckedAt: null,
          },
          {
            id: 3,
            deadlineTime: new Date('2026-08-22T17:30:00.000Z'),
            finished: false,
            dataChecked: false,
            dataCheckedAt: null,
          },
        ],
      },
      async (season, eventId) => {
        expect(season).toEqual(TEST_SEASON);
        expect([2, 3]).toContain(eventId);
        return [
          {
            ...mockFixture1,
            event: eventId,
            kickoffTime: new Date('2026-08-22T18:00:00.000Z'),
          },
        ];
      },
    );

    expect(plans.map((plan) => plan.periodKey)).toEqual([
      'event-1-final',
      'event-2-provisional-16',
      'event-3-provisional-16',
    ]);
  });

  test('bounds hourly result slots to 24 hours', async () => {
    const fixtures = [{ ...mockFixture1, kickoffTime: new Date('2026-08-22T18:00:00.000Z') }];
    const context = {
      season: TEST_SEASON,
      now: new Date('2026-08-23T19:59:59.000Z'),
      events: [
        {
          id: 1,
          deadlineTime: new Date('2026-08-22T17:30:00.000Z'),
          finished: false,
          dataChecked: false,
        },
      ],
    };
    const loadFixtures = async () => fixtures;

    expect(await resolvePostMatchResultPlans(context, loadFixtures)).toEqual([
      expect.objectContaining({ periodKey: 'event-1-provisional-23' }),
    ]);
    expect(
      await resolvePostMatchResultPlans(
        { ...context, now: new Date('2026-08-23T20:00:00.000Z') },
        loadFixtures,
      ),
    ).toEqual([]);
  });

  test('a delayed tournament FINAL retry reuses the original results boundary, not its retry clock', async () => {
    const enqueue = spyOn(tournamentJobs, 'enqueueTournamentEventResults').mockResolvedValue({
      id: 'result',
      data: { runId: 'job' },
    } as never);
    try {
      const checked = new Date('2026-12-15T13:00:43.367Z');
      const retry = new Date('2026-12-15T13:45:47.157Z');
      const context = {
        season: TEST_SEASON,
        now: retry,
        events: [
          { id: 15, deadlineTime: null, finished: true, dataChecked: true, dataCheckedAt: checked },
        ],
      };
      const definition = createSchedulerRegistry().find(
        (d) => d.name === 'tournament-event-results',
      )!;
      const [original] = await definition.resolve(context);
      const input = { context, obligationId: 'retry', generation: 1, freshnessWindowId: 7 };
      await definition.enqueue({ ...input, plan: { ...original!, dueAt: retry } });
      expect(enqueue.mock.calls[0]?.[3]).toMatchObject({
        freshAfter: checked.toISOString(),
        obligationGeneration: 1,
        freshnessWindowId: 7,
      });
      await definition.enqueue({
        ...input,
        plan: {
          ...original!,
          periodKey: 'event-15-provisional',
          dueAt: retry,
          evidence: { resultSlot: 'provisional-1' },
        },
      });
      expect(enqueue.mock.calls[1]?.[3]?.freshAfter).toBe(retry.toISOString());
    } finally {
      enqueue.mockRestore();
    }
  });

  test('keeps one permanent final result checkpoint for every finalized event', async () => {
    let fixtureLoads = 0;
    const checkedAt = new Date('2026-08-22T22:00:00.000Z');
    const plans = await resolvePostMatchResultPlans(
      {
        season: TEST_SEASON,
        now: new Date('2026-08-25T12:00:00.000Z'),
        events: [
          {
            id: 2,
            deadlineTime: new Date('2026-08-22T17:30:00.000Z'),
            finished: true,
            dataChecked: true,
            dataCheckedAt: checkedAt,
          },
          {
            id: 1,
            deadlineTime: new Date('2026-08-15T17:30:00.000Z'),
            finished: true,
            dataChecked: true,
            dataCheckedAt: new Date('2026-08-15T22:00:00.000Z'),
          },
        ],
      },
      async () => {
        fixtureLoads += 1;
        return [];
      },
    );

    expect(plans.map((plan) => plan.periodKey)).toEqual(['event-2-final', 'event-1-final']);
    expect(plans[0]).toMatchObject({ dueAt: checkedAt, source: 'catchup' });
    expect(fixtureLoads).toBe(0);
  });

  test('keeps V2 finalization catch-up independent from the current event', () => {
    const checkedAt = new Date('2026-08-22T22:00:00.000Z');
    const plans = resolveLiveFinalizationCatchupPlans(
      {
        season: TEST_SEASON,
        now: new Date('2026-08-25T12:00:00.000Z'),
        currentEventId: 4,
        events: [
          {
            id: 2,
            deadlineTime: new Date('2026-08-22T17:30:00.000Z'),
            finished: true,
            dataChecked: true,
            dataCheckedAt: checkedAt,
          },
          {
            id: 4,
            deadlineTime: new Date('2026-08-25T17:30:00.000Z'),
            finished: false,
            dataChecked: false,
            dataCheckedAt: null,
          },
          {
            id: 3,
            deadlineTime: new Date('2026-08-24T17:30:00.000Z'),
            finished: true,
            dataChecked: true,
            dataCheckedAt: null,
          },
        ],
      },
      new Set([2, 3]),
    );

    expect(plans).toEqual([
      expect.objectContaining({
        eventId: 2,
        dueAt: checkedAt,
        source: 'catchup',
        periodKey: `live-final-catchup-2-${checkedAt.getTime()}`,
        evidence: expect.objectContaining({
          finalization: 'missing-v2-checkpoint',
          resultSlot: 'final-checkpoint',
          resultAuthorityAtMs: checkedAt.getTime(),
          resultScheduleAnchorMs: checkedAt.getTime(),
          finalizeEvent: true,
        }),
      }),
    ]);
  });

  test('resolves picks and transfers to the same event checkpoint window', async () => {
    const events = [{ id: 1, deadlineTime: new Date('2026-08-21T17:30:00.000Z') }];
    const context = { season: TEST_SEASON, now: new Date('2026-08-21T18:01:00.000Z'), events };
    const picks = registry.find((definition) => definition.name === 'entry-picks');
    const transfers = registry.find((definition) => definition.name === 'entry-transfers');

    const [pickPlans, transferPlans] = await Promise.all([
      picks!.resolve(context),
      transfers!.resolve(context),
    ]);
    expect(pickPlans).toEqual(transferPlans);
    // Admission is enforced by the worker so the scheduler can preserve the
    // durable catch-up obligation when Redis has no bootstrap projection.
    expect(pickPlans).toMatchObject([
      {
        eventId: 1,
        source: 'catchup',
        scopeKey: `${TEST_SEASON.seasonCode}:event:1`,
      },
    ]);
  });
});
