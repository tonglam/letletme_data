import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import type Redis from 'ioredis';

import {
  liveLeagueV2ItemKey,
  isSafeFinalizedClassicRankCorrection,
  LIVE_LEAGUE_MAX_ENTRIES,
  LIVE_LEAGUE_MAX_INDEX_BYTES,
  LIVE_LEAGUE_MAX_PAYLOAD_BYTES,
  leagueEntryInputRevision,
  listLiveLeagueCheckpointDesiredScopesV2,
  parseLiveLeagueCheckpointScopeV2,
  parseLiveLeaguePublicationV2Manifest,
  readLiveLeaguePublicationV2,
  readLiveLeagueCheckpointDesiredScanCursorV2,
  validateLiveLeaguePublicationV2Checkpoint,
  validateLiveLeaguePublicationV2Payload,
  type LeagueLiveManifest,
  type LeagueLiveRead,
  type LeagueLiveScope,
} from '../../src/cache/live-league-publication-v2';
import type {
  EntryLivePublicationRead,
  Exactly15Picks,
  LivePublicationV2,
} from '../../src/cache/live-publication-v2';
import { canonicalJson, contentHash } from '../../src/utils/content-hash';
import {
  checkpointLiveLeaguePublicationV2,
  isH2HTournamentPhaseActive,
  isLiveLeagueCheckpointGenerationCompatible,
  isSafeFinalizedClassicRosterExpansion,
  liveLeagueCheckpointIsDue,
} from '../../src/services/live-league-checkpoint-v2.service';
import {
  buildClassicPublicationContentV2,
  hasCompleteH2HOfficialScores,
  hasExpectedH2HMatchSet,
  h2hSide,
  isCanonicalFinalClassicPublicationForRetentionV2,
  isTimestampAtOrAfter,
  selectRetainedH2HMatchPayload,
  standingsCoverageEventId,
  standingsFreshForFinalization,
  type ClassicRoster,
} from '../../src/services/live-league-publication-v2.service';

const scope: LeagueLiveScope = {
  season: '2627',
  eventId: 1,
  tournamentId: 3,
  scope: 'CLASSIC',
};

const revision = 'a'.repeat(64);

const checkpointServiceSource = readFileSync(
  new URL('../../src/services/live-league-checkpoint-v2.service.ts', import.meta.url),
  'utf8',
);
const publicationServiceSource = readFileSync(
  new URL('../../src/services/live-league-publication-v2.service.ts', import.meta.url),
  'utf8',
);

function completeClassicCheckpointFixture() {
  const picks = Array.from({ length: 15 }, (_, index) => ({
    element: index + 1,
    position: index + 1,
    multiplier: index === 0 ? 2 : 1,
    isCaptain: index === 0,
    isViceCaptain: index === 1,
  })) as unknown as Exactly15Picks;
  const input = {
    contractVersion: 'live-points-v2' as const,
    season: scope.season,
    eventId: scope.eventId,
    entryId: 101,
    picksBase: {
      revision,
      contentUpdatedAt: '2026-08-30T00:00:00.000Z',
      picks,
      chip: null,
      reportedEventPoints: 42,
      transferCount: 0,
      transferCost: 0,
    },
    previousTotals: null,
    officialAdjustment: null,
    finalResult: {
      revision,
      score: { eventPoints: 42, totalPoints: 142 },
      picks,
      automaticSubs: [],
    },
  };
  const inputRevision = leagueEntryInputRevision(input);
  const index = [
    {
      entryId: input.entryId,
      availability: 'READY' as const,
      entryName: 'Entry 101',
      playerName: 'Player 101',
      region: null,
      startedEvent: null,
      overallPoints: 100,
      overallRank: 10,
      bank: 0,
      teamValue: 1000,
      totalTransfers: 0,
      lastEventId: null,
      lastOverallPoints: null,
      lastOverallRank: null,
      lastTeamValue: null,
      lastBank: null,
      inputPublicationId: '00000000-0000-4000-8000-000000000003',
      inputGeneration: 1,
      inputRevision,
      inputContentUpdatedAt: input.picksBase.contentUpdatedAt,
    },
  ];
  const payload = { [String(input.entryId)]: input };
  const indexPayload = canonicalJson(index);
  const payloadValue = canonicalJson(payload);
  const packed = { index, payload };
  const checkpointManifest: LeagueLiveManifest = {
    ...manifest(),
    state: 'FINALIZED',
    times: {
      ...manifest().times,
      checkpointedAt: '2026-08-30T00:00:02.000Z',
    },
    items: {
      index: {
        ...manifest().items.index,
        bytes: Buffer.byteLength(indexPayload, 'utf8'),
        sha256: contentHash(index),
      },
      payload: {
        ...manifest().items.payload,
        count: 1,
        bytes: Buffer.byteLength(payloadValue, 'utf8'),
        sha256: contentHash(payload),
      },
    },
  };
  return {
    input,
    inputRevision,
    checkpointManifest,
    index,
    payload,
    proof: {
      publicationId: checkpointManifest.publicationId,
      generation: checkpointManifest.generation,
      state: checkpointManifest.state,
      rowCount: index.length,
      payloadBytes: Buffer.byteLength(canonicalJson(packed), 'utf8'),
      payloadSha256: contentHash(packed),
    },
  };
}

const manifest = (): LeagueLiveManifest => ({
  contractVersion: 'live-points-v2',
  publicationId: '00000000-0000-4000-8000-000000000001',
  generation: 1,
  season: scope.season,
  eventId: scope.eventId,
  tournamentId: scope.tournamentId,
  scope: scope.scope,
  state: 'LIVE_ACTIVE',
  globalRef: {
    publicationId: '00000000-0000-4000-8000-000000000002',
    generation: 7,
  },
  revisions: {
    roster: revision,
    scoreCore: revision,
    fixtureIdentity: revision,
    entryInputSet: revision,
    identity: revision,
    officialRank: revision,
    rules: revision,
    algorithm: revision,
    schedule: null,
    averageSide: null,
    content: revision,
  },
  times: {
    sourceCheckedAt: '2026-08-30T00:00:00.000Z',
    contentUpdatedAt: '2026-08-30T00:00:00.000Z',
    publishedAt: '2026-08-30T00:00:01.000Z',
    checkpointedAt: null,
    expectedNextCheckAt: '2026-08-30T00:00:30.000Z',
  },
  counts: { expected: 1, published: 1, ready: 1, noPicks: 0 },
  items: {
    index: {
      name: 'index',
      key: liveLeagueV2ItemKey(scope, 1, 'index'),
      type: 'string',
      count: 1,
      bytes: 2,
      sha256: revision,
    },
    payload: {
      name: 'payload',
      key: liveLeagueV2ItemKey(scope, 1, 'payload'),
      type: 'string',
      count: 1,
      bytes: 2,
      sha256: revision,
    },
  },
});

function classicRetentionFixture() {
  const fixture = completeClassicCheckpointFixture();
  const global = {
    contractVersion: 'live-points-v2',
    publicationId: fixture.checkpointManifest.globalRef.publicationId,
    generation: fixture.checkpointManifest.globalRef.generation,
    season: scope.season,
    eventId: scope.eventId,
    state: 'FINALIZED',
    sourceCheckedAt: fixture.checkpointManifest.times.sourceCheckedAt,
    revisions: {
      scoreCore: { revision: 'b'.repeat(64), contentUpdatedAt: '2026-08-30T00:00:00.000Z' },
      fixtureIdentity: {
        revision: 'c'.repeat(64),
        contentUpdatedAt: '2026-08-30T00:00:00.000Z',
      },
      rules: { revision: 'f'.repeat(64), contentUpdatedAt: '2026-08-30T00:00:00.000Z' },
    },
  } as unknown as LivePublicationV2;
  const roster: ClassicRoster = {
    tournamentId: scope.tournamentId,
    expectedEntryCount: 2,
    rows: [
      {
        tournamentId: scope.tournamentId,
        expectedEntryCount: 2,
        entryId: fixture.input.entryId,
        entryName: 'Entry 101',
        playerName: 'Player 101',
        region: null,
        startedEvent: null,
        overallPoints: 100,
        overallRank: 10,
        eventOverallRank: 10,
        bank: 0,
        teamValue: 1000,
        totalTransfers: 0,
        lastEventId: null,
        lastOverallPoints: null,
        lastOverallRank: null,
        lastTeamValue: null,
        lastBank: null,
        profileSourceCheckedAt: '2026-08-30T00:00:01.000Z',
        finalizationAt: '2026-08-30T00:00:00.000Z',
      },
      {
        tournamentId: scope.tournamentId,
        expectedEntryCount: 2,
        entryId: 202,
        entryName: 'Entry 202',
        playerName: 'Player 202',
        region: null,
        startedEvent: 2,
        overallPoints: 0,
        overallRank: null,
        eventOverallRank: null,
        bank: 0,
        teamValue: 1000,
        totalTransfers: 0,
        lastEventId: null,
        lastOverallPoints: null,
        lastOverallRank: null,
        lastTeamValue: null,
        lastBank: null,
        profileSourceCheckedAt: null,
        finalizationAt: '2026-08-30T00:00:00.000Z',
      },
    ],
  };
  const inputRead = {
    publication: {
      contractVersion: 'live-points-v2',
      publicationId: '00000000-0000-4000-8000-000000000003',
      generation: 1,
      season: scope.season,
      eventId: scope.eventId,
      entryId: fixture.input.entryId,
      state: 'FINAL',
    },
    input: fixture.input,
    servedFrom: 'REDIS_CURRENT',
  } as unknown as EntryLivePublicationRead;
  const inputs = new Map([[fixture.input.entryId, inputRead]]);
  const content = buildClassicPublicationContentV2(scope.eventId, global, roster, inputs);
  if (!content) throw new Error('Classic retention fixture did not build');
  const active = {
    publication: {
      ...fixture.checkpointManifest,
      globalRef: { publicationId: global.publicationId, generation: global.generation },
      revisions: content.revisions,
      counts: content.counts,
      times: {
        ...fixture.checkpointManifest.times,
        sourceCheckedAt: global.sourceCheckedAt,
        checkpointedAt: null,
      },
      items: {
        index: { ...fixture.checkpointManifest.items.index, count: content.index.length },
        payload: {
          ...fixture.checkpointManifest.items.payload,
          count: Object.keys(content.payload).length,
        },
      },
    },
    index: content.index,
    payload: content.payload,
    servedFrom: 'REDIS_CURRENT',
  } as LeagueLiveRead;
  return { global, roster, inputs, content, active };
}

const h2hManifest = (): LeagueLiveManifest => {
  const base = manifest();
  const h2hScope: LeagueLiveScope = {
    season: scope.season,
    eventId: scope.eventId,
    tournamentId: scope.tournamentId,
    scope: 'H2H_HEAD',
  };
  return {
    ...base,
    scope: h2hScope.scope,
    counts: { expected: 1, published: 1, ready: 0, noPicks: 0 },
    items: {
      index: {
        ...base.items.index,
        key: liveLeagueV2ItemKey(h2hScope, 1, 'index'),
        count: 1,
      },
      payload: {
        ...base.items.payload,
        key: liveLeagueV2ItemKey(h2hScope, 1, 'payload'),
        count: 1,
      },
    },
  };
};

describe('Live League V2 manifest contract', () => {
  test('returns a bounded checkpoint batch instead of aborting on oversized scans', async () => {
    const keys = Array.from(
      { length: 513 },
      (_, index) =>
        `llm:data:v2:fpl:league-live:${scope.season}:${index + 1}:3:classic:checkpoint-desired`,
    );
    const redis = {
      get: async () => null,
      set: async () => 'OK',
      del: async () => 1,
      scan: async () => ['0', keys] as [string, string[]],
    } as unknown as NonNullable<Parameters<typeof listLiveLeagueCheckpointDesiredScopesV2>[1]>;

    await expect(
      listLiveLeagueCheckpointDesiredScopesV2(scope.season, redis),
    ).resolves.toHaveLength(512);
  });

  test('parses only exact V2 checkpoint desired scopes', () => {
    expect(
      parseLiveLeagueCheckpointScopeV2(
        'llm:data:v2:fpl:league-live:2627:1:3:classic:checkpoint-desired',
        '2627',
      ),
    ).toEqual({ season: '2627', eventId: 1, tournamentId: 3, scope: 'CLASSIC' });
    expect(
      parseLiveLeagueCheckpointScopeV2(
        'llm:data:v2:fpl:league-live:2627:1:3:h2h-head:checkpoint-desired',
        '2627',
      ),
    ).toEqual({ season: '2627', eventId: 1, tournamentId: 3, scope: 'H2H_HEAD' });
    expect(
      parseLiveLeagueCheckpointScopeV2(
        'llm:data:v2:fpl:league-live:2627:1:3:h2h-match-7:checkpoint-desired',
        '2627',
      ),
    ).toBeNull();
    expect(
      parseLiveLeagueCheckpointScopeV2(
        'llm:data:v1:fpl:league-live:2627:1:3:classic:checkpoint-desired',
        '2627',
      ),
    ).toBeNull();
  });

  test('accepts a complete Classic publication with exact item keys', () => {
    const value = parseLiveLeaguePublicationV2Manifest(JSON.stringify(manifest()), scope);
    expect(value).toMatchObject({
      publicationId: '00000000-0000-4000-8000-000000000001',
      generation: 1,
      counts: { expected: 1, published: 1, ready: 1, noPicks: 0 },
    });
  });

  test('rejects a manifest that advertises a partial Classic candidate', () => {
    const partial = {
      ...manifest(),
      counts: { expected: 1, published: 0, ready: 0, noPicks: 0 },
    };
    expect(parseLiveLeaguePublicationV2Manifest(JSON.stringify(partial), scope)).toBeNull();
  });

  test('rejects an item descriptor that points outside its generation', () => {
    const invalid = {
      ...manifest(),
      items: {
        ...manifest().items,
        index: {
          ...manifest().items.index,
          key: liveLeagueV2ItemKey(scope, 2, 'index'),
        },
      },
    };
    expect(parseLiveLeaguePublicationV2Manifest(JSON.stringify(invalid), scope)).toBeNull();
  });

  test('rejects over-limit Redis manifest metadata before reading its payload', () => {
    const tooManyEntries = {
      ...manifest(),
      counts: {
        expected: LIVE_LEAGUE_MAX_ENTRIES + 1,
        published: LIVE_LEAGUE_MAX_ENTRIES + 1,
        ready: LIVE_LEAGUE_MAX_ENTRIES + 1,
        noPicks: 0,
      },
    };
    expect(parseLiveLeaguePublicationV2Manifest(JSON.stringify(tooManyEntries), scope)).toBeNull();

    const oversizedIndex = {
      ...manifest(),
      items: {
        ...manifest().items,
        index: { ...manifest().items.index, bytes: LIVE_LEAGUE_MAX_INDEX_BYTES + 1 },
      },
    };
    expect(parseLiveLeaguePublicationV2Manifest(JSON.stringify(oversizedIndex), scope)).toBeNull();

    const oversizedPayload = {
      ...manifest(),
      items: {
        ...manifest().items,
        payload: { ...manifest().items.payload, bytes: LIVE_LEAGUE_MAX_PAYLOAD_BYTES + 1 },
      },
    };
    expect(
      parseLiveLeaguePublicationV2Manifest(JSON.stringify(oversizedPayload), scope),
    ).toBeNull();
  });

  test('rejects an invalid publication contract version', () => {
    const invalid = { ...manifest(), contractVersion: 'live-points-v1' };
    expect(parseLiveLeaguePublicationV2Manifest(JSON.stringify(invalid), scope)).toBeNull();
  });

  test('rejects a manifest with a missing nullable revision field', () => {
    const invalid = structuredClone(manifest()) as Record<string, unknown>;
    const revisions = { ...(invalid.revisions as Record<string, unknown>) };
    delete revisions.schedule;
    invalid.revisions = revisions;
    expect(parseLiveLeaguePublicationV2Manifest(JSON.stringify(invalid), scope)).toBeNull();
  });

  test('validates a finalized checkpoint beyond its FINALIZED state column', () => {
    const fixture = completeClassicCheckpointFixture();
    expect(
      validateLiveLeaguePublicationV2Checkpoint(
        scope,
        fixture.checkpointManifest,
        fixture.index,
        fixture.payload,
        fixture.proof,
      ),
    ).toBe(true);

    const corruptPayload = {
      ...fixture.payload,
      '999': fixture.payload['101'],
    };
    expect(
      validateLiveLeaguePublicationV2Checkpoint(
        scope,
        fixture.checkpointManifest,
        fixture.index,
        corruptPayload,
        fixture.proof,
      ),
    ).toBe(false);

    const incompletePayload = {
      ...fixture.payload,
      '101': {
        ...(fixture.payload['101'] as Record<string, unknown>),
        finalResult: null,
      },
    };
    expect(
      validateLiveLeaguePublicationV2Checkpoint(
        scope,
        fixture.checkpointManifest,
        fixture.index,
        incompletePayload,
        fixture.proof,
      ),
    ).toBe(false);
  });

  test('uses the same final payload fence for Redis reads and new candidates', () => {
    const fixture = completeClassicCheckpointFixture();
    expect(
      validateLiveLeaguePublicationV2Payload(
        scope,
        fixture.checkpointManifest,
        fixture.index,
        fixture.payload,
      ),
    ).toBe(true);
    expect(
      validateLiveLeaguePublicationV2Payload(scope, fixture.checkpointManifest, fixture.index, {
        ...fixture.payload,
        '101': {
          ...(fixture.payload['101'] as Record<string, unknown>),
          finalResult: null,
        },
      }),
    ).toBe(false);

    expect(
      validateLiveLeaguePublicationV2Payload(
        scope,
        { ...fixture.checkpointManifest, state: 'LIVE_ACTIVE' },
        fixture.index,
        fixture.payload,
      ),
    ).toBe(false);
  });

  test('binds H2H item counts and no-picks metadata to the payload', () => {
    const h2hScope: LeagueLiveScope = {
      season: scope.season,
      eventId: scope.eventId,
      tournamentId: scope.tournamentId,
      scope: 'H2H_HEAD',
    };
    const h2h = h2hManifest();
    const index = [
      {
        matchId: 501,
        eventId: scope.eventId,
        groupId: 1,
        sourceOrder: 0,
        phase: 'REGULAR' as const,
        availability: 'PENDING' as const,
        homeEntryId: 101,
        awayEntryId: null,
      },
    ];
    const payload = {
      '501': {
        contractVersion: 'live-points-v2' as const,
        season: scope.season,
        eventId: scope.eventId,
        tournamentId: scope.tournamentId,
        officialMatchId: 501,
        groupId: 1,
        sourceOrder: 0,
        phase: 'REGULAR' as const,
        knockoutName: null,
        tiebreak: null,
        isBye: false,
        state: 'PENDING' as const,
        sourceCheckedAt: h2h.times.sourceCheckedAt,
        globalRef: h2h.globalRef,
        home: {
          entryId: 101,
          entryName: 'Entry 101',
          playerName: 'Manager',
          isAverage: false,
          officialNetPoints: null,
          inputPublicationId: null,
          inputGeneration: null,
          inputRevision: null,
          inputContentUpdatedAt: null,
          input: null,
        },
        away: {
          entryId: null,
          entryName: 'Average',
          playerName: null,
          isAverage: true,
          officialNetPoints: null,
          inputPublicationId: null,
          inputGeneration: null,
          inputRevision: null,
          inputContentUpdatedAt: null,
          input: null,
        },
      },
    };

    expect(validateLiveLeaguePublicationV2Payload(h2hScope, h2h, index, payload)).toBe(true);
    expect(
      validateLiveLeaguePublicationV2Payload(
        h2hScope,
        { ...h2h, counts: { ...h2h.counts, ready: 1 } },
        index,
        payload,
      ),
    ).toBe(false);
    expect(
      validateLiveLeaguePublicationV2Payload(
        h2hScope,
        { ...h2h, items: { ...h2h.items, index: { ...h2h.items.index, count: 2 } } },
        index,
        payload,
      ),
    ).toBe(false);
    expect(
      validateLiveLeaguePublicationV2Payload(
        h2hScope,
        { ...h2h, items: { ...h2h.items, payload: { ...h2h.items.payload, count: 2 } } },
        index,
        payload,
      ),
    ).toBe(false);
    expect(
      validateLiveLeaguePublicationV2Payload(
        h2hScope,
        { ...h2h, counts: { ...h2h.counts, noPicks: 1 } },
        index,
        payload,
      ),
    ).toBe(false);
  });

  test('accepts finalized group-stage standings coverage during knockout', () => {
    const standingsScope: LeagueLiveScope = {
      season: scope.season,
      eventId: 13,
      tournamentId: scope.tournamentId,
      scope: 'H2H_STANDINGS',
    };
    const base = h2hManifest();
    const standingsManifest: LeagueLiveManifest = {
      ...base,
      eventId: standingsScope.eventId,
      scope: standingsScope.scope,
      state: 'FINALIZED',
      verifiedStandingsCoverageEventId: 10,
      counts: { expected: 1, published: 1, ready: 1, noPicks: 0 },
      items: {
        index: {
          ...base.items.index,
          key: liveLeagueV2ItemKey(standingsScope, 1, 'index'),
        },
        payload: {
          ...base.items.payload,
          key: liveLeagueV2ItemKey(standingsScope, 1, 'payload'),
        },
      },
    };
    const index = [{ entryId: 101, availability: 'READY' as const }];
    const payload = {
      standings: {
        contractVersion: 'live-points-v2' as const,
        season: standingsScope.season,
        eventId: standingsScope.eventId,
        tournamentId: standingsScope.tournamentId,
        throughEventId: 10,
        state: 'READY' as const,
        sourceCheckedAt: '2026-08-30T00:00:00.000Z',
        rows: [
          {
            entryId: 101,
            entryName: 'Entry 101',
            playerName: 'Player 101',
            rank: 1,
            matchPoints: 3,
            played: 1,
            won: 1,
            drawn: 0,
            lost: 0,
            pointsFor: 50,
          },
        ],
      },
    };

    expect(
      validateLiveLeaguePublicationV2Payload(standingsScope, standingsManifest, index, payload),
    ).toBe(true);

    const unverifiedManifest = { ...standingsManifest };
    delete unverifiedManifest.verifiedStandingsCoverageEventId;
    expect(
      validateLiveLeaguePublicationV2Payload(standingsScope, unverifiedManifest, index, payload),
    ).toBe(false);
  });

  test('reports Redis read failures to bounded callers', async () => {
    const error = new Error('redis read failed');
    let getCalls = 0;
    const failures: unknown[] = [];
    const redis = {
      get: async () => {
        getCalls += 1;
        if (getCalls === 1) throw error;
        return null;
      },
    } as unknown as Redis;

    await expect(
      readLiveLeaguePublicationV2(scope, redis, {
        onInfrastructureFailure: (observed) => failures.push(observed),
      }),
    ).resolves.toBeNull();
    expect(getCalls).toBe(2);
    expect(failures).toEqual([error]);
  });

  test('does not compare timestamps owned by different clocks', () => {
    const fixture = completeClassicCheckpointFixture();
    const skewedManifest = {
      ...fixture.checkpointManifest,
      times: {
        ...fixture.checkpointManifest.times,
        sourceCheckedAt: '2026-08-30T00:00:05.000Z',
        contentUpdatedAt: '2026-08-30T00:00:06.000Z',
        publishedAt: '2026-08-30T00:00:02.000Z',
        checkpointedAt: '2026-08-30T00:00:01.000Z',
      },
    };
    expect(
      validateLiveLeaguePublicationV2Checkpoint(
        scope,
        skewedManifest,
        fixture.index,
        fixture.payload,
        fixture.proof,
      ),
    ).toBe(true);
  });
});

describe('Live League V2 checkpoint cadence', () => {
  test('coalesces a new non-boundary publication until its due time', () => {
    const read = {
      publication: {
        ...manifest(),
        times: {
          ...manifest().times,
          checkpointedAt: new Date(Date.now() - 11 * 60_000).toISOString(),
        },
      },
      index: [],
      payload: {},
      servedFrom: 'REDIS_CURRENT',
    } as LeagueLiveRead;
    expect(
      liveLeagueCheckpointIsDue(read, false, new Date(Date.now() + 60_000).toISOString()),
    ).toBe(false);
    expect(liveLeagueCheckpointIsDue(read)).toBe(true);
  });
});

describe('Live League V2 checkpoint transaction contract', () => {
  test('reports transaction failures to the caller without changing the boolean contract', async () => {
    const failure = new Error('lock timeout');
    let observed: unknown;
    const db = {
      transaction: async () => {
        throw failure;
      },
    } as never;

    await expect(
      checkpointLiveLeaguePublicationV2(
        { publication: manifest(), index: [], payload: {}, servedFrom: 'REDIS_CURRENT' },
        db,
        {
          onInfrastructureFailure: (error) => {
            observed = error;
          },
        },
      ),
    ).resolves.toBe(false);
    expect(observed).toBe(failure);
  });

  test('gives large JSONB writes a bounded budget without binding payloads twice', () => {
    expect(checkpointServiceSource).toContain(String.raw`SET LOCAL lock_timeout = '2s'`);
    expect(checkpointServiceSource).toContain(String.raw`SET LOCAL statement_timeout = '20s'`);

    const checkpointStart = checkpointServiceSource.indexOf(
      'export async function checkpointLiveLeaguePublicationV2',
    );
    const conflictStart = checkpointServiceSource.indexOf('.onConflictDoUpdate({', checkpointStart);
    const conflictEnd = checkpointServiceSource.indexOf('.returning(', conflictStart);
    expect(checkpointStart).toBeGreaterThanOrEqual(0);
    expect(conflictStart).toBeGreaterThan(checkpointStart);
    expect(conflictEnd).toBeGreaterThan(conflictStart);

    const conflictClause = checkpointServiceSource.slice(conflictStart, conflictEnd);
    expect(conflictClause).toContain('manifest: sql`excluded.manifest`');
    expect(conflictClause).toContain('indexPayload: sql`excluded.index_payload`');
    expect(conflictClause).toContain('payload: sql`excluded.payload`');
    const singleQuote = String.fromCharCode(39);
    expect(conflictClause).toContain(
      ['manifest}->', 'revisions', ' = excluded.manifest->', 'revisions', ''].join(singleQuote),
    );
    expect(conflictClause).toContain(
      ['manifest}->', 'counts', ' = excluded.manifest->', 'counts', ''].join(singleQuote),
    );
    expect(conflictClause).not.toContain('values.manifest');
    expect(conflictClause).not.toContain('values.indexPayload');
    expect(conflictClause).not.toContain('values.payload');
  });

  test('normalizes provider rank zero before strict publication validation', () => {
    expect(publicationServiceSource).toContain('NULLIF(entry.overall_rank, 0)');
  });

  test('advances only validated FINAL checkpoints with a monotonic generation', () => {
    expect(checkpointServiceSource).toContain('candidateIsValidFinalized');
    expect(checkpointServiceSource).toContain(String.raw`excluded.state = 'FINALIZED'`);
    expect(checkpointServiceSource).toContain('generationCompatible');
    expect(checkpointServiceSource).toContain('isLiveLeagueCheckpointGenerationCompatible');
    expect(checkpointServiceSource).toContain('sameFinalizedPublicationContent');
    expect(checkpointServiceSource).toContain('isSafeFinalizedClassicRosterExpansion');
    expect(checkpointServiceSource).toContain('allowFinalizedClassicSuccessor');
    expect(checkpointServiceSource).toContain(
      'current.publicationId === read.publication.publicationId',
    );
  });
});

describe('Live League V2 checkpoint generation fence', () => {
  const candidate = { generation: 4, publicationId: 'candidate' };

  test('allows an idempotent retry for the same publication generation', () => {
    expect(
      isLiveLeagueCheckpointGenerationCompatible(
        { generation: 4, publicationId: 'candidate' },
        candidate,
      ),
    ).toBe(true);
  });

  test('rejects an identity conflict or an older candidate at the same scope', () => {
    expect(
      isLiveLeagueCheckpointGenerationCompatible(
        { generation: 4, publicationId: 'other' },
        candidate,
      ),
    ).toBe(false);
    expect(
      isLiveLeagueCheckpointGenerationCompatible(
        { generation: 5, publicationId: 'newer' },
        candidate,
      ),
    ).toBe(false);
    expect(
      isLiveLeagueCheckpointGenerationCompatible(
        { generation: 3, publicationId: 'older' },
        candidate,
      ),
    ).toBe(true);
  });
});

describe('Live League V2 finalized Classic rank correction fence', () => {
  test('permits only ranks to change inside the exact finalized score and roster unit', () => {
    const fixture = classicRetentionFixture();
    const persisted = {
      state: 'FINALIZED',
      manifest: fixture.active.publication,
      rowCount: fixture.active.index.length,
      indexPayload: fixture.active.index,
      payload: fixture.active.payload,
    };
    const read: LeagueLiveRead = {
      ...fixture.active,
      index: fixture.active.index.map((row) =>
        'overallRank' in row && row.entryId === 101 ? { ...row, overallRank: 11 } : row,
      ),
    };
    expect(isSafeFinalizedClassicRankCorrection(read, persisted)).toBe(true);
    expect(isSafeFinalizedClassicRankCorrection(fixture.active, persisted)).toBe(false);
    expect(
      isSafeFinalizedClassicRankCorrection(
        { ...read, index: [...read.index, read.index[0]] },
        persisted,
      ),
    ).toBe(false);
    expect(
      isSafeFinalizedClassicRankCorrection(
        {
          ...read,
          index: read.index.map((row) => ('teamValue' in row ? { ...row, teamValue: 9999 } : row)),
        },
        persisted,
      ),
    ).toBe(false);
    expect(
      isSafeFinalizedClassicRankCorrection(
        { ...read, payload: { ...read.payload, '101': { changed: true } } },
        persisted,
      ),
    ).toBe(false);
    expect(
      isSafeFinalizedClassicRankCorrection(
        { ...read, publication: { ...read.publication, state: 'LIVE_ACTIVE' } },
        persisted,
      ),
    ).toBe(false);
    expect(
      isSafeFinalizedClassicRankCorrection(
        {
          ...read,
          publication: {
            ...read.publication,
            globalRef: { ...read.publication.globalRef, generation: 999 },
          },
        },
        persisted,
      ),
    ).toBe(false);
    expect(
      isSafeFinalizedClassicRankCorrection(
        {
          ...read,
          publication: {
            ...read.publication,
            revisions: { ...read.publication.revisions, scoreCore: '0'.repeat(64) },
          },
        },
        persisted,
      ),
    ).toBe(false);
  });
});

describe('Live League V2 Classic finalized roster successor fence', () => {
  function successorFixture(newEntryId = 202) {
    const base = completeClassicCheckpointFixture();
    const oldRow = base.index[0];
    const newRow = { ...oldRow, entryId: newEntryId, entryName: `Entry ${newEntryId}` };
    const successorPublication: LeagueLiveManifest = {
      ...base.checkpointManifest,
      publicationId: '00000000-0000-4000-8000-000000000202',
      generation: base.checkpointManifest.generation + 1,
      revisions: { ...base.checkpointManifest.revisions, roster: 'b'.repeat(64) },
      counts: { expected: 2, published: 2, ready: 2, noPicks: 0 },
      items: {
        index: { ...base.checkpointManifest.items.index, count: 2 },
        payload: { ...base.checkpointManifest.items.payload, count: 2 },
      },
    };
    return {
      persisted: {
        state: 'FINALIZED',
        manifest: base.checkpointManifest,
        rowCount: base.index.length,
        indexPayload: base.index,
        payload: base.payload,
      },
      read: {
        publication: successorPublication,
        index: [oldRow, newRow],
        payload: { ...base.payload, [String(newEntryId)]: { entryId: newEntryId } },
        servedFrom: 'REDIS_CURRENT' as const,
      } as LeagueLiveRead,
    };
  }

  test('allows a complete append-only successor with the same rows by entry ID', () => {
    const fixture = successorFixture();
    expect(isSafeFinalizedClassicRosterExpansion(fixture.read, fixture.persisted)).toBe(true);
  });

  test('allows a lower-ID insertion without treating existing rows as changed', () => {
    const fixture = successorFixture(50);
    const insertedBeforeRead: LeagueLiveRead = {
      ...fixture.read,
      index: [fixture.read.index[1], fixture.read.index[0]],
    };
    expect(isSafeFinalizedClassicRosterExpansion(insertedBeforeRead, fixture.persisted)).toBe(true);
  });

  test('allows cohort-derived rank changes for existing rows', () => {
    const fixture = successorFixture();
    const previousRow = { ...fixture.read.index[0], lastOverallRank: 12 };
    const rankedSuccessor: LeagueLiveRead = {
      ...fixture.read,
      index: [{ ...previousRow, overallRank: 9, lastOverallRank: 10 }, fixture.read.index[1]],
    };
    const persisted = {
      ...fixture.persisted,
      indexPayload: [previousRow],
    };
    expect(isSafeFinalizedClassicRosterExpansion(rankedSuccessor, persisted)).toBe(true);
  });

  test('rejects a rank disappearance or invalid rank transition', () => {
    const fixture = successorFixture();
    const missingRank: LeagueLiveRead = {
      ...fixture.read,
      index: [{ ...fixture.read.index[0], overallRank: null }, fixture.read.index[1]],
    };
    expect(isSafeFinalizedClassicRosterExpansion(missingRank, fixture.persisted)).toBe(false);

    const newlyRanked: LeagueLiveRead = {
      ...fixture.read,
      index: [{ ...fixture.read.index[0], lastOverallRank: 11 }, fixture.read.index[1]],
    };
    expect(isSafeFinalizedClassicRosterExpansion(newlyRanked, fixture.persisted)).toBe(false);
  });

  test('rejects changed, removed, or duplicate persisted rows', () => {
    const changed = successorFixture();
    const changedRead: LeagueLiveRead = {
      ...changed.read,
      index: [{ ...changed.read.index[0], entryName: 'changed' }, changed.read.index[1]],
    };
    expect(isSafeFinalizedClassicRosterExpansion(changedRead, changed.persisted)).toBe(false);

    const removed = successorFixture();
    const removedRead: LeagueLiveRead = { ...removed.read, index: [removed.read.index[0]] };
    expect(isSafeFinalizedClassicRosterExpansion(removedRead, removed.persisted)).toBe(false);

    const duplicate = successorFixture();
    const duplicateRead: LeagueLiveRead = {
      ...duplicate.read,
      index: [duplicate.read.index[0], duplicate.read.index[0]],
    };
    expect(isSafeFinalizedClassicRosterExpansion(duplicateRead, duplicate.persisted)).toBe(false);
  });

  test('rejects a successor from a different global publication', () => {
    const fixture = successorFixture();
    const changedPublication: LeagueLiveManifest = {
      ...fixture.read.publication,
      globalRef: {
        ...fixture.read.publication.globalRef,
        generation: fixture.read.publication.globalRef.generation + 1,
      },
    };
    const changedRead: LeagueLiveRead = { ...fixture.read, publication: changedPublication };
    expect(isSafeFinalizedClassicRosterExpansion(changedRead, fixture.persisted)).toBe(false);
  });
});

describe('Live League V2 Classic final-retention checkpoint recovery', () => {
  test('retains a board until Assistant Manager facts match the global revision', () => {
    const fixture = classicRetentionFixture();
    const current = fixture.inputs.values().next().value as EntryLivePublicationRead | undefined;
    if (!current) throw new Error('Classic retention fixture is missing its input');
    const baseInput = current.input;
    const managerInput = {
      ...baseInput,
      picksBase: {
        ...baseInput.picksBase,
        chip: 'manager' as const,
        assistantManagerPoints: {
          points: 1,
          livePublicationId: '00000000-0000-4000-8000-000000000099',
          liveGeneration: fixture.global.generation,
          liveScoreCoreRevision: fixture.global.revisions.scoreCore.revision,
        },
      },
    };
    const managerInputs = new Map([
      [baseInput.entryId, { ...current, input: managerInput } as EntryLivePublicationRead],
    ]);
    expect(
      buildClassicPublicationContentV2(
        scope.eventId,
        fixture.global,
        fixture.roster,
        managerInputs,
      ),
    ).toBeNull();

    const currentManagerInputs = new Map([
      [
        baseInput.entryId,
        {
          ...current,
          input: {
            ...managerInput,
            picksBase: {
              ...managerInput.picksBase,
              assistantManagerPoints: {
                ...managerInput.picksBase.assistantManagerPoints,
                livePublicationId: fixture.global.publicationId,
              },
            },
          },
        } as EntryLivePublicationRead,
      ],
    ]);
    expect(
      buildClassicPublicationContentV2(
        scope.eventId,
        fixture.global,
        fixture.roster,
        currentManagerInputs,
      ),
    ).not.toBeNull();
  });

  test('binds settled ranks to the scored gameweek and keeps live profile ranks provisional', () => {
    const fixture = classicRetentionFixture();
    const roster: ClassicRoster = {
      ...fixture.roster,
      rows: fixture.roster.rows.map((row) =>
        row.entryId === 101 ? { ...row, overallRank: 2251202, eventOverallRank: 2251219 } : row,
      ),
    };
    const final = buildClassicPublicationContentV2(
      scope.eventId,
      fixture.global,
      roster,
      fixture.inputs,
    );
    const live = buildClassicPublicationContentV2(
      scope.eventId,
      { ...fixture.global, state: 'LIVE_ACTIVE' },
      roster,
      fixture.inputs,
    );
    expect(final?.index.find((row) => row.entryId === 101)?.overallRank).toBe(2251219);
    expect(live?.index.find((row) => row.entryId === 101)?.overallRank).toBe(2251202);
    expect(final?.revisions.officialRank).not.toBe(live?.revisions.officialRank);
  });

  test('keeps a settled pre-entry row unranked instead of publishing its backfill sentinel', () => {
    const fixture = classicRetentionFixture();
    const roster: ClassicRoster = {
      ...fixture.roster,
      rows: fixture.roster.rows.map((row) =>
        row.entryId === 202 ? { ...row, overallRank: 500, eventOverallRank: 2_147_483_647 } : row,
      ),
    };
    const final = buildClassicPublicationContentV2(
      scope.eventId,
      fixture.global,
      roster,
      fixture.inputs,
    );
    const provisional = buildClassicPublicationContentV2(
      scope.eventId,
      { ...fixture.global, state: 'LIVE_ACTIVE' },
      roster,
      fixture.inputs,
    );
    expect(final?.index.find((row) => row.entryId === 202)).toMatchObject({
      availability: 'NO_PICKS',
      overallRank: null,
    });
    expect(provisional?.index.find((row) => row.entryId === 202)?.overallRank).toBe(500);
  });

  test('does not substitute a current profile rank for an unranked settled result', () => {
    const fixture = classicRetentionFixture();
    const roster: ClassicRoster = {
      ...fixture.roster,
      rows: fixture.roster.rows.map((row) =>
        row.entryId === 101 ? { ...row, overallRank: 10, eventOverallRank: null } : row,
      ),
    };
    const content = buildClassicPublicationContentV2(
      scope.eventId,
      fixture.global,
      roster,
      fixture.inputs,
    );
    expect(content?.index.find((row) => row.entryId === 101)?.overallRank).toBeNull();
  });

  test('preserves the ordinary provisional publisher acceptance rules', () => {
    const fixture = classicRetentionFixture();
    const provisionalGlobal = { ...fixture.global, state: 'LIVE_ACTIVE' as const };

    expect(
      buildClassicPublicationContentV2(
        scope.eventId,
        provisionalGlobal,
        fixture.roster,
        fixture.inputs,
      ),
    ).not.toBeNull();
  });

  test('rebuilds the exact final board from current Redis inputs and canonical roster facts', () => {
    const fixture = classicRetentionFixture();
    expect(fixture.content.counts).toEqual({
      expected: 2,
      published: 2,
      ready: 1,
      noPicks: 1,
    });
    expect(fixture.content.payload['202']).toBeNull();
    expect(
      isCanonicalFinalClassicPublicationForRetentionV2(
        scope,
        fixture.global,
        fixture.active,
        fixture.content,
      ),
    ).toBe(true);

    const heartbeatDrift = {
      ...fixture.active,
      publication: {
        ...fixture.active.publication,
        times: {
          ...fixture.active.publication.times,
          sourceCheckedAt: '2026-08-30T00:05:00.000Z',
        },
      },
    } as LeagueLiveRead;
    expect(
      isCanonicalFinalClassicPublicationForRetentionV2(
        scope,
        fixture.global,
        heartbeatDrift,
        fixture.content,
      ),
    ).toBe(true);
  });

  test('rejects previous-pointer inputs, stale profile evidence, and board drift', () => {
    const fixture = classicRetentionFixture();
    const previousInputs = new Map(
      [...fixture.inputs].map(([entryId, read]) => [
        entryId,
        { ...read, servedFrom: 'REDIS_PREVIOUS' as const },
      ]),
    );
    expect(
      buildClassicPublicationContentV2(
        scope.eventId,
        fixture.global,
        fixture.roster,
        previousInputs,
        { requireCurrentFinalInputs: true },
      ),
    ).toBeNull();

    const staleRoster: ClassicRoster = {
      ...fixture.roster,
      rows: fixture.roster.rows.map((row) =>
        row.entryId === 101 ? { ...row, profileSourceCheckedAt: '2026-08-29T23:59:59.999Z' } : row,
      ),
    };
    expect(
      buildClassicPublicationContentV2(scope.eventId, fixture.global, staleRoster, fixture.inputs),
    ).toBeNull();

    const drifted = {
      ...fixture.active,
      index: fixture.active.index.map((row) =>
        'entryId' in row && row.entryId === 101 ? { ...row, overallRank: 11 } : row,
      ),
    } as LeagueLiveRead;
    expect(
      isCanonicalFinalClassicPublicationForRetentionV2(
        scope,
        fixture.global,
        drifted,
        fixture.content,
      ),
    ).toBe(false);
  });

  test('keeps the checkpoint recovery path provider-free and mutation-bounded', () => {
    const start = publicationServiceSource.indexOf(
      'export async function restoreFinalClassicCheckpointForRetentionV2',
    );
    const end = publicationServiceSource.indexOf(
      '\n/**\n * Publishes complete Classic tournament boards',
      start,
    );
    const source = publicationServiceSource.slice(start, end);

    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    expect(source).toContain('findClassicRosters');
    expect(source).toContain('findClassicRosters(season, eventId, scope.tournamentId)');
    expect(source).toContain('readEntryLiveInputsV2');
    expect(source).toContain('publishLiveLeaguePublicationV2');
    expect(source).toContain('setLiveLeagueCheckpointDesiredV2');
    expect(source).toContain('reconcileLiveLeagueCheckpointV2');
    expect(source).not.toContain('rebuildFinalEntryLiveInputsV2');
    expect(source).not.toContain('enqueue');
    expect(source).not.toContain('provider');
  });
});

describe('Live League V2 H2H phase window', () => {
  test('does not block finalization before, between, or after configured phases', () => {
    const tournament = {
      groupStartedEventId: 1,
      groupEndedEventId: 10,
      knockoutStartedEventId: 13,
      knockoutEndedEventId: 14,
    };

    expect(isH2HTournamentPhaseActive(tournament, 0)).toBe(false);
    expect(isH2HTournamentPhaseActive(tournament, 5)).toBe(true);
    expect(isH2HTournamentPhaseActive(tournament, 11)).toBe(false);
    expect(isH2HTournamentPhaseActive(tournament, 13)).toBe(true);
    expect(isH2HTournamentPhaseActive(tournament, 15)).toBe(false);
  });

  test('keeps an unconfigured official schedule fail-closed', () => {
    expect(
      isH2HTournamentPhaseActive(
        {
          groupStartedEventId: null,
          groupEndedEventId: null,
          knockoutStartedEventId: null,
          knockoutEndedEventId: null,
        },
        6,
      ),
    ).toBe(true);
  });

  test('treats an open-ended phase start as active from the first event', () => {
    expect(
      isH2HTournamentPhaseActive(
        {
          groupStartedEventId: null,
          groupEndedEventId: 6,
          knockoutStartedEventId: null,
          knockoutEndedEventId: null,
        },
        6,
      ),
    ).toBe(true);
    expect(
      isH2HTournamentPhaseActive(
        {
          groupStartedEventId: null,
          groupEndedEventId: 6,
          knockoutStartedEventId: null,
          knockoutEndedEventId: null,
        },
        7,
      ),
    ).toBe(false);
  });
});

describe('Live League V2 H2H match-set completeness', () => {
  test('rejects a source set that drops a previously published match', () => {
    expect(hasExpectedH2HMatchSet([11, 12, 13], [11, 13])).toBe(false);
  });

  test('allows a newly observed match without accepting duplicate source rows', () => {
    expect(hasExpectedH2HMatchSet([11, 12], [11, 12, 13])).toBe(true);
    expect(hasExpectedH2HMatchSet([11, 12], [11, 12, 12])).toBe(false);
  });
});

describe('Live League V2 finalization freshness fences', () => {
  test('accepts source evidence at or after the event finalization boundary', () => {
    const boundary = '2026-08-30T00:00:00.000Z';
    expect(isTimestampAtOrAfter(boundary, boundary)).toBe(true);
    expect(
      isTimestampAtOrAfter('2026-08-30T08:00:00.123455+08:00', '2026-08-30T00:00:00.123456Z'),
    ).toBe(false);
    expect(
      isTimestampAtOrAfter('2026-08-30T08:00:00.123456+08:00', '2026-08-30T00:00:00.123456Z'),
    ).toBe(true);
    expect(isTimestampAtOrAfter('2026-08-30T00:00:01.000Z', boundary)).toBe(true);
  });

  test('rejects stale, missing, and invalid source evidence', () => {
    const boundary = '2026-08-30T00:00:00.000Z';
    expect(isTimestampAtOrAfter('2026-08-29T23:59:59.000Z', boundary)).toBe(false);
    expect(isTimestampAtOrAfter(null, boundary)).toBe(false);
    expect(isTimestampAtOrAfter('not-a-time', boundary)).toBe(false);
  });
});

describe('Live League V2 H2H final score fence', () => {
  test('requires an official score for every real side, including zero', () => {
    expect(hasCompleteH2HOfficialScores(101, 0, 202, 0)).toBe(true);
    expect(hasCompleteH2HOfficialScores(101, null, 202, 0)).toBe(false);
    expect(hasCompleteH2HOfficialScores(101, 0, 202, null)).toBe(false);
  });

  test('allows the missing score on a bye side with no entry', () => {
    expect(hasCompleteH2HOfficialScores(101, 42, null, null)).toBe(true);
  });

  test('does not require provider scores for a knockout bye', () => {
    expect(hasCompleteH2HOfficialScores(101, null, null, null, true)).toBe(true);
  });

  test('requires the official score for an Average side', () => {
    expect(hasCompleteH2HOfficialScores(101, 42, null, null, false, false, true)).toBe(false);
    expect(hasCompleteH2HOfficialScores(101, 42, null, 0, false, false, true)).toBe(true);
  });
});

describe('Live League V2 H2H match retention', () => {
  const payload = (state: 'READY' | 'PENDING' | 'ERROR') =>
    ({ state }) as Parameters<typeof selectRetainedH2HMatchPayload>[0] & {
      state: typeof state;
    };

  test('retains previous READY when active is a transient failure', () => {
    const active = payload('PENDING');
    const previous = payload('READY');

    expect(selectRetainedH2HMatchPayload(active, previous, payload('ERROR'))).toBe(previous);
  });

  test('uses active READY before previous READY', () => {
    const active = payload('READY');
    const previous = payload('READY');

    expect(selectRetainedH2HMatchPayload(active, previous, payload('ERROR'))).toBe(active);
  });

  test('keeps the final-retention repair path provider-free and scope-bounded', () => {
    const start = publicationServiceSource.indexOf(
      'export async function restoreFinalH2HMatchScopesForRetentionV2',
    );
    const end = publicationServiceSource.indexOf('\nfunction standingsPayload', start);
    const source = publicationServiceSource.slice(start, end);

    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    expect(source).toContain('findOfficialH2HMatches');
    expect(source).toContain('readEntryLiveInputsV2');
    expect(source).toContain('publishH2HMatch');
    expect(source).not.toContain('syncLiveH2HLeaguePublicationsV2');
    expect(source).not.toContain('enqueue');
    expect(source).not.toContain('refreshLiveLeagueProfiles');
  });

  test('keeps targeted H2H recovery on the caller Redis client through checkpointing', () => {
    const start = publicationServiceSource.indexOf('async function scheduleLeagueCheckpoint');
    const end = publicationServiceSource.indexOf('\nfunction maxIso', start);
    const source = publicationServiceSource.slice(start, end);

    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    expect(source).toContain('reconcileLiveLeagueCheckpointV2(scope, redis, {');
  });

  test('reports targeted H2H infrastructure failures to retention callers', () => {
    const start = publicationServiceSource.indexOf(
      'export async function syncLiveH2HLeaguePublicationsV2',
    );
    const end = publicationServiceSource.length;
    const source = publicationServiceSource.slice(start, end);

    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    expect(source).toContain('classifyDataError(error)');
    expect(source).toContain('infrastructureFailed');
    expect(source).toContain('databaseOptions.tournamentIds !== undefined');
    expect(source).toContain('{ propagateInfrastructureFailure }');
    expect(source).toContain('h2hScopes');
    expect(source).toContain('preservedHeadCheckpoint');
    expect(source).toContain('onInfrastructureFailure');
    expect(checkpointServiceSource).toContain('onInfrastructureFailure');
  });
});

describe('Live League V2 standings finalization helpers', () => {
  const tournament = {
    groupEndedEventId: 10,
    knockoutStartedEventId: 13,
  };

  test('uses the last group event as coverage during knockout', () => {
    expect(standingsCoverageEventId(tournament, 13)).toBe(10);
    expect(standingsCoverageEventId(tournament, 5)).toBe(5);
  });

  test('accepts group standings during knockout without requiring knockout throughEventId', () => {
    const boundary = '2026-08-30T00:00:00.000Z';
    expect(
      standingsFreshForFinalization(
        {
          expectedMatchCount: 10,
          completeMatchCount: 10,
          completeMissingSourceCount: 0,
          throughEventId: 10,
          currentEventOldestCompleteSourceCheckedAt: null,
        },
        13,
        tournament,
        boundary,
      ),
    ).toBe(true);
  });

  test('scopes freshness to the current event instead of historical minima', () => {
    const boundary = '2026-08-30T00:00:00.000Z';
    expect(
      standingsFreshForFinalization(
        {
          expectedMatchCount: 2,
          completeMatchCount: 2,
          completeMissingSourceCount: 0,
          throughEventId: 5,
          currentEventOldestCompleteSourceCheckedAt: '2026-08-30T00:00:01.000Z',
        },
        5,
        { groupEndedEventId: 10, knockoutStartedEventId: 13 },
        boundary,
      ),
    ).toBe(true);
    expect(
      standingsFreshForFinalization(
        {
          expectedMatchCount: 2,
          completeMatchCount: 2,
          completeMissingSourceCount: 0,
          throughEventId: 5,
          currentEventOldestCompleteSourceCheckedAt: '2026-08-29T23:59:59.000Z',
        },
        5,
        { groupEndedEventId: 10, knockoutStartedEventId: 13 },
        boundary,
      ),
    ).toBe(false);
  });

  test('projects current-event freshness through the standings query coverage', () => {
    const start = publicationServiceSource.indexOf('async function findOfficialH2HStandings');
    const end = publicationServiceSource.indexOf('\nfunction isoOrFallback', start);
    const source = publicationServiceSource.slice(start, end);

    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    expect(source).toContain('match_coverage."currentEventOldestCompleteSourceCheckedAt"');
    expect(source).toContain('coverage."currentEventOldestCompleteSourceCheckedAt"');
  });
});

describe('Live League V2 regular bye normalization', () => {
  test('normalizes producer Average bye sides to explicit Bye contract', () => {
    const side = h2hSide(null, null, null, true, true, null, undefined);
    expect(side).toEqual({
      entryId: null,
      entryName: 'Bye',
      playerName: null,
      isAverage: false,
      officialNetPoints: null,
      inputPublicationId: null,
      inputGeneration: null,
      inputRevision: null,
      inputContentUpdatedAt: null,
      input: null,
    });
  });

  test('accepts normalized bye payloads in the publication validator', () => {
    const matchScope: LeagueLiveScope = {
      season: scope.season,
      eventId: scope.eventId,
      tournamentId: scope.tournamentId,
      scope: 'H2H_MATCH',
      matchId: 7,
    };
    const manifest = {
      ...h2hManifest(),
      scope: 'H2H_MATCH' as const,
      matchId: 7,
      counts: { expected: 1, published: 1, ready: 0, noPicks: 0 },
      items: {
        index: {
          ...h2hManifest().items.index,
          key: liveLeagueV2ItemKey(matchScope, 1, 'index'),
          count: 1,
        },
        payload: {
          ...h2hManifest().items.payload,
          key: liveLeagueV2ItemKey(matchScope, 1, 'payload'),
          count: 1,
        },
      },
    };
    const home = h2hSide(101, 'Entry 101', 'Player 101', false, true, 42, undefined);
    const away = h2hSide(null, null, null, true, true, null, undefined);
    const payload = {
      contractVersion: 'live-points-v2' as const,
      season: manifest.season,
      eventId: manifest.eventId,
      tournamentId: manifest.tournamentId,
      officialMatchId: 7,
      groupId: 1,
      sourceOrder: 0,
      phase: 'REGULAR' as const,
      knockoutName: null,
      tiebreak: null,
      isBye: true,
      state: 'PENDING' as const,
      sourceCheckedAt: manifest.times.sourceCheckedAt,
      globalRef: manifest.globalRef,
      home,
      away,
    };
    expect(
      validateLiveLeaguePublicationV2Payload(
        matchScope,
        manifest,
        [
          {
            matchId: 7,
            eventId: manifest.eventId,
            groupId: 1,
            sourceOrder: 0,
            phase: 'REGULAR' as const,
            homeEntryId: 101,
            awayEntryId: null,
            availability: 'PENDING' as const,
          },
        ],
        { '7': payload },
      ),
    ).toBe(true);
  });
});

describe('Live League V2 checkpoint desired scan cursor', () => {
  test('preserves the scan cursor when a bounded batch fills before SCAN completes', async () => {
    const stored: Record<string, string> = {};
    let scanCalls = 0;
    const redis = {
      get: async (key: string) => stored[key] ?? null,
      set: async (key: string, value: string) => {
        stored[key] = value;
        return 'OK';
      },
      del: async (key: string) => {
        delete stored[key];
        return 1;
      },
      scan: async (cursor: string) => {
        scanCalls += 1;
        if (cursor === '0') {
          return [
            '42',
            Array.from(
              { length: 600 },
              (_, index) =>
                `llm:data:v2:fpl:league-live:${scope.season}:${index + 1}:3:classic:checkpoint-desired`,
            ),
          ] as [string, string[]];
        }
        return ['0', []] as [string, string[]];
      },
    } as unknown as NonNullable<Parameters<typeof listLiveLeagueCheckpointDesiredScopesV2>[1]>;

    await expect(
      listLiveLeagueCheckpointDesiredScopesV2(scope.season, redis),
    ).resolves.toHaveLength(512);
    await expect(readLiveLeagueCheckpointDesiredScanCursorV2(scope.season, redis)).resolves.toBe(
      '42',
    );

    scanCalls = 0;
    await expect(
      listLiveLeagueCheckpointDesiredScopesV2(scope.season, redis),
    ).resolves.toHaveLength(0);
    expect(scanCalls).toBe(1);
    await expect(readLiveLeagueCheckpointDesiredScanCursorV2(scope.season, redis)).resolves.toBe(
      null,
    );
  });
});
