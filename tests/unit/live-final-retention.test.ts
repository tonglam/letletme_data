import { classifyDataError } from '../../src/domain/error-classification';
import { parseRecoveryArgs } from '../../scripts/recover-live-final-retention';
import { describe, expect, spyOn, test } from 'bun:test';
import { eventRepository } from '../../src/repositories/events';
import * as obligations from '../../src/repositories/scheduler-obligations';
import { redisSingleton } from '../../src/cache/singleton';
import { TEST_SEASON } from '../fixtures/seasons.fixtures';
import {
  resolveLiveFinalizationCatchupPlans,
  resolvePostMatchResultPlans,
} from '../../src/scheduler/job-registry';
import { liveDataResultDeferredSchedulerObligation } from '../../src/workers/live-data.worker';
import { LIVE_JOBS } from '../../src/queues/live-data.queue';
import { readFileSync } from 'node:fs';

import {
  LIVE_POINTS_CONTRACT_VERSION,
  type Exactly15Picks,
  type EntryLiveInputV2,
} from '../../src/cache/live-publication-v2';
import type { DbEntryEventResult } from '../../src/db/schemas/platform.types';
import type {
  MatchDeskActiveFence,
  MatchDeskRead,
  MatchDetailActiveFence,
  MatchDetailRead,
} from '../../src/cache/live-match-publication-v3';
import {
  hasFinalEntryCheckpoint,
  buildFinalEntryLiveInputFromBaseAndResult,
  entryLiveFinalResultCheckpointHash,
  entryLivePicksBaseCheckpointHash,
} from '../../src/services/entries.service';
import { requiredLiveLeagueFinalCheckpointScopesV2 } from '../../src/services/live-league-checkpoint-v2.service';
import {
  LIVE_FINAL_RETENTION_THRESHOLD_MS,
  LiveFinalRetentionIncompleteError,
  finalMatchPairRetentionRecoveryPlan,
  finalPublicationConflict,
  runLiveFinalRetentionV2,
  liveFinalRetentionCompletionEvidence,
  sameFinalLiveMatchDetailScoringContent,
  type LiveFinalRetentionResult,
} from '../../src/services/live-final-retention.service';
import {
  effectiveLiveFinalRetentionTtl,
  LIVE_FINAL_RETENTION_CADENCE_MS,
  LIVE_FINAL_RETENTION_CRITICAL_TTL_MS,
  LIVE_FINAL_RETENTION_EVIDENCE_SCHEMA_VERSION,
  LIVE_FINAL_RETENTION_LEASE_MS,
  LIVE_FINAL_RETENTION_POLICY_VERSION,
  LIVE_FINAL_RETENTION_RENEW_THRESHOLD_MS,
  liveFinalRetentionDueAt,
  liveFinalRetentionPeriodKey,
} from '../../src/domain/live-final-retention-policy';
import { contentHash } from '../../src/utils/content-hash';

const retentionServiceSource = readFileSync(
  new URL('../../src/services/live-final-retention.service.ts', import.meta.url),
  'utf8',
);

const picks = Array.from({ length: 15 }, (_, index) => ({
  element: 100 + index,
  position: index + 1,
  multiplier: index === 0 ? 2 : 1,
  isCaptain: index === 0,
  isViceCaptain: index === 1,
})) as unknown as Exactly15Picks;

function provisionalInput(): EntryLiveInputV2 {
  return {
    contractVersion: LIVE_POINTS_CONTRACT_VERSION,
    season: '2627',
    eventId: 2,
    entryId: 777,
    picksBase: {
      revision: contentHash({
        picks,
        chip: null,
        reportedEventPoints: 55,
        assistantManagerPoints: null,
        transferCount: 1,
        transferCost: 4,
      }),
      contentUpdatedAt: '2026-09-04T08:00:00.000Z',
      picks,
      chip: null,
      reportedEventPoints: 55,
      transferCount: 1,
      transferCost: 4,
    },
    previousTotals: null,
    officialAdjustment: null,
    finalResult: null,
  };
}

function finalizedResult(overrides: Record<string, unknown> = {}): DbEntryEventResult {
  return {
    entryId: 777,
    eventId: 2,
    eventPoints: 70,
    overallPoints: 125,
    richSyncedAt: new Date('2026-09-04T08:05:00.000Z'),
    eventPicks: picks.map((pick) => ({
      element: pick.element,
      position: pick.position,
      multiplier: pick.multiplier,
      is_captain: pick.isCaptain,
      is_vice_captain: pick.isViceCaptain,
    })),
    eventAutoSub: [],
    ...overrides,
  } as unknown as DbEntryEventResult;
}

function retentionResult(
  overrides: Partial<LiveFinalRetentionResult> = {},
): LiveFinalRetentionResult {
  const family = {
    checked: 10,
    renewed: 4,
    restored: 5,
    failed: 1,
    minRemainingTtlMs: 86_400_001,
  };
  return {
    schemaVersion: LIVE_FINAL_RETENTION_EVIDENCE_SCHEMA_VERSION,
    policyVersion: LIVE_FINAL_RETENTION_POLICY_VERSION,
    eventId: 2,
    checkedAt: '2026-09-04T08:10:00.000Z',
    status: 'failed',
    complete: false,
    requiredArtifacts: 50,
    failed: 1,
    minRemainingTtlMs: 86_400_001,
    families: {
      global: family,
      matchDesk: family,
      matchDetail: family,
      entry: family,
      league: family,
    },
    ...overrides,
  };
}

describe('final entry retention recovery', () => {
  test('allows an exact same-identity provisional pointer to be promoted to FINAL', () => {
    const scope = { season: '2627', eventId: 2, entryId: 777 } as const;
    const raw = JSON.stringify({
      contractVersion: LIVE_POINTS_CONTRACT_VERSION,
      season: scope.season,
      eventId: scope.eventId,
      entryId: scope.entryId,
      publicationId: '00000000-0000-4000-8000-000000000777',
      generation: 5,
      state: 'PROVISIONAL',
    });

    expect(
      finalPublicationConflict(
        raw,
        { publicationId: '00000000-0000-4000-8000-000000000777', generation: 5 },
        scope,
        {
          contractVersion: LIVE_POINTS_CONTRACT_VERSION,
          state: 'FINAL',
          allowProvisionalSameIdentity: true,
        },
      ),
    ).toBe(false);
    expect(
      finalPublicationConflict(
        raw,
        {
          publicationId: '00000000-0000-4000-8000-000000000777',
          generation: 5,
        },
        scope,
        {
          contractVersion: LIVE_POINTS_CONTRACT_VERSION,
          state: 'FINAL',
        },
      ),
    ).toBe(true);
  });

  test('still fences a different identity while keeping an exact FINAL pointer idempotent', () => {
    const scope = { season: '2627', eventId: 2, entryId: 777 } as const;
    const base = {
      contractVersion: LIVE_POINTS_CONTRACT_VERSION,
      season: scope.season,
      eventId: scope.eventId,
      entryId: scope.entryId,
      generation: 5,
      state: 'PROVISIONAL',
    };
    const marker = {
      contractVersion: LIVE_POINTS_CONTRACT_VERSION,
      state: 'FINAL',
      allowProvisionalSameIdentity: true,
    } as const;

    expect(
      finalPublicationConflict(
        JSON.stringify({ ...base, publicationId: '00000000-0000-4000-8000-000000000777' }),
        { publicationId: '00000000-0000-4000-8000-000000000778', generation: 5 },
        scope,
        marker,
      ),
    ).toBe(true);
    expect(
      finalPublicationConflict(
        JSON.stringify({
          ...base,
          publicationId: '00000000-0000-4000-8000-000000000777',
          state: 'FINAL',
        }),
        { publicationId: '00000000-0000-4000-8000-000000000777', generation: 5 },
        scope,
        marker,
      ),
    ).toBe(false);
    expect(
      finalPublicationConflict(
        JSON.stringify({
          ...base,
          publicationId: '00000000-0000-4000-8000-000000000778',
          state: 'FINAL',
        }),
        { publicationId: '00000000-0000-4000-8000-000000000777', generation: 5 },
        scope,
        marker,
      ),
    ).toBe(true);
  });

  test('builds FINAL input only from the exact provisional base and durable result', () => {
    const input = buildFinalEntryLiveInputFromBaseAndResult(
      provisionalInput(),
      finalizedResult(),
      new Date('2026-09-04T08:00:00.000Z'),
    );

    expect(input).not.toBeNull();
    expect(input?.picksBase.picks).toEqual(picks);
    expect(input?.finalResult?.score).toEqual({ eventPoints: 70, totalPoints: 125 });
    expect(input?.finalResult?.picks).toEqual(picks);
    expect(input?.finalResult?.automaticSubs).toEqual([]);
    expect(input?.officialAdjustment?.multipliers).toEqual(
      picks.map((pick) => ({ element: pick.element, multiplier: pick.multiplier })),
    );
  });

  test('keeps deadline picks identity separate from finalized durable row identity', () => {
    const base = provisionalInput();
    const finalizedPicks = picks.map((pick, index) => ({
      ...pick,
      multiplier: index === 11 ? 0 : pick.multiplier,
    })) as unknown as Exactly15Picks;
    const input = buildFinalEntryLiveInputFromBaseAndResult(
      base,
      finalizedResult({
        eventPicks: finalizedPicks.map((pick) => ({
          element: pick.element,
          position: pick.position,
          multiplier: pick.multiplier,
          is_captain: pick.isCaptain,
          is_vice_captain: pick.isViceCaptain,
        })),
      }),
      new Date('2026-09-04T08:00:00.000Z'),
    );

    expect(input).not.toBeNull();
    expect(entryLivePicksBaseCheckpointHash(input!)).not.toBe(
      entryLiveFinalResultCheckpointHash(input!),
    );
    expect(entryLiveFinalResultCheckpointHash(input!)).toBe(
      contentHash({
        picks: finalizedPicks,
        chip: input!.picksBase.chip,
        transferCount: input!.picksBase.transferCount,
        transferCost: input!.picksBase.transferCost,
      }),
    );
  });

  test('rejects missing, stale, or incomplete durable result data without guessing', () => {
    const base = provisionalInput();
    expect(
      buildFinalEntryLiveInputFromBaseAndResult(
        base,
        finalizedResult({ eventPicks: [] }),
        new Date('2026-09-04T08:00:00.000Z'),
      ),
    ).toBeNull();
    expect(
      buildFinalEntryLiveInputFromBaseAndResult(
        base,
        finalizedResult({ richSyncedAt: null }),
        new Date('2026-09-04T08:00:00.000Z'),
      ),
    ).toBeNull();
    expect(
      buildFinalEntryLiveInputFromBaseAndResult(
        base,
        finalizedResult({ richSyncedAt: new Date('2026-09-04T07:59:59.999Z') }),
        new Date('2026-09-04T08:00:00.000Z'),
      ),
    ).toBeNull();
  });
});

describe('First scheduled retention during settlement', () => {
  test('waits for the exact live and entry checkpoints before scanning and never certifies a wait', async () => {
    const authority = { kind: 'scheduler', obligationId: 'retention', generation: 3 } as const;
    const checkedAt = new Date(Date.now() - 180_000);
    const event = {
      id: 15,
      finished: true,
      dataChecked: true,
      dataCheckedAt: checkedAt,
      deadlineTime: null,
    };
    const byId = spyOn(eventRepository, 'findById').mockResolvedValue(event as never);
    const current = spyOn(eventRepository, 'findCurrent').mockResolvedValue(event as never);
    const own = spyOn(obligations, 'getSchedulerObligation').mockResolvedValue({
      ...authority,
      status: 'running',
      jobName: 'live-final-retention',
      scopeKey: '2627:event:15',
      evidence: { targetEventId: 15, retentionPolicyVersion: LIVE_FINAL_RETENTION_POLICY_VERSION },
    } as never);
    const dependency = spyOn(obligations, 'getSchedulerObligationByIdentity');
    const cache = spyOn(redisSingleton, 'getClient').mockRejectedValue(
      new Error('retention scan started'),
    );
    const run = () => runLiveFinalRetentionV2(TEST_SEASON, 15, { authority });
    try {
      const [target] = resolveLiveFinalizationCatchupPlans(
        { season: TEST_SEASON, events: [event], now: new Date() },
        new Set([15]),
      );
      for (const status of ['pending', 'enqueued', 'running', 'retrying']) {
        dependency.mockResolvedValue({ status } as never);
        const result = await run();
        expect(result.status).toBe('waiting-dependencies');
        expect(
          liveDataResultDeferredSchedulerObligation(LIVE_JOBS.LIVE_FINAL_RETENTION, result),
        ).toBe(true);
      }
      expect(dependency).toHaveBeenCalledWith({
        jobName: 'live-finalization',
        scopeKey: target!.scopeKey,
        periodKey: target!.periodKey,
      });
      const [entryPlan] = await resolvePostMatchResultPlans({
        season: TEST_SEASON,
        events: [event],
        now: new Date(),
      });
      for (const status of ['pending', 'enqueued', 'running', 'retrying']) {
        dependency
          .mockResolvedValueOnce({ status: 'succeeded' } as never)
          .mockResolvedValueOnce({ status } as never);
        expect(await run()).toEqual({
          status: 'waiting-dependencies',
          reasonCode: 'ENTRY_RESULTS_PENDING',
        });
        expect(dependency).toHaveBeenLastCalledWith({
          jobName: 'entry-results',
          scopeKey: entryPlan!.scopeKey,
          periodKey: entryPlan!.periodKey,
        });
      }
      expect(cache).not.toHaveBeenCalled();
      for (const status of ['succeeded', 'irrecoverable', 'skipped', 'failed', null]) {
        dependency
          .mockResolvedValueOnce({ status: 'succeeded' } as never)
          .mockResolvedValueOnce(status ? ({ status } as never) : null);
        await expect(run()).rejects.toThrow('retention scan started');
      }
      expect(
        liveDataResultDeferredSchedulerObligation(LIVE_JOBS.LIVE_FINAL_RETENTION, {
          status: 'succeeded',
        }),
      ).toBe(false);
      for (const status of ['succeeded', 'irrecoverable', 'skipped', 'failed']) {
        dependency.mockResolvedValue({ status } as never);
        await expect(run()).rejects.toThrow('retention scan started');
      }
      dependency.mockResolvedValue(null);
      await expect(run()).rejects.toThrow('retention scan started');
      dependency.mockResolvedValue({ status: 'running' } as never);
      await expect(
        runLiveFinalRetentionV2(TEST_SEASON, 15, { authority: { kind: 'manual-current' } }),
      ).rejects.toThrow('retention scan started');
      await expect(
        runLiveFinalRetentionV2(TEST_SEASON, 15, { authority: { ...authority, generation: 2 } }),
      ).rejects.toThrow('authority does not match');
      dependency.mockResolvedValue(null);
      event.dataCheckedAt = new Date(Date.now() - 1000);
      expect((await run()).status).toBe('waiting-dependencies');
      dependency.mockResolvedValue({ status: 'running' } as never);
      const calls = dependency.mock.calls.length;
      event.dataCheckedAt = new Date(Date.now() - 3_600_000);
      await expect(run()).rejects.toThrow('retention scan started');
      expect(dependency.mock.calls).toHaveLength(calls);
    } finally {
      cache.mockRestore();
      dependency.mockRestore();
      own.mockRestore();
      current.mockRestore();
      byId.mockRestore();
    }
  });
});

describe('Live final retention failure evidence', () => {
  test('distinguishes missing facts from infrastructure failure', () => {
    const result = retentionResult();
    expect(classifyDataError(new LiveFinalRetentionIncompleteError(result))).toBe(
      'DATA_INCOMPLETE',
    );
    result.families.entry.infrastructureFailed = 1;
    expect(classifyDataError(new LiveFinalRetentionIncompleteError(result))).toBe(
      'TRANSIENT_INFRA',
    );
  });
  test('retention recovery defaults to inspection and requires bounded explicit write scope', () => {
    expect(parseRecoveryArgs(['--season', '2627', '--events', '3,1,2'])).toMatchObject({
      apply: false,
      events: [1, 2, 3],
    });
    expect(() => parseRecoveryArgs(['--season', '2627', '--events', '1,1'])).toThrow();
    expect(() => parseRecoveryArgs(['--season', '2627', '--events', '1', '--apply'])).toThrow();
    expect(
      parseRecoveryArgs([
        '--season',
        '2627',
        '--events',
        '1',
        '--apply',
        '--reason',
        'Accepted recovery',
      ]),
    ).toMatchObject({ apply: true, reason: 'Accepted recovery' });
  });
  test('keeps bounded family evidence on failed results without payloads', () => {
    const result = retentionResult();
    const evidence = liveFinalRetentionCompletionEvidence(result);
    expect(evidence).toEqual(result);
    expect(evidence).not.toHaveProperty('payload');
    expect(new LiveFinalRetentionIncompleteError(result).evidence).toEqual(evidence);
  });
});

function finalMatchPairFixture(): {
  deskCheckpoint: MatchDeskRead;
  detailCheckpoint: MatchDetailRead;
  observedDesk: MatchDeskActiveFence;
  observedDetail: MatchDetailActiveFence;
} {
  const deskCheckpoint = {
    publication: {
      contractVersion: 'live-matches-v3',
      publicationId: '00000000-0000-4000-8000-000000000101',
      generation: 1,
      season: '2627',
      eventId: 1,
      state: 'FINALIZED',
      desk: {
        name: 'desk',
        key: 'desk:1',
        type: 'string',
        count: 10,
        bytes: 100,
        sha256: 'a'.repeat(64),
      },
      revisions: {
        lifecycle: { revision: 'b'.repeat(64) },
        fixtureIdentity: { revision: 'c'.repeat(64) },
        scoreState: { revision: 'd'.repeat(64) },
      },
    },
    fixtures: [],
    servedFrom: 'POSTGRES_CHECKPOINT',
  } as unknown as MatchDeskRead;
  const detailCheckpoint = {
    publication: {
      contractVersion: 'live-matches-v3',
      publicationId: '00000000-0000-4000-8000-000000000102',
      generation: 1,
      season: '2627',
      eventId: 1,
      finalized: true,
      observedDeskGeneration: 1,
      fixtureIdentityRevision: 'c'.repeat(64),
      detail: { revision: 'e'.repeat(64) },
      fixtures: [],
    },
    fixtures: [],
    servedFrom: 'POSTGRES_CHECKPOINT',
  } as unknown as MatchDetailRead;
  const currentDesk = {
    ...deskCheckpoint,
    publication: {
      ...deskCheckpoint.publication,
      publicationId: '00000000-0000-4000-8000-000000000201',
      generation: 7,
    },
    servedFrom: 'REDIS_CURRENT',
  } as MatchDeskRead;
  return {
    deskCheckpoint,
    detailCheckpoint,
    observedDesk: { observed: JSON.stringify(currentDesk.publication), read: currentDesk },
    observedDetail: { observed: '', read: null },
  };
}

describe('Live final retention Match pair recovery plan', () => {
  test('restores an equivalent different-identity desk when detail is missing', () => {
    expect(finalMatchPairRetentionRecoveryPlan(finalMatchPairFixture())).toBe('restore');
  });

  test('restores an equivalent pair to the exact durable identity', () => {
    const fixture = finalMatchPairFixture();
    const currentDetail = {
      ...fixture.detailCheckpoint,
      publication: {
        ...fixture.detailCheckpoint.publication,
        publicationId: '00000000-0000-4000-8000-000000000202',
        generation: 7,
        observedDeskGeneration: 7,
      },
      servedFrom: 'REDIS_CURRENT',
    } as unknown as MatchDetailRead;
    expect(
      finalMatchPairRetentionRecoveryPlan({
        ...fixture,
        observedDetail: {
          observed: JSON.stringify(currentDetail.publication),
          read: currentDetail,
        },
      }),
    ).toBe('restore');
  });

  test('allows only historical price or display-name drift, never scoring drift', () => {
    const fixture = finalMatchPairFixture();
    const player = {
      id: 101,
      webName: 'Old Name',
      position: 3,
      teamId: 10,
      price: 50,
      totalPoints: 7,
      stats: [{ identifier: 'goals_scored', value: 1, awardedPoints: 4 }],
    };
    const checkpoint = {
      ...fixture.detailCheckpoint,
      fixtures: [{ fixtureId: 401, players: [player] }],
      publication: {
        ...fixture.detailCheckpoint.publication,
        fixtures: [{ fixtureId: 401, count: 1, bytes: 100, sha256: 'e'.repeat(64) }],
      },
    } as unknown as MatchDetailRead;
    const presentationDrift = {
      ...checkpoint,
      fixtures: [
        {
          fixtureId: 401,
          players: [{ ...player, webName: 'New Name', price: 51 }],
        },
      ],
      publication: {
        ...checkpoint.publication,
        publicationId: '00000000-0000-4000-8000-000000000203',
        generation: 7,
        observedDeskGeneration: 7,
        detail: { revision: 'f'.repeat(64) },
        fixtures: [{ fixtureId: 401, count: 1, bytes: 102, sha256: 'f'.repeat(64) }],
      },
      servedFrom: 'REDIS_CURRENT',
    } as unknown as MatchDetailRead;

    expect(sameFinalLiveMatchDetailScoringContent(presentationDrift, checkpoint)).toBe(true);
    expect(
      finalMatchPairRetentionRecoveryPlan({
        ...fixture,
        detailCheckpoint: checkpoint,
        observedDetail: {
          observed: JSON.stringify(presentationDrift.publication),
          read: presentationDrift,
        },
      }),
    ).toBe('restore');

    const scoringDrift = {
      ...presentationDrift,
      fixtures: [
        {
          fixtureId: 401,
          players: [{ ...player, totalPoints: 8 }],
        },
      ],
    } as MatchDetailRead;
    expect(sameFinalLiveMatchDetailScoringContent(scoringDrift, checkpoint)).toBe(false);
    expect(
      finalMatchPairRetentionRecoveryPlan({
        ...fixture,
        detailCheckpoint: checkpoint,
        observedDetail: {
          observed: JSON.stringify(scoringDrift.publication),
          read: scoringDrift,
        },
      }),
    ).toBe('unavailable');
  });

  test('keeps an exact compatible durable pair idempotent', () => {
    const fixture = finalMatchPairFixture();
    const currentDesk = {
      ...fixture.deskCheckpoint,
      servedFrom: 'REDIS_CURRENT',
    } as MatchDeskRead;
    const currentDetail = {
      ...fixture.detailCheckpoint,
      servedFrom: 'REDIS_CURRENT',
    } as MatchDetailRead;
    expect(
      finalMatchPairRetentionRecoveryPlan({
        ...fixture,
        observedDesk: { observed: JSON.stringify(currentDesk.publication), read: currentDesk },
        observedDetail: {
          observed: JSON.stringify(currentDetail.publication),
          read: currentDetail,
        },
      }),
    ).toBe('already-canonical');
  });

  test('rejects a conflicting or invalid active detail without changing pointers', () => {
    const fixture = finalMatchPairFixture();
    const conflicting = {
      ...fixture.detailCheckpoint,
      publication: {
        ...fixture.detailCheckpoint.publication,
        detail: { revision: 'f'.repeat(64) },
      },
      servedFrom: 'REDIS_CURRENT',
    } as MatchDetailRead;
    expect(
      finalMatchPairRetentionRecoveryPlan({
        ...fixture,
        observedDetail: { observed: JSON.stringify(conflicting.publication), read: conflicting },
      }),
    ).toBe('unavailable');
    expect(
      finalMatchPairRetentionRecoveryPlan({
        ...fixture,
        observedDetail: { observed: '{malformed', read: null },
      }),
    ).toBe('unavailable');
  });
});

describe('Live final retention active-season policy', () => {
  test('assigns adjacent gameweeks to adjacent UTC hours and keeps a stable daily period', () => {
    const now = new Date('2026-09-05T12:30:00.000Z');
    const finalizedAt = new Date('2026-09-03T08:00:00.000Z');
    const gw1 = liveFinalRetentionDueAt({ eventId: 1, dataCheckedAt: finalizedAt, now });
    const gw2 = liveFinalRetentionDueAt({ eventId: 2, dataCheckedAt: finalizedAt, now });

    expect(gw1.toISOString()).toBe('2026-09-05T00:17:00.000Z');
    expect(gw2.toISOString()).toBe('2026-09-05T01:17:00.000Z');
    expect(liveFinalRetentionPeriodKey(1, gw1)).toBe(
      'live-final-retention-v2-1-20260905T001700000Z',
    );
    expect(
      liveFinalRetentionDueAt({
        eventId: 1,
        dataCheckedAt: finalizedAt,
        now: new Date('2026-09-05T12:59:59.000Z'),
      }),
    ).toEqual(gw1);
  });

  test('the shortest skipped lease stays above warning until the next scheduled pass', () => {
    const observedAt = new Date('2026-12-13T00:17:00Z');
    const now = new Date(observedAt.getTime() + LIVE_FINAL_RETENTION_CADENCE_MS);
    expect(
      effectiveLiveFinalRetentionTtl({
        observedTtlMs: LIVE_FINAL_RETENTION_THRESHOLD_MS + 1,
        observedAt,
        now,
      }),
    ).toBe(LIVE_FINAL_RETENTION_RENEW_THRESHOLD_MS + 1);
    expect(LIVE_FINAL_RETENTION_THRESHOLD_MS).toBeLessThan(LIVE_FINAL_RETENTION_LEASE_MS);
  });

  test('makes a newly finalized event due immediately and ages proof TTL conservatively', () => {
    const now = new Date('2026-09-05T12:30:00.000Z');
    const finalizedAt = new Date('2026-09-05T12:29:59.000Z');
    expect(liveFinalRetentionDueAt({ eventId: 38, dataCheckedAt: finalizedAt, now })).toEqual(
      finalizedAt,
    );
    expect(
      effectiveLiveFinalRetentionTtl({
        observedTtlMs: LIVE_FINAL_RETENTION_LEASE_MS,
        observedAt: new Date(now.getTime() - 24 * 60 * 60_000),
        now,
      }),
    ).toBe(LIVE_FINAL_RETENTION_LEASE_MS - 24 * 60 * 60_000);
    expect(LIVE_FINAL_RETENTION_RENEW_THRESHOLD_MS).toBeGreaterThan(
      LIVE_FINAL_RETENTION_CRITICAL_TTL_MS,
    );
  });
});

describe('Live final retention league scope completeness', () => {
  test('checkpoints a validated newer Classic Redis successor before applying the retention fence', () => {
    expect(retentionServiceSource).toContain('isSafeFinalizedClassicRosterExpansion');
    expect(retentionServiceSource).toContain('checkpointLiveLeaguePublicationV2(active, undefined');
    expect(retentionServiceSource).toContain('expectedCheckpoint = active');
    expect(retentionServiceSource).toContain('onInfrastructureFailure');
  });

  test('reuses the validated global publication during targeted H2H recovery', () => {
    expect(retentionServiceSource).toContain('globalRead,');
  });

  test('requires missing active Classic and in-phase official H2H checkpoints', () => {
    const tournament = {
      rosterMode: 'snapshot',
      groupMode: 'no_group',
      groupStartedEventId: null,
      groupEndedEventId: null,
      knockoutStartedEventId: null,
      knockoutEndedEventId: null,
    } as const;

    expect(
      requiredLiveLeagueFinalCheckpointScopesV2('2627', 2, [
        { ...tournament, tournamentId: 3, leagueType: 'classic' },
        {
          ...tournament,
          tournamentId: 6,
          leagueType: 'h2h',
          rosterMode: 'official_sync',
          groupMode: 'battle_races',
          groupStartedEventId: 1,
          groupEndedEventId: 5,
        },
        {
          ...tournament,
          tournamentId: 7,
          leagueType: 'h2h',
          rosterMode: 'official_sync',
          groupMode: 'battle_races',
          groupStartedEventId: 3,
          groupEndedEventId: 5,
        },
      ]),
    ).toEqual([
      { season: '2627', eventId: 2, tournamentId: 3, scope: 'CLASSIC' },
      { season: '2627', eventId: 2, tournamentId: 6, scope: 'H2H_HEAD' },
      { season: '2627', eventId: 2, tournamentId: 6, scope: 'H2H_STANDINGS' },
    ]);
  });
});

test('historical completion requires durable FINAL facts, not merely fifteen persisted picks', () => {
  const boundary = new Date('2026-09-04T08:00:00Z');
  const input = buildFinalEntryLiveInputFromBaseAndResult(
    provisionalInput(),
    finalizedResult(),
    boundary,
  )!;
  const head = {
    entryId: 777,
    publicationId: 'fixture',
    generation: 1,
    picksBaseRevision: input.picksBase.revision,
    contentSha256: entryLivePicksBaseCheckpointHash(input),
    inputPayload: input,
    rowCount: 15,
    state: 'COMPLETE',
    sourceCheckedAt: new Date('2026-09-04T08:05:00Z'),
    contentUpdatedAt: boundary,
    checkpointedAt: boundary,
  };
  const season = { seasonId: 2026, seasonCode: '2627' };
  expect(hasFinalEntryCheckpoint(season, 2, head, boundary)).toBe(true);
  // PostgreSQL keeps microseconds while the ordinary Date mapping does not;
  // evidence captured at the same millisecond must not pass a later exact
  // finalization fence.
  expect(hasFinalEntryCheckpoint(season, 2, head, '2026-09-04T08:05:00.000900Z')).toBe(false);
  expect(hasFinalEntryCheckpoint(season, 2, { ...head, inputPayload: null }, boundary)).toBe(false);
  expect(
    hasFinalEntryCheckpoint(season, 2, { ...head, inputPayload: provisionalInput() }, boundary),
  ).toBe(false);
  expect(hasFinalEntryCheckpoint(season, 3, head, boundary)).toBe(false);
  expect(
    hasFinalEntryCheckpoint(season, 2, { ...head, contentSha256: '0'.repeat(64) }, boundary),
  ).toBe(false);
  expect(hasFinalEntryCheckpoint(season, 2, head, new Date('2026-09-04T08:06:00Z'))).toBe(false);
  expect(
    hasFinalEntryCheckpoint(
      season,
      2,
      { ...head, inputPayload: { ...input, finalResult: { ...input.finalResult!, picks: [] } } },
      boundary,
    ),
  ).toBe(false);
});
