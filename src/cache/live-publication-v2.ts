import { createHash, randomUUID } from 'node:crypto';

import type Redis from 'ioredis';

import type { EventLive } from '../domain/event-lives';
import { isFreshnessBoundaryNewer } from '../domain/freshness';
import { validateSerializedFixtures } from '../domain/fixtures';
import type { FplSeasonRef } from '../domain/fpl-season';
import type { Fixture, RawFPLEntryEventPicksResponse } from '../types';
import { canonicalJson, contentHash } from '../utils/content-hash';
import { CacheError } from '../utils/errors';
import { LIVE_FINAL_RETENTION_LEASE_MS } from '../domain/live-final-retention-policy';
import { redisSingleton } from './singleton';

/**
 * Live Points V2 is intentionally a separate namespace.  Nothing in this
 * module calls the V1 publication reader or writer; a cutover can therefore
 * prove that a service is really using the new contract by inspecting Redis
 * keys alone.
 */
export const LIVE_POINTS_CONTRACT_VERSION = 'live-points-v2' as const;
export const LIVE_PUBLICATION_PREVIOUS_TTL_MS = 24 * 60 * 60_000;
export const LIVE_PUBLICATION_FINAL_TTL_MS = LIVE_FINAL_RETENTION_LEASE_MS;
const STAGING_TTL_MS = 15 * 60_000;

export type LivePublicationState =
  | 'PRE_DEADLINE'
  | 'PICKS_WAIT'
  | 'PICKS_PROBE'
  | 'PICKS_SYNC'
  | 'LIVE_ACTIVE'
  | 'BETWEEN_FIXTURES'
  | 'DAY_SETTLING'
  | 'GW_REVIEW'
  | 'FINALIZED';

export interface StreamRevision {
  readonly revision: string;
  readonly contentUpdatedAt: string;
}

export interface PublicationItem {
  readonly name: string;
  readonly key: string;
  readonly type: 'string';
  readonly count: number;
  readonly bytes: number;
  readonly sha256: string;
}

export interface LivePublicationV2 {
  readonly contractVersion: typeof LIVE_POINTS_CONTRACT_VERSION;
  readonly publicationId: string;
  readonly generation: number;
  readonly season: string;
  readonly eventId: number;
  readonly state: LivePublicationState;
  readonly sourceCheckedAt: string;
  readonly publishedAt: string;
  readonly checkpointedAt: string | null;
  readonly expectedNextCheckAt: string | null;
  readonly revisions: {
    readonly lifecycle: StreamRevision;
    readonly fixtureIdentity: StreamRevision;
    readonly scoreCore: StreamRevision;
    readonly displayStats: StreamRevision;
    readonly explain: StreamRevision;
    readonly rules: StreamRevision;
  };
  readonly items: {
    readonly eventLive: PublicationItem;
    readonly fixtures: PublicationItem;
  };
}

export type LivePublicationV2OrderingFence = {
  readonly contractVersion: typeof LIVE_POINTS_CONTRACT_VERSION;
  /** A damaged generation cannot provide an allocation floor. */
  readonly generation: number | null;
  readonly season: string;
  readonly eventId: number;
  /** A damaged state preserves source ordering but cannot authorize promotion. */
  readonly state: LivePublicationState | null;
  readonly sourceCheckedAt: string;
  /** Undefined means the durable marker is corrupt/unknown and must fail closed. */
  readonly checkpointedAt: string | null | undefined;
};

export interface LivePublicationRead {
  readonly publication: LivePublicationV2;
  readonly eventLives: readonly EventLive[];
  readonly fixtures: readonly Fixture[];
  readonly servedFrom: 'REDIS_CURRENT' | 'REDIS_PREVIOUS' | 'POSTGRES_CHECKPOINT';
}

/**
 * A manager-only score fact is valid only for the exact Live Points V2
 * publication from which its player subtotal was observed.  This is kept in
 * the entry input so a later score read cannot silently combine a gross FPL
 * total with a different live revision.
 */
export interface AssistantManagerPointsFact {
  readonly points: number;
  readonly livePublicationId: string;
  readonly liveGeneration: number;
  readonly liveScoreCoreRevision: string;
}

export interface Exactly15Pick {
  readonly element: number;
  readonly position: number;
  readonly multiplier: number;
  readonly isCaptain: boolean;
  readonly isViceCaptain: boolean;
}

export type Exactly15Picks = readonly [
  Exactly15Pick,
  Exactly15Pick,
  Exactly15Pick,
  Exactly15Pick,
  Exactly15Pick,
  Exactly15Pick,
  Exactly15Pick,
  Exactly15Pick,
  Exactly15Pick,
  Exactly15Pick,
  Exactly15Pick,
  Exactly15Pick,
  Exactly15Pick,
  Exactly15Pick,
  Exactly15Pick,
];

export interface OfficialMultiplier {
  readonly element: number;
  readonly multiplier: number;
}

export interface OfficialSubstitution {
  readonly inElement: number;
  readonly outElement: number;
}

export interface FinalScore {
  readonly eventPoints: number;
  readonly totalPoints: number | null;
}

export interface EntryLiveInputV2 {
  readonly contractVersion: typeof LIVE_POINTS_CONTRACT_VERSION;
  readonly season: string;
  readonly eventId: number;
  readonly entryId: number;
  readonly picksBase: {
    readonly revision: string;
    readonly contentUpdatedAt: string;
    readonly picks: Exactly15Picks;
    readonly chip: string | null;
    /**
     * FPL's entry-history event total captured with the picks response.  It is
     * the only manager-aware score fact available for the Assistant Manager
     * chip; keeping it in the immutable picks publication prevents the live
     * projector from publishing a player-only total.
     */
    /** Present for manager-chip inputs; older non-manager inputs remain valid. */
    readonly reportedEventPoints?: number;
    /** Manager-only points bound to one exact Live Points V2 score revision. */
    readonly assistantManagerPoints?: AssistantManagerPointsFact;
    readonly transferCount: number;
    readonly transferCost: number;
  };
  readonly previousTotals: {
    readonly revision: string;
    readonly throughEventId: number;
    readonly totalPoints: number;
    readonly overallRank: number | null;
  } | null;
  readonly officialAdjustment: {
    readonly revision: string;
    readonly multipliers: readonly OfficialMultiplier[];
    readonly automaticSubs: readonly OfficialSubstitution[];
  } | null;
  readonly finalResult: {
    readonly revision: string;
    readonly score: FinalScore;
    readonly picks: Exactly15Picks;
    readonly automaticSubs: readonly OfficialSubstitution[];
  } | null;
}

export interface EntryLivePublicationV2 {
  readonly contractVersion: typeof LIVE_POINTS_CONTRACT_VERSION;
  readonly publicationId: string;
  readonly generation: number;
  readonly season: string;
  readonly eventId: number;
  readonly entryId: number;
  readonly state: 'PROVISIONAL' | 'FINAL';
  readonly sourceCheckedAt: string;
  readonly publishedAt: string;
  readonly checkpointedAt: string | null;
  readonly expectedNextCheckAt: string | null;
  readonly item: PublicationItem;
}

export interface EntryLivePublicationRead {
  readonly publication: EntryLivePublicationV2;
  readonly input: EntryLiveInputV2;
  readonly servedFrom: 'REDIS_CURRENT' | 'REDIS_PREVIOUS';
}

type LiveScope = { readonly season: string; readonly eventId: number };
type EntryScope = LiveScope & { readonly entryId: number };

function assertSeasonEvent(scope: LiveScope): void {
  if (!/^\d{4}$/.test(scope.season)) {
    throw new CacheError('Invalid V2 publication season', 'LIVE_V2_SEASON_INVALID');
  }
  if (!Number.isSafeInteger(scope.eventId) || scope.eventId <= 0) {
    throw new CacheError('Invalid V2 publication event', 'LIVE_V2_EVENT_INVALID');
  }
}

function assertEntryScope(scope: EntryScope): void {
  assertSeasonEvent(scope);
  if (!Number.isSafeInteger(scope.entryId) || scope.entryId <= 0) {
    throw new CacheError('Invalid V2 entry', 'LIVE_V2_ENTRY_INVALID');
  }
}

export function liveV2Key(scope: LiveScope, suffix: 'active' | 'previous' | 'sequence'): string {
  assertSeasonEvent(scope);
  return `llm:data:v2:fpl:live:${scope.season}:${scope.eventId}:${suffix}`;
}

/** Shared scheduler state. It is deliberately scoped beside the publication. */
export function liveV2LifecycleKey(scope: LiveScope): string {
  assertSeasonEvent(scope);
  return `llm:data:v2:fpl:live:${scope.season}:${scope.eventId}:lifecycle`;
}

/** One merged desired checkpoint per live scope; never a 30-second job pile. */
export function liveV2CheckpointDesiredKey(scope: LiveScope): string {
  assertSeasonEvent(scope);
  return `llm:data:v2:fpl:live:${scope.season}:${scope.eventId}:checkpoint-desired`;
}

/** Shared entry-picks coordinator state survives scheduler restarts. */
export function liveV2PicksCoordinatorKey(scope: LiveScope): string {
  assertSeasonEvent(scope);
  return `llm:data:v2:fpl:live:${scope.season}:${scope.eventId}:picks-coordinator`;
}

/** Entry ids still waiting for the one-time live picks base-input fetch. */
export function liveV2PicksPendingKey(scope: LiveScope): string {
  assertSeasonEvent(scope);
  return `llm:data:v2:fpl:live:${scope.season}:${scope.eventId}:picks-pending`;
}

/** Marker distinguishing an initialized empty cohort from a missing state. */
export function liveV2PicksCoverageKey(scope: LiveScope): string {
  assertSeasonEvent(scope);
  return `llm:data:v2:fpl:live:${scope.season}:${scope.eventId}:picks-coverage`;
}

export function liveV2ItemKey(
  scope: LiveScope,
  generation: number,
  name: 'eventLive' | 'fixtures',
): string {
  assertSeasonEvent(scope);
  if (!Number.isSafeInteger(generation) || generation <= 0) {
    throw new CacheError('Invalid V2 generation', 'LIVE_V2_GENERATION_INVALID');
  }
  return `llm:data:v2:fpl:live:${scope.season}:${scope.eventId}:${generation}:${name}`;
}

/**
 * Staging metadata is kept beside each immutable payload. Redis Lua cannot
 * calculate SHA-256, so promotion validates this atomically written tuple
 * against the manifest while the application validates the actual bytes.
 * Promotion also receives an exact read proof for the current pointer and
 * payloads; the Lua CAS rejects the promotion if either changes between the
 * application read and the script. This closes the checksum TOCTOU window.
 */
function itemMetadataKey(itemKey: string): string {
  return `${itemKey}:meta`;
}

export function entryLiveV2Key(
  scope: EntryScope,
  suffix: 'active' | 'previous' | 'sequence',
): string {
  assertEntryScope(scope);
  return `llm:data:v2:fpl:entry-live:${scope.season}:${scope.eventId}:${scope.entryId}:${suffix}`;
}

export function entryLiveV2ItemKey(scope: EntryScope, generation: number): string {
  assertEntryScope(scope);
  if (!Number.isSafeInteger(generation) || generation <= 0) {
    throw new CacheError('Invalid V2 generation', 'LIVE_V2_GENERATION_INVALID');
  }
  return `llm:data:v2:fpl:entry-live:${scope.season}:${scope.eventId}:${scope.entryId}:${generation}:input`;
}

export interface EntryLiveCheckpointDesiredV2 {
  readonly contractVersion: typeof LIVE_POINTS_CONTRACT_VERSION;
  readonly season: string;
  readonly eventId: number;
  readonly entryId: number;
  readonly publicationId: string;
  readonly generation: number;
  readonly sourceCheckedAt: string;
  readonly requestedAt: string;
}

export function entryLiveV2CheckpointDesiredKey(scope: EntryScope): string {
  assertEntryScope(scope);
  return `llm:data:v2:fpl:entry-live:${scope.season}:${scope.eventId}:${scope.entryId}:checkpoint-desired`;
}

function itemCount(value: unknown): number {
  if (Array.isArray(value)) return value.length;
  if (value !== null && typeof value === 'object') return Object.keys(value).length;
  return value === null || value === undefined ? 0 : 1;
}

function publicationItemCount(name: PublicationItem['name'], value: unknown): number {
  if (name === 'input' && isRecord(value) && isRecord(value.picksBase)) {
    return Array.isArray(value.picksBase.picks) ? value.picksBase.picks.length : -1;
  }
  return itemCount(value);
}

function sha256(payload: string): string {
  return createHash('sha256').update(payload, 'utf8').digest('hex');
}

function validIso(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function validRevision(value: unknown): value is StreamRevision {
  return (
    isRecord(value) &&
    typeof value.revision === 'string' &&
    /^[0-9a-f]{64}$/.test(value.revision) &&
    validIso(value.contentUpdatedAt)
  );
}

function validLivePublicationState(value: unknown): value is LivePublicationState {
  return (
    value === 'PRE_DEADLINE' ||
    value === 'PICKS_WAIT' ||
    value === 'PICKS_PROBE' ||
    value === 'PICKS_SYNC' ||
    value === 'LIVE_ACTIVE' ||
    value === 'BETWEEN_FIXTURES' ||
    value === 'DAY_SETTLING' ||
    value === 'GW_REVIEW' ||
    value === 'FINALIZED'
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validItem(value: unknown, expectedKey: string): value is PublicationItem {
  return (
    isRecord(value) &&
    (value.name === 'eventLive' || value.name === 'fixtures' || value.name === 'input') &&
    value.key === expectedKey &&
    value.type === 'string' &&
    typeof value.count === 'number' &&
    Number.isSafeInteger(value.count) &&
    value.count >= 0 &&
    typeof value.bytes === 'number' &&
    Number.isSafeInteger(value.bytes) &&
    value.bytes >= 0 &&
    typeof value.sha256 === 'string' &&
    /^[0-9a-f]{64}$/.test(value.sha256)
  );
}

function parseLiveManifest(raw: string | null, scope: LiveScope): LivePublicationV2 | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as unknown;
    if (!isRecord(value)) return null;
    if (
      value.contractVersion !== LIVE_POINTS_CONTRACT_VERSION ||
      typeof value.publicationId !== 'string' ||
      !/^[0-9a-f-]{36}$/i.test(value.publicationId) ||
      typeof value.generation !== 'number' ||
      !Number.isSafeInteger(value.generation) ||
      value.generation <= 0 ||
      value.season !== scope.season ||
      value.eventId !== scope.eventId ||
      !validLivePublicationState(value.state) ||
      !validIso(value.sourceCheckedAt) ||
      !validIso(value.publishedAt) ||
      (value.checkpointedAt !== null && !validIso(value.checkpointedAt)) ||
      (value.expectedNextCheckAt !== null && !validIso(value.expectedNextCheckAt)) ||
      !isRecord(value.revisions) ||
      !validRevision(value.revisions.lifecycle) ||
      !validRevision(value.revisions.fixtureIdentity) ||
      !validRevision(value.revisions.scoreCore) ||
      !validRevision(value.revisions.displayStats) ||
      !validRevision(value.revisions.explain) ||
      !validRevision(value.revisions.rules) ||
      !isRecord(value.items)
    ) {
      return null;
    }
    const items = value.items as Record<string, unknown>;
    const eventLiveKey = liveV2ItemKey(scope, value.generation, 'eventLive');
    const fixturesKey = liveV2ItemKey(scope, value.generation, 'fixtures');
    if (
      !validItem(items.eventLive, eventLiveKey) ||
      items.eventLive.name !== 'eventLive' ||
      !validItem(items.fixtures, fixturesKey) ||
      items.fixtures.name !== 'fixtures'
    ) {
      return null;
    }
    return value as unknown as LivePublicationV2;
  } catch {
    return null;
  }
}

/** Parse a complete manifest without reading immutable payload siblings. */
export function parseLivePublicationV2Manifest(
  raw: string | null,
  scope: LiveScope,
): LivePublicationV2 | null {
  assertSeasonEvent(scope);
  return parseLiveManifest(raw, scope);
}

/**
 * Recover only fields that can order a candidate. Revision and item
 * descriptors are deliberately ignored: corruption there makes the active
 * publication unreadable, but must not erase a newer source or FINALIZED
 * fence from the exact active pointer bytes.
 */
export function parseLivePublicationV2OrderingFence(
  raw: string | null,
  scope: LiveScope,
): LivePublicationV2OrderingFence | null {
  assertSeasonEvent(scope);
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as unknown;
    if (
      !isRecord(value) ||
      value.contractVersion !== LIVE_POINTS_CONTRACT_VERSION ||
      value.season !== scope.season ||
      value.eventId !== scope.eventId ||
      !validIso(value.sourceCheckedAt)
    ) {
      return null;
    }
    const generation =
      typeof value.generation === 'number' &&
      Number.isSafeInteger(value.generation) &&
      value.generation > 0
        ? value.generation
        : null;
    const state = validLivePublicationState(value.state) ? value.state : null;
    const checkpointedAt =
      value.checkpointedAt === null
        ? null
        : validIso(value.checkpointedAt)
          ? value.checkpointedAt
          : undefined;
    return {
      contractVersion: LIVE_POINTS_CONTRACT_VERSION,
      generation,
      season: scope.season,
      eventId: scope.eventId,
      state,
      sourceCheckedAt: value.sourceCheckedAt,
      checkpointedAt,
    };
  } catch {
    return null;
  }
}

function parseEntryManifest(raw: string | null, scope: EntryScope): EntryLivePublicationV2 | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as unknown;
    if (!isRecord(value)) return null;
    if (
      value.contractVersion !== LIVE_POINTS_CONTRACT_VERSION ||
      typeof value.publicationId !== 'string' ||
      !/^[0-9a-f-]{36}$/i.test(value.publicationId) ||
      typeof value.generation !== 'number' ||
      !Number.isSafeInteger(value.generation) ||
      value.generation <= 0 ||
      value.season !== scope.season ||
      value.eventId !== scope.eventId ||
      value.entryId !== scope.entryId ||
      (value.state !== 'PROVISIONAL' && value.state !== 'FINAL') ||
      !validIso(value.sourceCheckedAt) ||
      !validIso(value.publishedAt) ||
      (value.checkpointedAt !== null && !validIso(value.checkpointedAt)) ||
      (value.expectedNextCheckAt !== null && !validIso(value.expectedNextCheckAt)) ||
      !isRecord(value.item) ||
      value.item.name !== 'input' ||
      !validItem(value.item, entryLiveV2ItemKey(scope, value.generation))
    ) {
      return null;
    }
    return value as unknown as EntryLivePublicationV2;
  } catch {
    return null;
  }
}

function entryPublicationStateMatchesInput(
  publication: EntryLivePublicationV2,
  input: EntryLiveInputV2,
): boolean {
  return (publication.state === 'FINAL') === (input.finalResult !== null);
}

function parseExactly15Picks(value: unknown): value is Exactly15Picks {
  if (!Array.isArray(value) || value.length !== 15) return false;
  const positions = new Set<number>();
  const elements = new Set<number>();
  let captains = 0;
  let viceCaptains = 0;
  for (const pick of value) {
    if (
      !isRecord(pick) ||
      typeof pick.element !== 'number' ||
      !Number.isSafeInteger(pick.element) ||
      pick.element <= 0 ||
      typeof pick.position !== 'number' ||
      !Number.isSafeInteger(pick.position) ||
      pick.position < 1 ||
      pick.position > 15 ||
      positions.has(pick.position) ||
      elements.has(pick.element) ||
      typeof pick.multiplier !== 'number' ||
      !Number.isSafeInteger(pick.multiplier) ||
      pick.multiplier < 0 ||
      pick.multiplier > 3 ||
      typeof pick.isCaptain !== 'boolean' ||
      typeof pick.isViceCaptain !== 'boolean' ||
      (pick.isCaptain && pick.isViceCaptain)
    ) {
      return false;
    }
    positions.add(pick.position);
    elements.add(pick.element);
    if (pick.isCaptain) captains += 1;
    if (pick.isViceCaptain) viceCaptains += 1;
  }
  return positions.size === 15 && captains === 1 && viceCaptains === 1;
}

function isAssistantManagerPointsFact(value: unknown): value is AssistantManagerPointsFact {
  if (!isRecord(value)) return false;
  return (
    typeof value.points === 'number' &&
    Number.isSafeInteger(value.points) &&
    value.points >= 0 &&
    typeof value.livePublicationId === 'string' &&
    /^[0-9a-f-]{36}$/i.test(value.livePublicationId) &&
    typeof value.liveGeneration === 'number' &&
    Number.isSafeInteger(value.liveGeneration) &&
    value.liveGeneration > 0 &&
    typeof value.liveScoreCoreRevision === 'string' &&
    /^[0-9a-f]{64}$/.test(value.liveScoreCoreRevision)
  );
}

export function validateEntryLiveInputV2(
  value: unknown,
  scope: EntryScope,
): value is EntryLiveInputV2 {
  if (!isRecord(value)) return false;
  const picksBase = value.picksBase;
  if (
    value.contractVersion !== LIVE_POINTS_CONTRACT_VERSION ||
    value.season !== scope.season ||
    value.eventId !== scope.eventId ||
    value.entryId !== scope.entryId ||
    !isRecord(picksBase) ||
    typeof picksBase.revision !== 'string' ||
    !/^[0-9a-f]{64}$/.test(picksBase.revision) ||
    !validIso(picksBase.contentUpdatedAt) ||
    !parseExactly15Picks(picksBase.picks) ||
    (picksBase.chip !== null && typeof picksBase.chip !== 'string') ||
    (picksBase.reportedEventPoints !== undefined &&
      (typeof picksBase.reportedEventPoints !== 'number' ||
        !Number.isSafeInteger(picksBase.reportedEventPoints))) ||
    (picksBase.assistantManagerPoints !== undefined &&
      !isAssistantManagerPointsFact(picksBase.assistantManagerPoints)) ||
    typeof picksBase.transferCount !== 'number' ||
    !Number.isSafeInteger(picksBase.transferCount) ||
    picksBase.transferCount < 0 ||
    typeof picksBase.transferCost !== 'number' ||
    !Number.isSafeInteger(picksBase.transferCost) ||
    picksBase.transferCost < 0
  ) {
    return false;
  }
  for (const field of ['previousTotals', 'officialAdjustment', 'finalResult'] as const) {
    const item = value[field];
    if (item === null) continue;
    if (
      !isRecord(item) ||
      typeof item.revision !== 'string' ||
      !/^[0-9a-f]{64}$/.test(item.revision)
    ) {
      return false;
    }
  }
  return true;
}

function contentUpdatedAt(
  previous: StreamRevision | undefined,
  revision: string,
  now: string,
): StreamRevision {
  return previous?.revision === revision ? previous : { revision, contentUpdatedAt: now };
}

function buildItem(
  scope: LiveScope,
  generation: number,
  name: 'eventLive' | 'fixtures',
  value: unknown,
): { readonly manifest: PublicationItem; readonly payload: string } {
  const payload = canonicalJson(value);
  return {
    manifest: {
      name,
      key: liveV2ItemKey(scope, generation, name),
      type: 'string',
      count: itemCount(value),
      bytes: Buffer.byteLength(payload, 'utf8'),
      sha256: sha256(payload),
    },
    payload,
  };
}

function buildEntryItem(
  scope: EntryScope,
  generation: number,
  input: EntryLiveInputV2,
): { readonly manifest: PublicationItem; readonly payload: string } {
  const payload = canonicalJson(input);
  return {
    manifest: {
      name: 'input',
      key: entryLiveV2ItemKey(scope, generation),
      type: 'string',
      count: itemCount(input.picksBase.picks),
      bytes: Buffer.byteLength(payload, 'utf8'),
      sha256: sha256(payload),
    },
    payload,
  };
}

const ALLOCATE_GENERATION_SCRIPT = `
local floor = tonumber(ARGV[1]) or 0
local current = tonumber(redis.call('GET', KEYS[1]) or '0') or 0
if current < floor then redis.call('SET', KEYS[1], tostring(floor)) end
local value = redis.call('INCR', KEYS[1])
local now = redis.call('TIME')
return {tostring(value), tostring(now[1]), tostring(now[2])}
`;

const PROMOTE_LIVE_SCRIPT = `
local candidate = cjson.decode(ARGV[1])
local function valid_generation(value)
  return type(value) == 'number' and value > 0 and value <= 9007199254740991 and value == math.floor(value)
end
local function valid_live_state(value)
  return value == 'PRE_DEADLINE' or value == 'PICKS_WAIT' or value == 'PICKS_PROBE' or value == 'PICKS_SYNC' or value == 'LIVE_ACTIVE' or value == 'BETWEEN_FIXTURES' or value == 'DAY_SETTLING' or value == 'GW_REVIEW' or value == 'FINALIZED'
end
local restoring = ARGV[4] == 'restore'
local seed_recovery = ARGV[4] == 'seed-recovery'
local observed_current_raw = ARGV[5] or ''
local current_raw = redis.call('GET', KEYS[1]) or ''
if current_raw ~= observed_current_raw then return {'changed', current_raw} end
local current_proof_valid = ARGV[8] == '1'
local current_generation = nil
local current_publication_id = nil
local current_scope_valid = false
local current_scope_mismatch = false
local current_state = nil
local current_state_unknown = false
local current = nil
if current_raw then
  local ok, decoded = pcall(cjson.decode, current_raw)
  if ok and decoded.contractVersion == 'live-points-v2' then
    if decoded.season ~= candidate.season or decoded.eventId ~= candidate.eventId then
      current_scope_mismatch = true
    elseif decoded.season == candidate.season and decoded.eventId == candidate.eventId then
      -- Preserve the terminal marker even when the generation or one of the
      -- immutable siblings is damaged.  A corrupt FINAL must still fence a
      -- provisional candidate, while a newer complete FINAL remains a valid
      -- recovery path when no durable checkpoint is available.
      if valid_live_state(decoded.state) then
        current_state = decoded.state
      else
        current_state_unknown = true
      end
      if valid_generation(decoded.generation) then
        current_generation = decoded.generation
        current_publication_id = decoded.publicationId
        current_scope_valid = true
      end
    end
  end
  if ok and decoded.items and decoded.contractVersion == 'live-points-v2' then
    local valid_current = true
    for _, name in ipairs({'eventLive', 'fixtures'}) do
      local item = decoded.items[name]
      local type_result = item and redis.call('TYPE', item.key) or ''
      local actual_type = type(type_result) == 'table' and type_result['ok'] or type_result
      local observed_payload = _ == 1 and (ARGV[6] or '') or (ARGV[7] or '')
      if not item or item.type ~= 'string' or actual_type ~= 'string' or redis.call('EXISTS', item.key) ~= 1 or redis.call('STRLEN', item.key) ~= item.bytes or item.count == nil or item.count < 0 or item.sha256 == nil or redis.call('GET', item.key .. ':meta') ~= tostring(item.count) .. '|' .. tostring(item.bytes) .. '|' .. item.sha256 or not current_proof_valid or redis.call('GET', item.key) ~= observed_payload then
        valid_current = false
      end
    end
    if valid_current then current = decoded end
  end
end
if candidate.contractVersion ~= 'live-points-v2' or not candidate.items then return {'invalid_candidate'} end
if current_scope_mismatch then return {'scope_mismatch'} end
if current_state_unknown and not restoring then return {'invalid_current_state'} end
local same_identity = current_generation ~= nil and current_generation == candidate.generation and current_publication_id == candidate.publicationId
-- A PostgreSQL durable FINAL checkpoint is the canonical recovery proof.  A
-- conflicting Redis FINAL may be a stale/rebuilt pointer, so an explicit
-- restore is allowed to replace it.  Normal producer promotions still keep a
-- valid FINAL active publication immutable.
local restoring_final = candidate.state == 'FINALIZED' and restoring
if current_generation and not restoring_final then
  if current_generation > candidate.generation or (current_generation == candidate.generation and not same_identity) then return {'stale', current_raw} end
end
if current_state == 'FINALIZED' and not same_identity and not restoring_final then
  -- A valid FINAL is immutable.  If its manifest/items fail validation, allow
  -- only a newer complete FINAL to replace the poisoned pointer; never let a
  -- provisional heartbeat downgrade the terminal scope. A cutover seed may
  -- replace a valid orphan FINAL only after its PostgreSQL claim was committed
  -- before this script; normal producers can never select that mode.
  if candidate.state ~= 'FINALIZED' or (current ~= nil and not seed_recovery) then return {'stale', current_raw} end
end
for index, name in ipairs({'eventLive', 'fixtures'}) do
  local item = candidate.items[name]
  if not item or not item.key or item.type ~= 'string' then return {'invalid_item'} end
  if restoring then
    local payload = ARGV[index + 8]
    if not payload or string.len(payload) ~= item.bytes then return {'invalid_restore_payload', item.key} end
  else
    local payload = index == 1 and (ARGV[9] or '') or (ARGV[10] or '')
    if redis.call('EXISTS', item.key) ~= 1 then return {'missing_stage', item.key} end
    local type_result = redis.call('TYPE', item.key)
    local actual_type = type(type_result) == 'table' and type_result['ok'] or type_result
    if actual_type ~= 'string' then return {'wrong_stage_type', item.key} end
    if redis.call('STRLEN', item.key) ~= item.bytes or redis.call('GET', item.key .. ':meta') ~= tostring(item.count) .. '|' .. tostring(item.bytes) .. '|' .. item.sha256 or redis.call('GET', item.key) ~= payload then return {'wrong_stage_metadata', item.key} end
  end
end
local previous_result = current_raw or ''
if restoring and candidate.state == 'FINALIZED' then
  -- A durable FINAL is the canonical recovery boundary. Never retain the
  -- rejected Redis FINAL as previous: if the restored active items are later
  -- damaged, that pointer must not make the reader serve the rejected sibling.
  -- Point previous at the same durable candidate so both fallback positions
  -- remain coherent and use the candidate item keys.
  redis.call('SET', KEYS[2], ARGV[1], 'PX', ARGV[2])
  previous_result = ARGV[1]
  if current and not same_identity then
    -- The replaced manifest is no longer reachable through either pointer.
    -- Remove its immutable siblings as well, but never delete a key reused by
    -- the durable candidate in a same-generation identity conflict.
    for index, name in ipairs({'eventLive', 'fixtures'}) do
      local old_item = current.items[name]
      local new_item = candidate.items[name]
      if old_item and old_item.key and (not new_item or old_item.key ~= new_item.key) then
        redis.call('DEL', old_item.key, old_item.key .. ':meta')
      end
    end
  end
elseif current and not same_identity then
  redis.call('SET', KEYS[2], current_raw, 'PX', ARGV[2])
  for _, name in ipairs({'eventLive', 'fixtures'}) do
    local item = current.items[name]
    if redis.call('EXISTS', item.key) == 1 then
      redis.call('PEXPIRE', item.key, ARGV[2])
      redis.call('PEXPIRE', item.key .. ':meta', ARGV[2])
    end
  end
end
if restoring then
  for index, name in ipairs({'eventLive', 'fixtures'}) do
    local item = candidate.items[name]
    local payload = ARGV[index + 8]
    -- The restore payload was validated against PostgreSQL's durable hash in
    -- the caller.  Write it only after all identity/finalization fences above
    -- have passed; a conflicting same-generation publication can therefore
    -- never be corrupted by a pre-CAS overwrite.
    redis.call('SET', item.key, payload)
    redis.call('SET', item.key .. ':meta', tostring(item.count) .. '|' .. tostring(item.bytes) .. '|' .. item.sha256)
  end
end
for _, name in ipairs({'eventLive', 'fixtures'}) do
  if candidate.state == 'FINALIZED' then
    redis.call('PEXPIRE', candidate.items[name].key, ARGV[3])
    redis.call('PEXPIRE', candidate.items[name].key .. ':meta', ARGV[3])
  else
    redis.call('PERSIST', candidate.items[name].key)
    redis.call('PERSIST', candidate.items[name].key .. ':meta')
  end
end
redis.call('SET', KEYS[1], ARGV[1])
if candidate.state == 'FINALIZED' then
  redis.call('PEXPIRE', KEYS[1], ARGV[3])
else
  redis.call('PERSIST', KEYS[1])
end
local sequence = tonumber(redis.call('GET', KEYS[3]) or '0')
if sequence < candidate.generation then redis.call('SET', KEYS[3], tostring(candidate.generation)) end
return {'published', previous_result}
`;

const TIMESTAMP_KEY_SCRIPT = `
local function timestamp_key(value)
  if type(value) ~= 'string' then return '' end
  local prefix, fraction = string.match(value, '^(.-)%.([0-9]+)Z$')
  if prefix == nil then
    prefix = string.match(value, '^(.-)Z$')
    if prefix == nil then return '' end
    fraction = ''
  end
  if string.len(fraction) < 6 then
    fraction = fraction .. string.rep('0', 6 - string.len(fraction))
  else
    fraction = string.sub(fraction, 1, 6)
  end
  return prefix .. '.' .. fraction .. 'Z'
end
`;

const PROMOTE_ENTRY_SCRIPT = `
local candidate = cjson.decode(ARGV[1])
${TIMESTAMP_KEY_SCRIPT}
local function valid_generation(value)
  return type(value) == 'number' and value > 0 and value <= 9007199254740991 and value == math.floor(value)
end
local observed_current_raw = ARGV[4] or ''
local current_raw = redis.call('GET', KEYS[1]) or ''
if current_raw ~= observed_current_raw then return {'changed', current_raw} end
local current_proof_valid = ARGV[6] == '1'
local current_generation = nil
local current_scope_valid = false
local current_scope_mismatch = false
local current_state = nil
local current = nil
if current_raw then
  local ok, decoded = pcall(cjson.decode, current_raw)
  if ok and decoded.contractVersion == 'live-points-v2' then
    if decoded.season ~= candidate.season or decoded.eventId ~= candidate.eventId or decoded.entryId ~= candidate.entryId then
      current_scope_mismatch = true
    elseif valid_generation(decoded.generation) then
      current_generation = decoded.generation
      current_scope_valid = true
      current_state = decoded.state
    end
  end
  if ok and decoded.item and decoded.contractVersion == 'live-points-v2' and decoded.item.type == 'string' and current_proof_valid and redis.call('EXISTS', decoded.item.key) == 1 and redis.call('STRLEN', decoded.item.key) == decoded.item.bytes and redis.call('GET', decoded.item.key .. ':meta') == tostring(decoded.item.count) .. '|' .. tostring(decoded.item.bytes) .. '|' .. decoded.item.sha256 and redis.call('GET', decoded.item.key) == (ARGV[5] or '') then current = decoded end
end
if candidate.contractVersion ~= 'live-points-v2' or not candidate.item then return {'invalid_candidate'} end
if current_scope_mismatch then return {'scope_mismatch'} end
if current_generation and current_generation >= candidate.generation then return {'stale', current_raw} end
-- A FINAL publication is immutable only when its manifest and immutable item
-- are both valid. A damaged current item must be repairable by a newer
-- generation; otherwise the corrupt pointer can block finalization forever.
local correction_boundary = ARGV[8] or ''
local correction_key = timestamp_key(correction_boundary)
local current_source_key = current and timestamp_key(current.sourceCheckedAt) or ''
local candidate_source_key = timestamp_key(candidate.sourceCheckedAt)
local advancing_final = correction_boundary ~= '' and correction_key ~= '' and candidate.state == 'FINAL' and current and
  current_source_key ~= '' and candidate_source_key ~= '' and current_source_key < correction_key and
  candidate_source_key >= correction_key
-- A manager-fact repair can rebind the exact same finalized boundary, but only
-- when the application has fenced the exact current publication identity.  A
-- same-boundary candidate must not become a general FINAL overwrite escape.
local same_boundary_rebind = ARGV[9] == '1' and correction_boundary ~= '' and correction_key ~= '' and
  candidate.state == 'FINAL' and current and current_state == 'FINAL' and current_source_key ~= '' and candidate_source_key ~= '' and
  current_source_key == correction_key and candidate_source_key == correction_key
local replacing_final = advancing_final or same_boundary_rebind
-- Recheck the observed source after allocation. A slower provisional writer
-- must not overtake a newer publication or a same-generation heartbeat.
if current and candidate.state == 'PROVISIONAL' and
  (candidate_source_key < current_source_key or
    (candidate_source_key == current_source_key and candidate.item.sha256 ~= current.item.sha256)) then
  return {'stale', current_raw}
end
if current_state == 'FINAL' and current and not replacing_final then return {'stale', current_raw} end
local item = candidate.item
local candidate_payload = ARGV[7] or ''
if redis.call('EXISTS', item.key) ~= 1 then return {'missing_stage', item.key} end
local type_result = redis.call('TYPE', item.key)
local actual_type = type(type_result) == 'table' and type_result['ok'] or type_result
if actual_type ~= 'string' or redis.call('STRLEN', item.key) ~= item.bytes or redis.call('GET', item.key .. ':meta') ~= tostring(item.count) .. '|' .. tostring(item.bytes) .. '|' .. item.sha256 or redis.call('GET', item.key) ~= candidate_payload then return {'invalid_stage', item.key} end
if current then
  if current.season ~= candidate.season or current.eventId ~= candidate.eventId or current.entryId ~= candidate.entryId then return {'scope_mismatch'} end
  if current.generation >= candidate.generation then return {'stale', current_raw} end
  if replacing_final then
    -- A corrected FINAL supersedes the old boundary. Keep the corrected
    -- candidate as the only fallback so a rejected pre-boundary FINAL can
    -- never be served after the active pointer or its item is lost.
    redis.call('SET', KEYS[2], ARGV[1], 'PX', ARGV[2])
    -- The superseded FINAL is no longer reachable from either pointer. Remove
    -- its payload and manifest metadata instead of leaving a full retention
    -- lease on an orphaned immutable generation.
    redis.call('DEL', current.item.key, current.item.key .. ':meta')
  else
    redis.call('SET', KEYS[2], current_raw, 'PX', ARGV[2])
    if current.item.key and redis.call('EXISTS', current.item.key) == 1 then
      redis.call('PEXPIRE', current.item.key, ARGV[2])
      redis.call('PEXPIRE', current.item.key .. ':meta', ARGV[2])
    end
  end
end
if candidate.state == 'FINAL' then
  redis.call('PEXPIRE', item.key, ARGV[3])
  redis.call('PEXPIRE', item.key .. ':meta', ARGV[3])
else
  redis.call('PERSIST', item.key)
  redis.call('PERSIST', item.key .. ':meta')
end
redis.call('SET', KEYS[1], ARGV[1])
if candidate.state == 'FINAL' then
  redis.call('PEXPIRE', KEYS[1], ARGV[3])
else
  redis.call('PERSIST', KEYS[1])
end
local sequence = tonumber(redis.call('GET', KEYS[4]) or '0')
if sequence < candidate.generation then redis.call('SET', KEYS[4], tostring(candidate.generation)) end
return {'published', current_raw or ''}
`;

/**
 * Final retention is deliberately a TTL-only operation.  The pointer and
 * immutable item descriptors are compared in Lua so a worker that validated a
 * publication just before a producer moved the pointer cannot extend the
 * wrong generation.  No JSON value is decoded and written back here; in
 * particular, business timestamps and revision vectors remain byte-for-byte
 * unchanged.
 */
const RENEW_FINAL_LEASE_LUA = `
local raw = redis.call('GET', KEYS[1]) or ''
if raw ~= (ARGV[1] or '') then return {'changed'} end
local ok, value = pcall(cjson.decode, raw)
if not ok or type(value) ~= 'table' or value.contractVersion ~= 'live-points-v2' or
   value.publicationId ~= ARGV[2] or value.generation ~= tonumber(ARGV[3]) or
   value.state ~= 'FINALIZED' or type(value.items) ~= 'table' then
  return {'invalid'}
end
for _, name in ipairs({'eventLive', 'fixtures'}) do
  local item = value.items[name]
  if type(item) ~= 'table' or item.type ~= 'string' or type(item.key) ~= 'string' or
     type(item.count) ~= 'number' or item.count < 0 or item.count ~= math.floor(item.count) or
     type(item.bytes) ~= 'number' or item.bytes < 0 or item.bytes ~= math.floor(item.bytes) or
     type(item.sha256) ~= 'string' or string.len(item.sha256) ~= 64 or
     redis.call('EXISTS', item.key) ~= 1 then
    return {'invalid'}
  end
  local itemType = redis.call('TYPE', item.key)
  if type(itemType) == 'table' then itemType = itemType['ok'] end
  if itemType ~= 'string' or redis.call('STRLEN', item.key) ~= item.bytes or
     redis.call('GET', item.key .. ':meta') ~= tostring(item.count) .. '|' .. tostring(item.bytes) .. '|' .. item.sha256 then
    return {'invalid'}
  end
end
if redis.call('PTTL', KEYS[1]) == -2 then return {'missing'} end
redis.call('PEXPIRE', KEYS[1], ARGV[4])
for _, name in ipairs({'eventLive', 'fixtures'}) do
  local item = value.items[name]
  redis.call('PEXPIRE', item.key, ARGV[4])
  redis.call('PEXPIRE', item.key .. ':meta', ARGV[4])
end
return {'renewed', tostring(redis.call('PTTL', KEYS[1]))}
`;

/** Restore one exact FINAL entry head without allocating a new publication. */
const RESTORE_ENTRY_FINAL_LUA = `
local candidateOk, candidate = pcall(cjson.decode, ARGV[1])
local observed = ARGV[2] or ''
local currentRaw = redis.call('GET', KEYS[1]) or ''
if currentRaw ~= observed then return {'changed'} end
if not candidateOk or type(candidate) ~= 'table' or candidate.contractVersion ~= 'live-points-v2' or
   candidate.state ~= 'FINAL' or type(candidate.item) ~= 'table' or
   type(candidate.publicationId) ~= 'string' or type(candidate.generation) ~= 'number' or
   candidate.generation <= 0 then return {'invalid_candidate'} end
if currentRaw ~= '' then
  local currentOk, current = pcall(cjson.decode, currentRaw)
  if currentOk and type(current) == 'table' and current.contractVersion == 'live-points-v2' then
    if current.season ~= candidate.season or current.eventId ~= candidate.eventId or current.entryId ~= candidate.entryId then
      return {'scope_mismatch'}
    end
    if current.publicationId ~= candidate.publicationId or current.generation ~= candidate.generation then
      if current.state == 'FINAL' or (type(current.generation) == 'number' and current.generation >= candidate.generation) then
        return {'conflict'}
      end
    end
  end
end
local item = candidate.item
if item.name ~= 'input' or item.type ~= 'string' or type(item.key) ~= 'string' or
   type(item.count) ~= 'number' or item.count < 0 or item.count ~= math.floor(item.count) or
   type(item.bytes) ~= 'number' or item.bytes < 0 or type(item.sha256) ~= 'string' or string.len(item.sha256) ~= 64 then
  return {'invalid_item'}
end
local payload = ARGV[3] or ''
if string.len(payload) ~= item.bytes then return {'invalid_payload'} end
redis.call('SET', item.key, payload)
redis.call('SET', item.key .. ':meta', tostring(item.count) .. '|' .. tostring(item.bytes) .. '|' .. item.sha256)
redis.call('PEXPIRE', item.key, ARGV[5])
redis.call('PEXPIRE', item.key .. ':meta', ARGV[5])
redis.call('SET', KEYS[2], ARGV[1], 'PX', ARGV[4])
redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[5])
local sequence = tonumber(redis.call('GET', KEYS[3]) or '0') or 0
if sequence < candidate.generation then redis.call('SET', KEYS[3], tostring(candidate.generation)) end
return {'restored'}
`;

const RENEW_ENTRY_FINAL_LEASE_LUA = `
local raw = redis.call('GET', KEYS[1]) or ''
if raw ~= (ARGV[1] or '') then return {'changed'} end
local ok, value = pcall(cjson.decode, raw)
if not ok or type(value) ~= 'table' or value.contractVersion ~= 'live-points-v2' or
   value.publicationId ~= ARGV[2] or value.generation ~= tonumber(ARGV[3]) or
   value.state ~= 'FINAL' or type(value.item) ~= 'table' then
  return {'invalid'}
end
local item = value.item
if item.name ~= 'input' or item.type ~= 'string' or type(item.key) ~= 'string' or
   type(item.count) ~= 'number' or item.count < 0 or item.count ~= math.floor(item.count) or
   type(item.bytes) ~= 'number' or item.bytes < 0 or item.bytes ~= math.floor(item.bytes) or
   type(item.sha256) ~= 'string' or string.len(item.sha256) ~= 64 or
   redis.call('EXISTS', item.key) ~= 1 then
  return {'invalid'}
end
local itemType = redis.call('TYPE', item.key)
if type(itemType) == 'table' then itemType = itemType['ok'] end
if itemType ~= 'string' or redis.call('STRLEN', item.key) ~= item.bytes or
   redis.call('GET', item.key .. ':meta') ~= tostring(item.count) .. '|' .. tostring(item.bytes) .. '|' .. item.sha256 then
  return {'invalid'}
end
if redis.call('PTTL', KEYS[1]) == -2 then return {'missing'} end
redis.call('PEXPIRE', KEYS[1], ARGV[4])
redis.call('PEXPIRE', item.key, ARGV[4])
redis.call('PEXPIRE', item.key .. ':meta', ARGV[4])
return {'renewed', tostring(redis.call('PTTL', KEYS[1]))}
`;

/**
 * Recovery is deliberately a compare-and-swap operation.  The caller must
 * first validate the previous immutable payload; this script then guarantees
 * that a concurrent producer cannot move a different current publication
 * while the operator is repairing the scope.
 */
const PROMOTE_PREVIOUS_LIVE_SCRIPT = `
local active_raw = redis.call('GET', KEYS[1]) or ''
local previous_raw = redis.call('GET', KEYS[2]) or ''
if active_raw ~= ARGV[1] or previous_raw ~= ARGV[2] then return {'changed'} end
if active_raw ~= '' then
  local active_state_ok, active_state = pcall(cjson.decode, active_raw)
  if active_state_ok and active_state.contractVersion == 'live-points-v2' and active_state.state == 'FINALIZED' then
    return {'changed'}
  end
end
local ok, previous = pcall(cjson.decode, previous_raw)
if not ok or previous.contractVersion ~= 'live-points-v2' or not previous.items or type(previous.generation) ~= 'number' or previous.generation <= 0 then return {'invalid_previous'} end
for _, name in ipairs({'eventLive', 'fixtures'}) do
  local item = previous.items[name]
  if not item or item.type ~= 'string' or redis.call('EXISTS', item.key) ~= 1 or redis.call('STRLEN', item.key) ~= item.bytes or redis.call('GET', item.key .. ':meta') ~= tostring(item.count) .. '|' .. tostring(item.bytes) .. '|' .. item.sha256 then return {'invalid_previous'} end
end
local active_is_valid = false
if active_raw ~= '' then
  local active_ok, active = pcall(cjson.decode, active_raw)
  if active_ok and active.contractVersion == 'live-points-v2' and active.items and type(active.generation) == 'number' and active.generation > 0 then
    active_is_valid = true
    for _, name in ipairs({'eventLive', 'fixtures'}) do
      local item = active.items[name]
      if not item or item.type ~= 'string' or redis.call('EXISTS', item.key) ~= 1 or redis.call('STRLEN', item.key) ~= item.bytes or redis.call('GET', item.key .. ':meta') ~= tostring(item.count) .. '|' .. tostring(item.bytes) .. '|' .. item.sha256 then active_is_valid = false end
    end
  end
end
if active_raw ~= '' then
  if active_is_valid then
    redis.call('SET', KEYS[2], active_raw, 'PX', ARGV[3])
    local active_ok, active = pcall(cjson.decode, active_raw)
    for _, name in ipairs({'eventLive', 'fixtures'}) do
      local item = active.items[name]
      if item and item.key and redis.call('EXISTS', item.key) == 1 then
        redis.call('PEXPIRE', item.key, ARGV[3])
        redis.call('PEXPIRE', item.key .. ':meta', ARGV[3])
      end
    end
  end
else
  redis.call('DEL', KEYS[2])
end
for _, name in ipairs({'eventLive', 'fixtures'}) do
  local item = previous.items[name]
  if previous.state == 'FINALIZED' then
    redis.call('PEXPIRE', item.key, ARGV[4])
    redis.call('PEXPIRE', item.key .. ':meta', ARGV[4])
  else
    redis.call('PERSIST', item.key)
    redis.call('PERSIST', item.key .. ':meta')
  end
end
redis.call('SET', KEYS[1], previous_raw)
if previous.state == 'FINALIZED' then redis.call('PEXPIRE', KEYS[1], ARGV[4]) else redis.call('PERSIST', KEYS[1]) end
local sequence = tonumber(redis.call('GET', KEYS[3]) or '0')
if sequence < previous.generation then redis.call('SET', KEYS[3], tostring(previous.generation)) end
return {'promoted', previous_raw}
`;

const TOUCH_SCRIPT = `
local raw = redis.call('GET', KEYS[1])
if not raw then return {'missing'} end
local ok, value = pcall(cjson.decode, raw)
if not ok or value.publicationId ~= ARGV[1] or value.generation ~= tonumber(ARGV[2]) then return {'changed'} end
${TIMESTAMP_KEY_SCRIPT}
if timestamp_key(ARGV[3]) <= timestamp_key(value.sourceCheckedAt) then return {'stale', raw} end
value.sourceCheckedAt = ARGV[3]
value.expectedNextCheckAt = ARGV[4] == '' and cjson.null or ARGV[4]
local encoded = cjson.encode(value)
redis.call('SET', KEYS[1], encoded, 'KEEPTTL')
return {'touched', encoded}
`;

// An unchanged entry-picks observation still advances the source watermark,
// but it must not allocate a generation or rewrite the immutable input item.
// Keep the update behind the active publication identity and never move the
// watermark backwards when an older retry arrives.
const TOUCH_ENTRY_SCRIPT = `
local raw = redis.call('GET', KEYS[1])
if not raw then return {'missing'} end
local ok, value = pcall(cjson.decode, raw)
if not ok or value.contractVersion ~= 'live-points-v2' or
   value.publicationId ~= ARGV[1] or value.generation ~= tonumber(ARGV[2]) or
   value.state ~= 'PROVISIONAL' then return {'changed'} end
${TIMESTAMP_KEY_SCRIPT}
local current_source = timestamp_key(value.sourceCheckedAt)
local candidate_source = timestamp_key(ARGV[3])
if candidate_source == '' then return {'invalid'} end
if current_source ~= '' and current_source >= candidate_source then return {'stale', raw} end
value.sourceCheckedAt = ARGV[3]
value.checkpointedAt = cjson.null
local encoded = cjson.encode(value)
redis.call('SET', KEYS[1], encoded, 'KEEPTTL')
return {'touched', encoded}
`;

const CHECKPOINT_SCRIPT = `
local raw = redis.call('GET', KEYS[1])
if not raw then return {'missing'} end
local ok, value = pcall(cjson.decode, raw)
if not ok or value.publicationId ~= ARGV[1] or value.generation ~= tonumber(ARGV[2]) then return {'changed'} end
local ttl = redis.call('PTTL', KEYS[1])
if ttl == -2 then return {'changed'} end
value.checkpointedAt = ARGV[3]
local encoded = cjson.encode(value)
if ttl > 0 then
  redis.call('SET', KEYS[1], encoded, 'PX', ttl)
else
  redis.call('SET', KEYS[1], encoded)
end
return {'checkpointed', cjson.encode(value)}
`;

// A previous pointer is a read fallback only. A touch can supersede a write
// without changing the generation, so fence both checks and the marker on
// the observed source and immutable item as well.
const CHECKPOINT_ENTRY_SCRIPT = `
local raw = redis.call('GET', KEYS[1])
if not raw then return {'changed'} end
local ok, value = pcall(cjson.decode, raw)
if not ok or value.publicationId ~= ARGV[1] or value.generation ~= tonumber(ARGV[2]) or
   value.sourceCheckedAt ~= ARGV[3] or type(value.item) ~= 'table' or
   value.item.sha256 ~= ARGV[4] or value.item.key ~= KEYS[2] or
   redis.call('STRLEN', KEYS[2]) ~= value.item.bytes or
   redis.call('GET', KEYS[2] .. ':meta') ~= tostring(value.item.count) .. '|' .. tostring(value.item.bytes) .. '|' .. ARGV[4] then
  return {'changed'}
end
if ARGV[5] == 'active' then return {'active'} end
if ARGV[5] == 'checkpointed' then
  if value.checkpointedAt == nil or value.checkpointedAt == cjson.null then return {'changed'} end
  return {'checkpointed'}
end
value.checkpointedAt = ARGV[5]
local encoded = cjson.encode(value)
redis.call('SET', KEYS[1], encoded, 'KEEPTTL')
return {'checkpointed', encoded}
`;

const CLEAR_CHECKPOINT_DESIRED_SCRIPT = `
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local ok, value = pcall(cjson.decode, raw)
if not ok or value.publicationId ~= ARGV[1] or value.generation ~= tonumber(ARGV[2]) then return 0 end
if ARGV[3] and value.sourceCheckedAt ~= ARGV[3] then return 0 end
return redis.call('DEL', KEYS[1])
`;

const SET_CHECKPOINT_DESIRED_SCRIPT = `
${TIMESTAMP_KEY_SCRIPT}
local existing_raw = redis.call('GET', KEYS[1])
local payload = ARGV[3]
if existing_raw then
  local ok, existing = pcall(cjson.decode, existing_raw)
  if ok and type(existing.generation) == 'number' then
    local candidate_generation = tonumber(ARGV[2])
    if existing.generation > candidate_generation then
      return {'kept', existing_raw}
    end
    if existing.generation == candidate_generation and existing.publicationId ~= ARGV[1] then
      return {'kept', existing_raw}
    end
    if ARGV[5] and existing.generation == candidate_generation and
       timestamp_key(existing.sourceCheckedAt) > timestamp_key(ARGV[5]) then
      return {'kept', existing_raw}
    end
    -- Keep the age of the first outstanding obligation while moving its
    -- desired pointer forward. Continuous score revisions must coalesce into
    -- one checkpoint window instead of resetting the ten-minute clock every
    -- thirty seconds. This script is shared by global and per-entry scopes.
    if existing.generation <= candidate_generation and type(existing.requestedAt) == 'string' and string.len(existing.requestedAt) == 24 then
      local candidateOk, candidate = pcall(cjson.decode, payload)
      if candidateOk and type(candidate) == 'table' then
        candidate.requestedAt = existing.requestedAt
        payload = cjson.encode(candidate)
      end
    end
  end
end
redis.call('SET', KEYS[1], payload, 'EX', ARGV[4])
return {'set', payload}
`;

async function allocateGeneration(
  redis: Redis,
  sequenceKey: string,
  generationFloor = 0,
): Promise<{ generation: number; now: string }> {
  const result = (await redis.eval(
    ALLOCATE_GENERATION_SCRIPT,
    1,
    sequenceKey,
    String(generationFloor),
  )) as [string, string, string];
  const generation = Number(result[0]);
  const seconds = Number(result[1]);
  const micros = Number(result[2]);
  if (
    !Number.isSafeInteger(generation) ||
    generation <= 0 ||
    !Number.isFinite(seconds) ||
    !Number.isFinite(micros)
  ) {
    throw new CacheError('Redis did not allocate a valid V2 generation', 'LIVE_V2_SEQUENCE_FAILED');
  }
  const now = new Date(seconds * 1_000 + Math.floor(micros / 1_000)).toISOString();
  return { generation, now };
}

async function stage(
  redis: Redis,
  items: readonly { manifest: PublicationItem; payload: string }[],
  overwrite = false,
): Promise<void> {
  const pipeline = redis.pipeline();
  for (const item of items) {
    if (overwrite) {
      pipeline.set(item.manifest.key, item.payload, 'PX', STAGING_TTL_MS);
      pipeline.set(
        itemMetadataKey(item.manifest.key),
        `${item.manifest.count}|${item.manifest.bytes}|${item.manifest.sha256}`,
        'PX',
        STAGING_TTL_MS,
      );
    } else {
      pipeline.set(item.manifest.key, item.payload, 'PX', STAGING_TTL_MS, 'NX');
      pipeline.set(
        itemMetadataKey(item.manifest.key),
        `${item.manifest.count}|${item.manifest.bytes}|${item.manifest.sha256}`,
        'PX',
        STAGING_TTL_MS,
        'NX',
      );
    }
  }
  const result = await pipeline.exec();
  if (!result || result.some(([error]) => error))
    throw new CacheError('V2 item staging failed', 'LIVE_V2_STAGE_FAILED');
  const values = await redis.mget(...items.map((item) => item.manifest.key));
  const metadata = await redis.mget(...items.map((item) => itemMetadataKey(item.manifest.key)));
  items.forEach((item, index) => {
    const payload = values[index];
    const expectedMetadata = `${item.manifest.count}|${item.manifest.bytes}|${item.manifest.sha256}`;
    if (
      payload === null ||
      metadata[index] !== expectedMetadata ||
      Buffer.byteLength(payload, 'utf8') !== item.manifest.bytes ||
      sha256(payload) !== item.manifest.sha256
    ) {
      throw new CacheError(
        `V2 item ${item.manifest.name} failed checksum validation`,
        'LIVE_V2_CHECKSUM_FAILED',
      );
    }
    try {
      if (
        publicationItemCount(item.manifest.name, JSON.parse(payload) as unknown) !==
        item.manifest.count
      )
        throw new Error('count');
    } catch {
      throw new CacheError(
        `V2 item ${item.manifest.name} is not valid JSON`,
        'LIVE_V2_PAYLOAD_INVALID',
      );
    }
  });
}

function promotionResult(result: unknown): [string, string?] {
  if (!Array.isArray(result) || typeof result[0] !== 'string')
    throw new CacheError('Invalid V2 promotion result', 'LIVE_V2_PROMOTE_FAILED');
  return result as [string, string?];
}

function sourceDate(value: string | Date): string {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime()))
    throw new CacheError('Invalid V2 source timestamp', 'LIVE_V2_TIME_INVALID');
  return date.toISOString();
}

/** Preserve PostgreSQL microseconds for source and correction fences sent to Redis. */
export function exactTimestamp(value: string | Date): string {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime()))
    throw new CacheError('Invalid V2 correction timestamp', 'LIVE_V2_TIME_INVALID');
  const iso = date.toISOString();
  const fraction =
    typeof value === 'string'
      ? (/[T ]\d{2}:\d{2}:\d{2}\.(\d+)(?:Z|[+-]\d{2}:?\d{2})$/i.exec(value)?.[1] ??
        String(date.getUTCMilliseconds()).padStart(3, '0'))
      : String(date.getUTCMilliseconds()).padStart(3, '0');
  const micros = `${fraction}000000`.slice(0, 6);
  return `${iso.slice(0, 19)}.${micros}Z`;
}

export function buildLivePublicationRevisions(
  previous: LivePublicationV2 | null,
  state: LivePublicationState,
  eventLives: readonly EventLive[],
  fixtures: readonly Fixture[],
  now: string,
  contentTime = now,
): LivePublicationV2['revisions'] {
  const lifecycleRevision = contentHash({ state });
  const fixtureRevision = contentHash(
    fixtures.map((fixture) => ({
      id: fixture.id,
      code: fixture.code,
      event: fixture.event,
      kickoffTime: fixture.kickoffTime,
      teamH: fixture.teamH,
      teamA: fixture.teamA,
      teamHDifficulty: fixture.teamHDifficulty,
      teamADifficulty: fixture.teamADifficulty,
    })),
  );
  // Score-core is deliberately limited to fields used by the projection's
  // score/autosub decisions.  Display and explain changes must not wake every
  // score consumer or advance its revision.
  const scoreRevision = contentHash({
    eventLives: eventLives.map((row) => ({
      eventId: row.eventId,
      elementId: row.elementId,
      minutes: row.minutes,
      starts: row.starts,
      totalPoints: row.totalPoints,
    })),
    fixtureState: fixtures.map((fixture) => ({
      id: fixture.id,
      event: fixture.event,
      finished: fixture.finished,
      finishedProvisional: fixture.finishedProvisional,
      minutes: fixture.minutes,
      started: fixture.started,
      teamHScore: fixture.teamHScore,
      teamAScore: fixture.teamAScore,
    })),
  });
  const displayRevision = contentHash(
    eventLives.map((row) => ({
      elementId: row.elementId,
      minutes: row.minutes,
      goalsScored: row.goalsScored,
      assists: row.assists,
      cleanSheets: row.cleanSheets,
      goalsConceded: row.goalsConceded,
      ownGoals: row.ownGoals,
      penaltiesSaved: row.penaltiesSaved,
      penaltiesMissed: row.penaltiesMissed,
      yellowCards: row.yellowCards,
      redCards: row.redCards,
      saves: row.saves,
      bonus: row.bonus,
      bps: row.bps,
      defensiveContribution: row.defensiveContribution,
      starts: row.starts,
      totalPoints: row.totalPoints,
    })),
  );
  const explainRevision = contentHash(
    eventLives.map((row) => ({
      elementId: row.elementId,
      fixtureBreakdown: row.fixtureBreakdown ?? [],
    })),
  );
  const rulesRevision = contentHash({ algorithm: 'live-points-v2-rules-1' });
  return {
    lifecycle: contentUpdatedAt(previous?.revisions.lifecycle, lifecycleRevision, contentTime),
    fixtureIdentity: contentUpdatedAt(
      previous?.revisions.fixtureIdentity,
      fixtureRevision,
      contentTime,
    ),
    scoreCore: contentUpdatedAt(previous?.revisions.scoreCore, scoreRevision, contentTime),
    displayStats: contentUpdatedAt(previous?.revisions.displayStats, displayRevision, contentTime),
    explain: contentUpdatedAt(previous?.revisions.explain, explainRevision, contentTime),
    rules: contentUpdatedAt(previous?.revisions.rules, rulesRevision, contentTime),
  };
}

export async function publishLivePublicationV2(input: {
  readonly season: string;
  readonly eventId: number;
  readonly state: LivePublicationState;
  readonly sourceCheckedAt: Date | string;
  /** Cutover seed may preserve the legacy publication's semantic content time. */
  readonly contentUpdatedAt?: Date | string;
  readonly expectedNextCheckAt?: Date | string | null;
  readonly eventLives: readonly EventLive[];
  readonly fixtures: readonly Fixture[];
  readonly previous?: LivePublicationV2 | null;
  /**
   * Optional caller-owned raw-pointer CAS base. Seed/recovery callers retain
   * even an invalid active value and bind eligibility to those exact bytes;
   * an empty string means the active key must still be absent.
   */
  readonly expectedCurrentRaw?: string;
  /** PostgreSQL-claimed one-shot cutover recovery; never used by producers. */
  readonly promotionMode?: 'normal' | 'seed-recovery';
  readonly generationFloor?: number;
  readonly redis?: Redis;
}): Promise<{
  readonly publication: LivePublicationV2;
  readonly previous: LivePublicationV2 | null;
  readonly published: boolean;
}> {
  const scope = { season: input.season, eventId: input.eventId } as const;
  assertSeasonEvent(scope);
  const redis = input.redis ?? (await redisSingleton.getClient());
  const allocation = await allocateGeneration(
    redis,
    liveV2Key(scope, 'sequence'),
    Math.max(0, input.generationFloor ?? input.previous?.generation ?? 0),
  );
  const sourceCheckedAt = sourceDate(input.sourceCheckedAt);
  const contentUpdatedAt =
    input.contentUpdatedAt == null ? allocation.now : sourceDate(input.contentUpdatedAt);
  const expectedNextCheckAt =
    input.expectedNextCheckAt == null ? null : sourceDate(input.expectedNextCheckAt);
  const liveItem = buildItem(scope, allocation.generation, 'eventLive', input.eventLives);
  const fixtureItem = buildItem(scope, allocation.generation, 'fixtures', input.fixtures);
  const manifest: LivePublicationV2 = {
    contractVersion: LIVE_POINTS_CONTRACT_VERSION,
    publicationId: randomUUID(),
    generation: allocation.generation,
    season: input.season,
    eventId: input.eventId,
    state: input.state,
    sourceCheckedAt,
    publishedAt: allocation.now,
    checkpointedAt: null,
    expectedNextCheckAt,
    revisions: buildLivePublicationRevisions(
      input.previous ?? null,
      input.state,
      input.eventLives,
      input.fixtures,
      allocation.now,
      contentUpdatedAt,
    ),
    items: { eventLive: liveItem.manifest, fixtures: fixtureItem.manifest },
  };
  await stage(redis, [liveItem, fixtureItem]);
  const currentProof = await readLivePromotionProof(redis, scope);
  if (
    input.expectedCurrentRaw !== undefined &&
    currentProof.pointerRaw !== input.expectedCurrentRaw
  ) {
    throw new CacheError(
      'V2 promotion no longer observes the expected current pointer',
      'LIVE_V2_PROMOTE_CHANGED',
    );
  }
  const [status, detail] = promotionResult(
    await redis.eval(
      PROMOTE_LIVE_SCRIPT,
      3,
      liveV2Key(scope, 'active'),
      liveV2Key(scope, 'previous'),
      liveV2Key(scope, 'sequence'),
      JSON.stringify(manifest),
      String(LIVE_PUBLICATION_PREVIOUS_TTL_MS),
      String(input.state === 'FINALIZED' ? LIVE_PUBLICATION_FINAL_TTL_MS : 0),
      input.promotionMode === 'seed-recovery' ? 'seed-recovery' : '',
      currentProof.pointerRaw,
      currentProof.eventLivePayload,
      currentProof.fixturesPayload,
      currentProof.valid ? '1' : '0',
      liveItem.payload,
      fixtureItem.payload,
    ),
  );
  if (status === 'stale') {
    const stale = parseLiveManifest(detail ?? null, scope);
    if (!stale)
      throw new CacheError('V2 stale response has invalid current', 'LIVE_V2_PROMOTE_FAILED');
    return { publication: stale, previous: stale, published: false };
  }
  if (status === 'changed')
    throw new CacheError(
      'V2 promotion observed a changed current publication; retry the candidate',
      'LIVE_V2_PROMOTE_CHANGED',
    );
  if (status !== 'published')
    throw new CacheError(`V2 promotion failed: ${status}`, 'LIVE_V2_PROMOTE_FAILED');
  return {
    publication: manifest,
    previous: parseLiveManifest(detail ?? null, scope),
    published: true,
  };
}

/**
 * Rebuild the V2 current pointer from an already validated PostgreSQL
 * checkpoint.  The publication identity and generation are preserved so an
 * operator repair does not manufacture a new business revision.  The Lua
 * promotion still applies the normal generation fence and advances the
 * sequence key, so a subsequent producer cannot allocate a lower generation.
 */
export async function restoreLivePublicationV2Checkpoint(input: {
  readonly checkpoint: LivePublicationRead;
  readonly redis?: Redis;
}): Promise<{
  readonly publication: LivePublicationV2;
  readonly previous: LivePublicationV2 | null;
  readonly published: boolean;
}> {
  const publication = input.checkpoint.publication;
  const scope = { season: publication.season, eventId: publication.eventId } as const;
  assertSeasonEvent(scope);
  if (
    publication.contractVersion !== LIVE_POINTS_CONTRACT_VERSION ||
    publication.generation <= 0 ||
    publication.publicationId.length === 0
  ) {
    throw new CacheError('Invalid V2 checkpoint identity', 'LIVE_V2_CHECKPOINT_INVALID');
  }
  const eventLiveItem = buildItem(
    scope,
    publication.generation,
    'eventLive',
    input.checkpoint.eventLives,
  );
  const fixtureItem = buildItem(
    scope,
    publication.generation,
    'fixtures',
    input.checkpoint.fixtures,
  );
  const sameManifest = (left: PublicationItem, right: PublicationItem): boolean =>
    left.name === right.name &&
    left.key === right.key &&
    left.type === right.type &&
    left.count === right.count &&
    left.bytes === right.bytes &&
    left.sha256 === right.sha256;
  if (
    !sameManifest(publication.items.eventLive, eventLiveItem.manifest) ||
    !sameManifest(publication.items.fixtures, fixtureItem.manifest)
  ) {
    throw new CacheError(
      'V2 checkpoint payload does not match its manifest',
      'LIVE_V2_CHECKPOINT_INVALID',
    );
  }
  const redis = input.redis ?? (await redisSingleton.getClient());
  const currentProof = await readLivePromotionProof(redis, scope);
  // Pass restores directly to the promotion script. The payload has already
  // been validated against PostgreSQL's durable proof; writing it inside the
  // same Lua CAS means a conflicting same-generation publication cannot be
  // corrupted by a pre-CAS overwrite of the shared generation keys.
  const [status, detail] = promotionResult(
    await redis.eval(
      PROMOTE_LIVE_SCRIPT,
      3,
      liveV2Key(scope, 'active'),
      liveV2Key(scope, 'previous'),
      liveV2Key(scope, 'sequence'),
      JSON.stringify(publication),
      String(LIVE_PUBLICATION_PREVIOUS_TTL_MS),
      String(publication.state === 'FINALIZED' ? LIVE_PUBLICATION_FINAL_TTL_MS : 0),
      'restore',
      currentProof.pointerRaw,
      currentProof.eventLivePayload,
      currentProof.fixturesPayload,
      currentProof.valid ? '1' : '0',
      eventLiveItem.payload,
      fixtureItem.payload,
    ),
  );
  if (status === 'stale') {
    const stale = parseLiveManifest(detail ?? null, scope);
    if (!stale)
      throw new CacheError(
        'V2 restore stale response has invalid current',
        'LIVE_V2_CHECKPOINT_RESTORE_FAILED',
      );
    return { publication: stale, previous: stale, published: false };
  }
  if (status === 'changed')
    throw new CacheError(
      'V2 checkpoint restore observed a changed current publication; retry the repair',
      'LIVE_V2_CHECKPOINT_RESTORE_CHANGED',
    );
  if (status !== 'published') {
    throw new CacheError(
      `V2 checkpoint restore failed: ${status}`,
      'LIVE_V2_CHECKPOINT_RESTORE_FAILED',
    );
  }
  return {
    publication,
    previous: parseLiveManifest(detail ?? null, scope),
    published: true,
  };
}

export type LiveFinalLeaseResult = Readonly<{
  status: 'renewed' | 'changed' | 'invalid' | 'missing';
  ttlMs: number | null;
}>;

/**
 * Extend a validated FINAL global publication without changing its manifest.
 * The caller owns the threshold decision; this function is intentionally
 * unconditional once invoked so tests and operators can prove the exact
 * active-season lease behavior independently of the scheduler.
 */
export async function renewLivePublicationV2FinalLease(input: {
  readonly publication: LivePublicationV2;
  readonly observedRaw?: string;
  readonly redis?: Redis;
}): Promise<LiveFinalLeaseResult> {
  const publication = input.publication;
  const scope = { season: publication.season, eventId: publication.eventId } as const;
  assertSeasonEvent(scope);
  if (publication.state !== 'FINALIZED') {
    return { status: 'invalid', ttlMs: null };
  }
  const redis = input.redis ?? (await redisSingleton.getClient());
  const observedRaw = input.observedRaw ?? (await redis.get(liveV2Key(scope, 'active'))) ?? '';
  const current = await readLiveCandidate(redis, scope, 'active');
  if (
    !current ||
    current.servedFrom !== 'REDIS_CURRENT' ||
    current.publication.publicationId !== publication.publicationId ||
    current.publication.generation !== publication.generation ||
    current.publication.state !== 'FINALIZED'
  ) {
    return { status: observedRaw === '' ? 'missing' : 'changed', ttlMs: null };
  }
  const rawAfterValidation = (await redis.get(liveV2Key(scope, 'active'))) ?? '';
  if (rawAfterValidation !== observedRaw) return { status: 'changed', ttlMs: null };
  const result = promotionResult(
    await redis.eval(
      RENEW_FINAL_LEASE_LUA,
      1,
      liveV2Key(scope, 'active'),
      observedRaw,
      publication.publicationId,
      String(publication.generation),
      String(LIVE_PUBLICATION_FINAL_TTL_MS),
    ),
  );
  const status = result[0];
  return {
    status:
      status === 'renewed' || status === 'changed' || status === 'invalid' || status === 'missing'
        ? status
        : 'invalid',
    ttlMs: status === 'renewed' ? Number(result[1] ?? 0) : null,
  };
}

export async function promotePreviousLivePublicationV2(
  scope: LiveScope,
  redisClient?: Redis,
): Promise<{
  readonly status: 'promoted' | 'changed' | 'unavailable';
  readonly publication: LivePublicationV2 | null;
}> {
  assertSeasonEvent(scope);
  const redis = redisClient ?? (await redisSingleton.getClient());
  const previous = await readLiveCandidate(redis, scope, 'previous');
  if (!previous) return { status: 'unavailable', publication: null };
  const activeRaw = (await redis.get(liveV2Key(scope, 'active'))) ?? '';
  const previousRaw = (await redis.get(liveV2Key(scope, 'previous'))) ?? '';
  const result = promotionResult(
    await redis.eval(
      PROMOTE_PREVIOUS_LIVE_SCRIPT,
      3,
      liveV2Key(scope, 'active'),
      liveV2Key(scope, 'previous'),
      liveV2Key(scope, 'sequence'),
      activeRaw,
      previousRaw,
      String(LIVE_PUBLICATION_PREVIOUS_TTL_MS),
      String(previous.publication.state === 'FINALIZED' ? LIVE_PUBLICATION_FINAL_TTL_MS : 0),
    ),
  );
  if (result[0] === 'changed') return { status: 'changed', publication: null };
  if (result[0] !== 'promoted') {
    throw new CacheError(`V2 previous promotion failed: ${result[0]}`, 'LIVE_V2_REPAIR_FAILED');
  }
  const promoted = parseLiveManifest(result[1] ?? null, scope);
  if (!promoted)
    throw new CacheError(
      'V2 previous promotion returned invalid manifest',
      'LIVE_V2_REPAIR_FAILED',
    );
  return { status: 'promoted', publication: promoted };
}

async function readLiveCandidate(
  redis: Redis,
  scope: LiveScope,
  pointer: 'active' | 'previous',
): Promise<LivePublicationRead | null> {
  const publication = parseLiveManifest(await redis.get(liveV2Key(scope, pointer)), scope);
  if (!publication) return null;
  const values = await redis.mget(
    publication.items.eventLive.key,
    publication.items.fixtures.key,
    itemMetadataKey(publication.items.eventLive.key),
    itemMetadataKey(publication.items.fixtures.key),
  );
  if (values.some((value) => value === null)) return null;
  const eventLivePayload = values[0] as string;
  const fixturePayload = values[1] as string;
  if (
    Buffer.byteLength(eventLivePayload, 'utf8') !== publication.items.eventLive.bytes ||
    sha256(eventLivePayload) !== publication.items.eventLive.sha256 ||
    Buffer.byteLength(fixturePayload, 'utf8') !== publication.items.fixtures.bytes ||
    sha256(fixturePayload) !== publication.items.fixtures.sha256 ||
    values[2] !==
      `${publication.items.eventLive.count}|${publication.items.eventLive.bytes}|${publication.items.eventLive.sha256}` ||
    values[3] !==
      `${publication.items.fixtures.count}|${publication.items.fixtures.bytes}|${publication.items.fixtures.sha256}`
  )
    return null;
  try {
    const eventLives = JSON.parse(eventLivePayload) as unknown;
    const parsedFixtures = JSON.parse(fixturePayload) as unknown;
    if (
      !Array.isArray(eventLives) ||
      !Array.isArray(parsedFixtures) ||
      itemCount(eventLives) !== publication.items.eventLive.count ||
      itemCount(parsedFixtures) !== publication.items.fixtures.count ||
      !eventLives.every(
        (row) =>
          row !== null &&
          typeof row === 'object' &&
          Number.isSafeInteger((row as { eventId?: unknown }).eventId) &&
          (row as { eventId: number }).eventId === scope.eventId &&
          Number.isSafeInteger((row as { elementId?: unknown }).elementId) &&
          (row as { elementId: number }).elementId > 0 &&
          Number.isSafeInteger((row as { totalPoints?: unknown }).totalPoints),
      ) ||
      new Set(eventLives.map((row) => (row as { elementId: number }).elementId)).size !==
        eventLives.length ||
      !parsedFixtures.every(
        (fixture) =>
          fixture !== null &&
          typeof fixture === 'object' &&
          Number.isSafeInteger((fixture as { id?: unknown }).id) &&
          (fixture as { id: number }).id > 0 &&
          Number.isSafeInteger((fixture as { teamH?: unknown }).teamH) &&
          Number.isSafeInteger((fixture as { teamA?: unknown }).teamA) &&
          ((fixture as { event?: unknown }).event === null ||
            (fixture as { event?: unknown }).event === scope.eventId),
      ) ||
      new Set(parsedFixtures.map((fixture) => (fixture as { id: number }).id)).size !==
        parsedFixtures.length
    )
      return null;
    // Redis stores JSON, so Date fields arrive as strings. Rehydrate and
    // validate the domain object before returning it; otherwise a cold
    // checkpoint replay can pass the manifest checks but fail when the
    // fixture repository binds kickoffTime/createdAt/updatedAt as dates.
    const fixtures = validateSerializedFixtures(parsedFixtures);
    return {
      publication,
      eventLives: eventLives as EventLive[],
      fixtures,
      servedFrom: pointer === 'active' ? 'REDIS_CURRENT' : 'REDIS_PREVIOUS',
    };
  } catch {
    return null;
  }
}

type LivePromotionProof = {
  readonly pointerRaw: string;
  readonly eventLivePayload: string;
  readonly fixturesPayload: string;
  readonly valid: boolean;
};

function validLivePromotionPayloads(
  scope: LiveScope,
  publication: LivePublicationV2,
  eventLivePayload: string,
  fixturePayload: string,
  eventLiveMetadata: string | null,
  fixtureMetadata: string | null,
): boolean {
  if (
    Buffer.byteLength(eventLivePayload, 'utf8') !== publication.items.eventLive.bytes ||
    sha256(eventLivePayload) !== publication.items.eventLive.sha256 ||
    Buffer.byteLength(fixturePayload, 'utf8') !== publication.items.fixtures.bytes ||
    sha256(fixturePayload) !== publication.items.fixtures.sha256 ||
    eventLiveMetadata !==
      `${publication.items.eventLive.count}|${publication.items.eventLive.bytes}|${publication.items.eventLive.sha256}` ||
    fixtureMetadata !==
      `${publication.items.fixtures.count}|${publication.items.fixtures.bytes}|${publication.items.fixtures.sha256}`
  ) {
    return false;
  }
  try {
    const eventLives = JSON.parse(eventLivePayload) as unknown;
    const parsedFixtures = JSON.parse(fixturePayload) as unknown;
    if (
      !Array.isArray(eventLives) ||
      !Array.isArray(parsedFixtures) ||
      itemCount(eventLives) !== publication.items.eventLive.count ||
      itemCount(parsedFixtures) !== publication.items.fixtures.count ||
      !eventLives.every(
        (row) =>
          row !== null &&
          typeof row === 'object' &&
          Number.isSafeInteger((row as { eventId?: unknown }).eventId) &&
          (row as { eventId: number }).eventId === scope.eventId &&
          Number.isSafeInteger((row as { elementId?: unknown }).elementId) &&
          (row as { elementId: number }).elementId > 0 &&
          Number.isSafeInteger((row as { totalPoints?: unknown }).totalPoints),
      ) ||
      new Set(eventLives.map((row) => (row as { elementId: number }).elementId)).size !==
        eventLives.length ||
      !parsedFixtures.every(
        (fixture) =>
          fixture !== null &&
          typeof fixture === 'object' &&
          Number.isSafeInteger((fixture as { id?: unknown }).id) &&
          (fixture as { id: number }).id > 0 &&
          Number.isSafeInteger((fixture as { teamH?: unknown }).teamH) &&
          Number.isSafeInteger((fixture as { teamA?: unknown }).teamA) &&
          ((fixture as { event?: unknown }).event === null ||
            (fixture as { event?: unknown }).event === scope.eventId),
      ) ||
      new Set(parsedFixtures.map((fixture) => (fixture as { id: number }).id)).size !==
        parsedFixtures.length
    ) {
      return false;
    }
    validateSerializedFixtures(parsedFixtures);
    return true;
  } catch {
    return false;
  }
}

async function readLivePromotionProof(redis: Redis, scope: LiveScope): Promise<LivePromotionProof> {
  const pointerRaw = (await redis.get(liveV2Key(scope, 'active'))) ?? '';
  if (!pointerRaw) {
    return { pointerRaw, eventLivePayload: '', fixturesPayload: '', valid: true };
  }
  const publication = parseLiveManifest(pointerRaw, scope);
  if (!publication) {
    return { pointerRaw, eventLivePayload: '', fixturesPayload: '', valid: false };
  }
  const [eventLivePayload, fixturePayload, eventLiveMetadata, fixtureMetadata] = await redis.mget(
    publication.items.eventLive.key,
    publication.items.fixtures.key,
    itemMetadataKey(publication.items.eventLive.key),
    itemMetadataKey(publication.items.fixtures.key),
  );
  const eventLive = eventLivePayload ?? '';
  const fixtures = fixturePayload ?? '';
  return {
    pointerRaw,
    eventLivePayload: eventLive,
    fixturesPayload: fixtures,
    valid:
      eventLivePayload !== null &&
      fixturePayload !== null &&
      validLivePromotionPayloads(
        scope,
        publication,
        eventLive,
        fixtures,
        eventLiveMetadata,
        fixtureMetadata,
      ),
  };
}

export async function readLivePublicationV2(
  scope: LiveScope,
  redisClient?: Redis,
): Promise<LivePublicationRead | null> {
  assertSeasonEvent(scope);
  const redis = redisClient ?? (await redisSingleton.getClient());
  return (
    (await readLiveCandidate(redis, scope, 'active')) ??
    (await readLiveCandidate(redis, scope, 'previous'))
  );
}

/** Read only the active/previous publication manifest for control paths. */
export async function readLivePublicationV2Manifest(
  scope: LiveScope,
  redisClient?: Redis,
): Promise<LivePublicationV2 | null> {
  assertSeasonEvent(scope);
  const redis = redisClient ?? (await redisSingleton.getClient());
  for (const pointer of ['active', 'previous'] as const) {
    const publication = parseLiveManifest(await redis.get(liveV2Key(scope, pointer)), scope);
    if (publication) return publication;
  }
  return null;
}

/** Preserve the exact active bytes for cutover eligibility and Lua CAS. */
export async function readLivePublicationV2ActiveRaw(
  scope: LiveScope,
  redisClient?: Redis,
): Promise<string> {
  assertSeasonEvent(scope);
  const redis = redisClient ?? (await redisSingleton.getClient());
  return (await redis.get(liveV2Key(scope, 'active'))) ?? '';
}

/** Read one pointer for diagnostics and protected repair tooling. */
export async function readLivePublicationV2Pointer(
  scope: LiveScope,
  pointer: 'active' | 'previous',
  redisClient?: Redis,
): Promise<LivePublicationRead | null> {
  assertSeasonEvent(scope);
  const redis = redisClient ?? (await redisSingleton.getClient());
  return readLiveCandidate(redis, scope, pointer);
}

/**
 * Read one exact publication generation.  This is used by background capture
 * code as an ordering fence; it never falls back to a different event or a
 * newer generation just because the requested one is missing.
 */
export async function readLivePublicationV2ByReference(
  scope: LiveScope,
  reference: { readonly publicationId: string; readonly generation: number },
  redisClient?: Redis,
): Promise<LivePublicationRead | null> {
  assertSeasonEvent(scope);
  if (
    !reference.publicationId ||
    !Number.isSafeInteger(reference.generation) ||
    reference.generation <= 0
  ) {
    return null;
  }
  const redis = redisClient ?? (await redisSingleton.getClient());
  for (const pointer of ['active', 'previous'] as const) {
    const candidate = await readLiveCandidate(redis, scope, pointer);
    if (
      candidate &&
      candidate.publication.publicationId === reference.publicationId &&
      candidate.publication.generation === reference.generation
    ) {
      return candidate;
    }
  }
  return null;
}

export async function touchLivePublicationV2(
  publication: LivePublicationV2,
  sourceCheckedAt: Date | string,
  expectedNextCheckAt: Date | string | null,
  redisClient?: Redis,
): Promise<LivePublicationV2 | null> {
  const scope = { season: publication.season, eventId: publication.eventId } as const;
  const redis = redisClient ?? (await redisSingleton.getClient());
  const result = promotionResult(
    await redis.eval(
      TOUCH_SCRIPT,
      1,
      liveV2Key(scope, 'active'),
      publication.publicationId,
      String(publication.generation),
      typeof sourceCheckedAt === 'string' && /\.\d{4,}/.test(sourceCheckedAt)
        ? exactTimestamp(sourceCheckedAt)
        : sourceDate(sourceCheckedAt),
      expectedNextCheckAt == null ? '' : sourceDate(expectedNextCheckAt),
    ),
  );
  return result[0] === 'touched' || result[0] === 'stale'
    ? parseLiveManifest(result[1] ?? null, scope)
    : readLivePublicationV2(scope, redis).then((value) => value?.publication ?? null);
}

/**
 * Advance an unchanged provisional entry input's source observation without
 * allocating a new generation or changing its immutable payload item.
 */
export async function touchEntryLiveInputV2(
  publication: EntryLivePublicationV2,
  sourceCheckedAt: Date | string,
  redisClient?: Redis,
): Promise<EntryLivePublicationV2 | null> {
  const scope = {
    season: publication.season,
    eventId: publication.eventId,
    entryId: publication.entryId,
  } as const;
  assertEntryScope(scope);
  const redis = redisClient ?? (await redisSingleton.getClient());
  const result = promotionResult(
    await redis.eval(
      TOUCH_ENTRY_SCRIPT,
      1,
      entryLiveV2Key(scope, 'active'),
      publication.publicationId,
      String(publication.generation),
      exactTimestamp(sourceCheckedAt),
    ),
  );
  if (result[0] === 'stale') return parseEntryManifest(result[1] ?? null, scope);
  if (result[0] !== 'touched') return null;
  return parseEntryManifest(result[1] ?? null, scope);
}

export async function markLivePublicationCheckpointedV2(
  publication: LivePublicationV2,
  checkpointedAt: Date | string,
  redisClient?: Redis,
): Promise<LivePublicationV2 | null> {
  const scope = { season: publication.season, eventId: publication.eventId } as const;
  const redis = redisClient ?? (await redisSingleton.getClient());
  const result = promotionResult(
    await redis.eval(
      CHECKPOINT_SCRIPT,
      1,
      liveV2Key(scope, 'active'),
      publication.publicationId,
      String(publication.generation),
      sourceDate(checkpointedAt),
    ),
  );
  return result[0] === 'checkpointed' ? parseLiveManifest(result[1] ?? null, scope) : null;
}

export interface LiveCheckpointDesiredV2 {
  readonly contractVersion: typeof LIVE_POINTS_CONTRACT_VERSION;
  readonly season: string;
  readonly eventId: number;
  readonly publicationId: string;
  readonly generation: number;
  readonly requestedAt: string;
}

export async function setLiveCheckpointDesiredV2(
  publication: LivePublicationV2,
  requestedAt: Date | string = new Date(),
  redisClient?: Redis,
): Promise<LiveCheckpointDesiredV2> {
  const scope = { season: publication.season, eventId: publication.eventId } as const;
  const desired: LiveCheckpointDesiredV2 = {
    contractVersion: LIVE_POINTS_CONTRACT_VERSION,
    season: publication.season,
    eventId: publication.eventId,
    publicationId: publication.publicationId,
    generation: publication.generation,
    requestedAt: sourceDate(requestedAt),
  };
  const redis = redisClient ?? (await redisSingleton.getClient());
  const result = promotionResult(
    await redis.eval(
      SET_CHECKPOINT_DESIRED_SCRIPT,
      1,
      liveV2CheckpointDesiredKey(scope),
      desired.publicationId,
      String(desired.generation),
      JSON.stringify(desired),
      String(7 * 24 * 60 * 60),
    ),
  );
  const persisted = JSON.parse(result[1] ?? JSON.stringify(desired)) as unknown;
  if (
    !isRecord(persisted) ||
    persisted.contractVersion !== LIVE_POINTS_CONTRACT_VERSION ||
    persisted.season !== scope.season ||
    persisted.eventId !== scope.eventId ||
    typeof persisted.publicationId !== 'string' ||
    typeof persisted.generation !== 'number' ||
    !Number.isSafeInteger(persisted.generation) ||
    persisted.generation <= 0 ||
    !validIso(persisted.requestedAt)
  ) {
    throw new CacheError(
      'Redis stored an invalid V2 checkpoint obligation',
      'LIVE_V2_CHECKPOINT_DESIRED_INVALID',
    );
  }
  return persisted as unknown as LiveCheckpointDesiredV2;
}

export async function readLiveCheckpointDesiredV2(
  scope: LiveScope,
  redisClient?: Redis,
): Promise<LiveCheckpointDesiredV2 | null> {
  assertSeasonEvent(scope);
  const redis = redisClient ?? (await redisSingleton.getClient());
  const raw = await redis.get(liveV2CheckpointDesiredKey(scope));
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as unknown;
    if (
      !isRecord(value) ||
      value.contractVersion !== LIVE_POINTS_CONTRACT_VERSION ||
      value.season !== scope.season ||
      value.eventId !== scope.eventId ||
      typeof value.publicationId !== 'string' ||
      typeof value.generation !== 'number' ||
      !Number.isSafeInteger(value.generation) ||
      value.generation <= 0 ||
      !validIso(value.requestedAt)
    )
      return null;
    return value as unknown as LiveCheckpointDesiredV2;
  } catch {
    return null;
  }
}

export async function clearLiveCheckpointDesiredV2(
  desired: LiveCheckpointDesiredV2,
  redisClient?: Redis,
): Promise<boolean> {
  const scope = { season: desired.season, eventId: desired.eventId } as const;
  const redis = redisClient ?? (await redisSingleton.getClient());
  return (
    Number(
      await redis.eval(
        CLEAR_CHECKPOINT_DESIRED_SCRIPT,
        1,
        liveV2CheckpointDesiredKey(scope),
        desired.publicationId,
        String(desired.generation),
      ),
    ) === 1
  );
}

function buildEntryInputFromPicks(
  season: string,
  eventId: number,
  entryId: number,
  picks: RawFPLEntryEventPicksResponse,
  sourceCheckedAt: string,
  assistantManagerPoints?: AssistantManagerPointsFact,
): EntryLiveInputV2 {
  const normalized = picks.picks
    .map((pick) => ({
      element: pick.element,
      position: pick.position,
      multiplier: pick.multiplier,
      isCaptain: pick.is_captain,
      isViceCaptain: pick.is_vice_captain,
    }))
    .sort((left, right) => left.position - right.position) as unknown as Exactly15Picks;
  const picksRevision = contentHash({
    picks: normalized,
    chip: picks.active_chip,
    reportedEventPoints: picks.entry_history.points,
    assistantManagerPoints: assistantManagerPoints ?? null,
    transferCount: picks.entry_history.event_transfers,
    transferCost: picks.entry_history.event_transfers_cost,
  });
  return {
    contractVersion: LIVE_POINTS_CONTRACT_VERSION,
    season,
    eventId,
    entryId,
    picksBase: {
      revision: picksRevision,
      contentUpdatedAt: sourceCheckedAt,
      picks: normalized,
      chip: picks.active_chip ?? null,
      reportedEventPoints: picks.entry_history.points,
      ...(assistantManagerPoints ? { assistantManagerPoints } : {}),
      transferCount: picks.entry_history.event_transfers,
      transferCost: picks.entry_history.event_transfers_cost,
    },
    previousTotals: null,
    officialAdjustment: null,
    finalResult: null,
  };
}

export async function publishEntryLiveInputV2(input: {
  readonly season: string;
  readonly eventId: number;
  readonly entryId: number;
  readonly input: EntryLiveInputV2;
  readonly sourceCheckedAt: Date | string;
  /** Preserve PostgreSQL microseconds for a finalized source observation. */
  readonly preserveSourceCheckedAtPrecision?: boolean;
  /** Zero is explicit evidence that no durable V2 head exists. */
  readonly generationFloor: number;
  /** Canonical event fence or audited, entry-scoped explicit correction fence. */
  readonly finalizationCorrectionBoundary?: Date | string;
  /** Explicit corrections must target the exact validated current publication. */
  readonly expectedCurrentPublication?: {
    readonly publicationId: string;
    readonly generation: number;
    readonly contentSha256: string;
  };
  /** Allow only an exact, identity-fenced rebind at the existing FINAL boundary. */
  readonly allowFinalSameBoundaryRebind?: boolean;
  readonly redis?: Redis;
}): Promise<{
  readonly publication: EntryLivePublicationV2;
  readonly previous: EntryLivePublicationV2 | null;
  readonly published: boolean;
}> {
  const scope = { season: input.season, eventId: input.eventId, entryId: input.entryId } as const;
  assertEntryScope(scope);
  if (!validateEntryLiveInputV2(input.input, scope))
    throw new CacheError('Invalid V2 entry input', 'LIVE_V2_ENTRY_INPUT_INVALID');
  if (!Number.isSafeInteger(input.generationFloor) || input.generationFloor < 0) {
    throw new CacheError(
      'Entry V2 publication requires a durable generation floor',
      'LIVE_V2_ENTRY_GENERATION_FLOOR_REQUIRED',
    );
  }
  if (
    input.allowFinalSameBoundaryRebind === true &&
    (input.input.finalResult === null ||
      input.finalizationCorrectionBoundary === undefined ||
      input.expectedCurrentPublication === undefined)
  ) {
    throw new CacheError(
      'Same-boundary FINAL rebind requires a finalized input, correction boundary, and current publication fence',
      'LIVE_V2_ENTRY_SAME_BOUNDARY_REBIND_INVALID',
    );
  }
  const redis = input.redis ?? (await redisSingleton.getClient());
  const current = await readEntryLiveInputV2(scope, redis);
  const allocation = await allocateGeneration(
    redis,
    entryLiveV2Key(scope, 'sequence'),
    Math.max(input.generationFloor, current?.publication.generation ?? 0),
  );
  const sourceCheckedAt = input.preserveSourceCheckedAtPrecision
    ? exactTimestamp(input.sourceCheckedAt)
    : sourceDate(input.sourceCheckedAt);
  const item = buildEntryItem(scope, allocation.generation, input.input);
  const publication: EntryLivePublicationV2 = {
    contractVersion: LIVE_POINTS_CONTRACT_VERSION,
    publicationId: randomUUID(),
    generation: allocation.generation,
    season: input.season,
    eventId: input.eventId,
    entryId: input.entryId,
    state: input.input.finalResult === null ? 'PROVISIONAL' : 'FINAL',
    sourceCheckedAt,
    publishedAt: allocation.now,
    checkpointedAt: null,
    expectedNextCheckAt: null,
    item: item.manifest,
  };
  await stage(redis, [item]);
  const currentProof = await readEntryPromotionProof(redis, scope);
  if (input.expectedCurrentPublication) {
    const observed = parseEntryManifest(currentProof.pointerRaw, scope);
    const expected = input.expectedCurrentPublication;
    if (
      !currentProof.valid ||
      observed?.publicationId !== expected.publicationId ||
      observed.generation !== expected.generation ||
      observed.item.sha256 !== expected.contentSha256
    ) {
      throw new CacheError(
        'Explicit FINAL correction identity changed',
        'LIVE_V2_ENTRY_PROMOTE_CHANGED',
      );
    }
  }
  const [status, detail] = promotionResult(
    await redis.eval(
      PROMOTE_ENTRY_SCRIPT,
      4,
      entryLiveV2Key(scope, 'active'),
      entryLiveV2Key(scope, 'previous'),
      entryLiveV2ItemKey(scope, allocation.generation),
      entryLiveV2Key(scope, 'sequence'),
      JSON.stringify(publication),
      String(LIVE_PUBLICATION_PREVIOUS_TTL_MS),
      String(publication.state === 'FINAL' ? LIVE_PUBLICATION_FINAL_TTL_MS : 0),
      currentProof.pointerRaw,
      currentProof.payload,
      currentProof.valid ? '1' : '0',
      item.payload,
      input.finalizationCorrectionBoundary
        ? exactTimestamp(input.finalizationCorrectionBoundary)
        : '',
      input.allowFinalSameBoundaryRebind === true ? '1' : '0',
    ),
  );
  if (status === 'stale') {
    const stale = parseEntryManifest(detail ?? null, scope);
    if (!stale)
      throw new CacheError(
        'V2 stale entry response has invalid current',
        'LIVE_V2_ENTRY_PROMOTE_FAILED',
      );
    return { publication: stale, previous: stale, published: false };
  }
  if (status === 'changed')
    throw new CacheError(
      'V2 entry promotion observed a changed current publication; retry the candidate',
      'LIVE_V2_ENTRY_PROMOTE_CHANGED',
    );
  if (status !== 'published')
    throw new CacheError(`V2 entry promotion failed: ${status}`, 'LIVE_V2_ENTRY_PROMOTE_FAILED');
  return { publication, previous: parseEntryManifest(detail ?? null, scope), published: true };
}

/**
 * FINAL_RESULT is a milestone publication, never a periodic live heartbeat.
 * It is built only from a complete entry result that was observed after the
 * event's data_checked fence.  The ordinary picks publisher is not allowed to
 * downgrade this input back to a provisional projection.
 */
export async function publishEntryLiveFinalResultV2(input: {
  readonly season: string;
  readonly eventId: number;
  readonly entryId: number;
  readonly sourceCheckedAt: Date | string;
  readonly dataCheckedAt: Date | string;
  /** Canonical finalized-event boundary used to fence correction promotion. */
  readonly finalizationCorrectionBoundary?: Date | string;
  readonly finalResult: {
    readonly score: FinalScore;
    readonly picks: Exactly15Picks;
    readonly automaticSubs: readonly OfficialSubstitution[];
  };
  readonly redis?: Redis;
}): Promise<{
  readonly publication: EntryLivePublicationV2;
  readonly previous: EntryLivePublicationV2 | null;
  readonly published: boolean;
}> {
  const scope = { season: input.season, eventId: input.eventId, entryId: input.entryId } as const;
  assertEntryScope(scope);
  const sourceCheckedAt = exactTimestamp(input.sourceCheckedAt);
  const dataCheckedAt = exactTimestamp(input.dataCheckedAt);
  if (isFreshnessBoundaryNewer(sourceCheckedAt, dataCheckedAt)) {
    throw new CacheError(
      'Final V2 entry result predates the event data_checked fence',
      'LIVE_V2_FINAL_EVIDENCE_STALE',
    );
  }
  const current = await readEntryLiveInputV2(scope, input.redis);
  if (!current) {
    throw new CacheError(
      'Final V2 entry result has no complete base input',
      'LIVE_V2_FINAL_INPUT_MISSING',
    );
  }
  const multipliers = input.finalResult.picks.map((pick) => ({
    element: pick.element,
    multiplier: pick.multiplier,
  }));
  const officialAdjustmentRevision = contentHash({
    dataCheckedAt,
    multipliers,
    automaticSubs: input.finalResult.automaticSubs,
  });
  const finalResultRevision = contentHash({
    dataCheckedAt,
    score: input.finalResult.score,
    picks: input.finalResult.picks,
    automaticSubs: input.finalResult.automaticSubs,
  });
  if (current.input.finalResult?.revision === finalResultRevision) {
    return { publication: current.publication, previous: null, published: false };
  }
  const nextInput: EntryLiveInputV2 = {
    ...current.input,
    officialAdjustment: {
      revision: officialAdjustmentRevision,
      multipliers,
      automaticSubs: input.finalResult.automaticSubs,
    },
    finalResult: {
      revision: finalResultRevision,
      score: input.finalResult.score,
      picks: input.finalResult.picks,
      automaticSubs: input.finalResult.automaticSubs,
    },
  };
  if (!validateEntryLiveInputV2(nextInput, scope)) {
    throw new CacheError('Invalid final V2 entry input', 'LIVE_V2_FINAL_INPUT_INVALID');
  }
  return publishEntryLiveInputV2({
    season: input.season,
    eventId: input.eventId,
    entryId: input.entryId,
    input: nextInput,
    sourceCheckedAt,
    preserveSourceCheckedAtPrecision: true,
    generationFloor: current.publication.generation,
    finalizationCorrectionBoundary: input.finalizationCorrectionBoundary ?? dataCheckedAt,
    redis: input.redis,
  });
}

async function readEntryCandidate(
  redis: Redis,
  scope: EntryScope,
  pointer: 'active' | 'previous',
): Promise<EntryLivePublicationRead | null> {
  const publication = parseEntryManifest(await redis.get(entryLiveV2Key(scope, pointer)), scope);
  if (!publication) return null;
  const [payload, metadata] = await redis.mget(
    publication.item.key,
    itemMetadataKey(publication.item.key),
  );
  if (
    payload === null ||
    metadata !== `${publication.item.count}|${publication.item.bytes}|${publication.item.sha256}` ||
    Buffer.byteLength(payload, 'utf8') !== publication.item.bytes ||
    sha256(payload) !== publication.item.sha256
  )
    return null;
  try {
    const input = JSON.parse(payload) as unknown;
    if (
      !validateEntryLiveInputV2(input, scope) ||
      itemCount(input.picksBase.picks) !== publication.item.count ||
      !entryPublicationStateMatchesInput(publication, input)
    )
      return null;
    return {
      publication,
      input,
      servedFrom: pointer === 'active' ? 'REDIS_CURRENT' : 'REDIS_PREVIOUS',
    };
  } catch {
    return null;
  }
}

/**
 * Renew one complete FINAL entry input using only Redis TTL operations.  The
 * active pointer is the CAS fence; the reader validation above the Lua call
 * additionally proves the JSON checksum and the FINAL/input relationship.
 */
export async function renewEntryLiveInputV2FinalLease(input: {
  readonly publication: EntryLivePublicationV2;
  readonly observedRaw?: string;
  readonly redis?: Redis;
}): Promise<LiveFinalLeaseResult> {
  const publication = input.publication;
  const scope = {
    season: publication.season,
    eventId: publication.eventId,
    entryId: publication.entryId,
  } as const;
  assertEntryScope(scope);
  if (publication.state !== 'FINAL') return { status: 'invalid', ttlMs: null };
  const redis = input.redis ?? (await redisSingleton.getClient());
  const observedRaw = input.observedRaw ?? (await redis.get(entryLiveV2Key(scope, 'active'))) ?? '';
  const current = await readEntryCandidate(redis, scope, 'active');
  if (
    !current ||
    current.servedFrom !== 'REDIS_CURRENT' ||
    current.publication.publicationId !== publication.publicationId ||
    current.publication.generation !== publication.generation ||
    current.publication.state !== 'FINAL' ||
    current.input.finalResult === null
  ) {
    return { status: observedRaw === '' ? 'missing' : 'changed', ttlMs: null };
  }
  const rawAfterValidation = (await redis.get(entryLiveV2Key(scope, 'active'))) ?? '';
  if (rawAfterValidation !== observedRaw) return { status: 'changed', ttlMs: null };
  const result = promotionResult(
    await redis.eval(
      RENEW_ENTRY_FINAL_LEASE_LUA,
      1,
      entryLiveV2Key(scope, 'active'),
      observedRaw,
      publication.publicationId,
      String(publication.generation),
      String(LIVE_PUBLICATION_FINAL_TTL_MS),
    ),
  );
  const status = result[0];
  return {
    status:
      status === 'renewed' || status === 'changed' || status === 'invalid' || status === 'missing'
        ? status
        : 'invalid',
    ttlMs: status === 'renewed' ? Number(result[1] ?? 0) : null,
  };
}

/**
 * Restore a FINAL entry input from its durable head.  Unlike the ordinary
 * publisher this path never allocates a generation or a publication id.  A
 * different live FINAL identity is treated as a conflict and left untouched;
 * only an absent/corrupt/provisional current can be repaired from the head.
 */
export async function restoreEntryLiveInputV2Checkpoint(input: {
  readonly publication: EntryLivePublicationV2;
  readonly liveInput: EntryLiveInputV2;
  readonly redis?: Redis;
}): Promise<{ readonly publication: EntryLivePublicationV2; readonly restored: boolean }> {
  const publication = input.publication;
  const scope = {
    season: publication.season,
    eventId: publication.eventId,
    entryId: publication.entryId,
  } as const;
  assertEntryScope(scope);
  if (
    publication.state !== 'FINAL' ||
    !validateEntryLiveInputV2(input.liveInput, scope) ||
    input.liveInput.finalResult === null
  ) {
    throw new CacheError('Invalid FINAL entry checkpoint', 'LIVE_V2_ENTRY_CHECKPOINT_INVALID');
  }
  const item = buildEntryItem(scope, publication.generation, input.liveInput);
  if (
    publication.contractVersion !== LIVE_POINTS_CONTRACT_VERSION ||
    publication.publicationId.length === 0 ||
    publication.item.name !== item.manifest.name ||
    publication.item.key !== item.manifest.key ||
    publication.item.type !== item.manifest.type ||
    publication.item.count !== item.manifest.count ||
    publication.item.bytes !== item.manifest.bytes ||
    publication.item.sha256 !== item.manifest.sha256
  ) {
    throw new CacheError(
      'FINAL entry checkpoint payload does not match its manifest',
      'LIVE_V2_ENTRY_CHECKPOINT_INVALID',
    );
  }
  const redis = input.redis ?? (await redisSingleton.getClient());
  const observedRaw = (await redis.get(entryLiveV2Key(scope, 'active'))) ?? '';
  const result = promotionResult(
    await redis.eval(
      RESTORE_ENTRY_FINAL_LUA,
      3,
      entryLiveV2Key(scope, 'active'),
      entryLiveV2Key(scope, 'previous'),
      entryLiveV2Key(scope, 'sequence'),
      JSON.stringify(publication),
      observedRaw,
      item.payload,
      String(LIVE_PUBLICATION_PREVIOUS_TTL_MS),
      String(LIVE_PUBLICATION_FINAL_TTL_MS),
    ),
  );
  if (result[0] === 'changed') {
    throw new CacheError(
      'FINAL entry checkpoint restore observed a changed current publication',
      'LIVE_V2_ENTRY_CHECKPOINT_RESTORE_CHANGED',
    );
  }
  if (result[0] === 'conflict' || result[0] === 'scope_mismatch') {
    throw new CacheError(
      `FINAL entry checkpoint restore refused ${result[0]} current publication`,
      'LIVE_V2_ENTRY_CHECKPOINT_CONFLICT',
    );
  }
  if (result[0] !== 'restored') {
    throw new CacheError(
      `FINAL entry checkpoint restore failed: ${result[0]}`,
      'LIVE_V2_ENTRY_CHECKPOINT_RESTORE_FAILED',
    );
  }
  return { publication, restored: true };
}

type EntryPromotionProof = {
  readonly pointerRaw: string;
  readonly payload: string;
  readonly valid: boolean;
};

async function readEntryPromotionProof(
  redis: Redis,
  scope: EntryScope,
): Promise<EntryPromotionProof> {
  const pointerRaw = (await redis.get(entryLiveV2Key(scope, 'active'))) ?? '';
  if (!pointerRaw) return { pointerRaw, payload: '', valid: true };
  const publication = parseEntryManifest(pointerRaw, scope);
  if (!publication) return { pointerRaw, payload: '', valid: false };
  const [payload, metadata] = await redis.mget(
    publication.item.key,
    itemMetadataKey(publication.item.key),
  );
  const value = payload ?? '';
  let valid =
    payload !== null &&
    metadata === `${publication.item.count}|${publication.item.bytes}|${publication.item.sha256}` &&
    Buffer.byteLength(value, 'utf8') === publication.item.bytes &&
    sha256(value) === publication.item.sha256;
  if (valid) {
    try {
      const input = JSON.parse(value) as unknown;
      valid =
        validateEntryLiveInputV2(input, scope) &&
        itemCount(input.picksBase.picks) === publication.item.count &&
        entryPublicationStateMatchesInput(publication, input);
    } catch {
      valid = false;
    }
  }
  return { pointerRaw, payload: value, valid };
}

export async function readEntryLiveInputV2(
  scope: EntryScope,
  redisClient?: Redis,
): Promise<EntryLivePublicationRead | null> {
  assertEntryScope(scope);
  const redis = redisClient ?? (await redisSingleton.getClient());
  return (
    (await readEntryCandidate(redis, scope, 'active')) ??
    (await readEntryCandidate(redis, scope, 'previous'))
  );
}

/**
 * Read several entry inputs with two pointer reads and one immutable-item
 * batch.  League publishing uses this instead of issuing a Redis round trip
 * for every roster member; the validation and current/previous fallback are
 * identical to the single-entry reader.
 */
export async function readEntryLiveInputsV2(
  scopes: readonly EntryScope[],
  redisClient?: Redis,
): Promise<ReadonlyMap<number, EntryLivePublicationRead>> {
  if (scopes.length === 0) return new Map();
  for (const scope of scopes) assertEntryScope(scope);
  const redis = redisClient ?? (await redisSingleton.getClient());
  const pointerValues = await redis.mget(
    ...scopes.flatMap((scope) => [
      entryLiveV2Key(scope, 'active'),
      entryLiveV2Key(scope, 'previous'),
    ]),
  );
  const candidates = scopes.flatMap((scope, scopeIndex) =>
    (['active', 'previous'] as const).map((pointer, pointerIndex) => ({
      scope,
      pointer,
      publication: parseEntryManifest(pointerValues[scopeIndex * 2 + pointerIndex] ?? null, scope),
    })),
  );
  const itemKeys = [
    ...new Set(
      candidates.flatMap((candidate) =>
        candidate.publication
          ? [candidate.publication.item.key, itemMetadataKey(candidate.publication.item.key)]
          : [],
      ),
    ),
  ];
  const itemValues = itemKeys.length > 0 ? await redis.mget(...itemKeys) : [];
  const itemMap = new Map(itemKeys.map((key, index) => [key, itemValues[index] ?? null]));
  const candidatesByEntry = new Map<number, typeof candidates>();
  for (const candidate of candidates) {
    const entryCandidates = candidatesByEntry.get(candidate.scope.entryId) ?? [];
    entryCandidates.push(candidate);
    candidatesByEntry.set(candidate.scope.entryId, entryCandidates);
  }
  const result = new Map<number, EntryLivePublicationRead>();
  for (const scope of scopes) {
    const scopeCandidates = candidatesByEntry.get(scope.entryId) ?? [];
    for (const candidate of scopeCandidates) {
      const publication = candidate.publication;
      if (!publication) continue;
      const payload = itemMap.get(publication.item.key) ?? null;
      const metadata = itemMap.get(itemMetadataKey(publication.item.key)) ?? null;
      if (
        payload === null ||
        metadata !==
          `${publication.item.count}|${publication.item.bytes}|${publication.item.sha256}` ||
        Buffer.byteLength(payload, 'utf8') !== publication.item.bytes ||
        sha256(payload) !== publication.item.sha256
      )
        continue;
      try {
        const input = JSON.parse(payload) as unknown;
        if (
          !validateEntryLiveInputV2(input, scope) ||
          itemCount(input.picksBase.picks) !== publication.item.count
        )
          continue;
        result.set(scope.entryId, {
          publication,
          input,
          servedFrom: candidate.pointer === 'active' ? 'REDIS_CURRENT' : 'REDIS_PREVIOUS',
        });
        break;
      } catch {
        continue;
      }
    }
  }
  return result;
}

async function entryCheckpointFence(
  publication: EntryLivePublicationV2,
  action: 'active' | 'checkpointed' | { checkpointedAt: Date | string },
  redisClient?: Redis,
) {
  const redis = redisClient ?? (await redisSingleton.getClient());
  return promotionResult(
    await redis.eval(
      CHECKPOINT_ENTRY_SCRIPT,
      2,
      entryLiveV2Key(publication, 'active'),
      publication.item.key,
      publication.publicationId,
      String(publication.generation),
      publication.sourceCheckedAt,
      publication.item.sha256,
      typeof action === 'string' ? action : sourceDate(action.checkpointedAt),
    ),
  );
}

export async function markEntryPublicationCheckpointedV2(
  publication: EntryLivePublicationV2,
  checkpointedAt: Date | string,
  redisClient?: Redis,
): Promise<EntryLivePublicationV2 | null> {
  const [status, raw] = await entryCheckpointFence(publication, { checkpointedAt }, redisClient);
  return status === 'checkpointed' ? parseEntryManifest(raw ?? null, publication) : null;
}

export async function isEntryPublicationActiveV2(
  publication: EntryLivePublicationV2,
  redisClient?: Redis,
): Promise<boolean> {
  return (await entryCheckpointFence(publication, 'active', redisClient))[0] === 'active';
}

export async function isEntryPublicationActiveAndCheckpointedV2(
  publication: EntryLivePublicationV2,
  redisClient?: Redis,
): Promise<boolean> {
  return (
    (await entryCheckpointFence(publication, 'checkpointed', redisClient))[0] === 'checkpointed'
  );
}

/**
 * A Redis publication can succeed immediately before PostgreSQL becomes
 * unavailable.  Keep one durable-in-Redis obligation for that exact entry so
 * the next canary/reconciler pass retries the database checkpoint without
 * publishing a second candidate or creating a periodic sweep.
 */
export async function setEntryCheckpointDesiredV2(
  publication: EntryLivePublicationV2,
  requestedAt: Date | string = new Date(),
  redisClient?: Redis,
): Promise<EntryLiveCheckpointDesiredV2> {
  const scope = {
    season: publication.season,
    eventId: publication.eventId,
    entryId: publication.entryId,
  } as const;
  const desired: EntryLiveCheckpointDesiredV2 = {
    contractVersion: LIVE_POINTS_CONTRACT_VERSION,
    season: publication.season,
    eventId: publication.eventId,
    entryId: publication.entryId,
    publicationId: publication.publicationId,
    generation: publication.generation,
    sourceCheckedAt: publication.sourceCheckedAt,
    requestedAt: sourceDate(requestedAt),
  };
  const redis = redisClient ?? (await redisSingleton.getClient());
  const result = promotionResult(
    await redis.eval(
      SET_CHECKPOINT_DESIRED_SCRIPT,
      1,
      entryLiveV2CheckpointDesiredKey(scope),
      desired.publicationId,
      String(desired.generation),
      JSON.stringify(desired),
      String(7 * 24 * 60 * 60),
      desired.sourceCheckedAt,
    ),
  );
  const persisted = JSON.parse(result[1] ?? JSON.stringify(desired)) as unknown;
  if (
    !isRecord(persisted) ||
    persisted.contractVersion !== LIVE_POINTS_CONTRACT_VERSION ||
    persisted.season !== scope.season ||
    persisted.eventId !== scope.eventId ||
    persisted.entryId !== scope.entryId ||
    typeof persisted.publicationId !== 'string' ||
    typeof persisted.generation !== 'number' ||
    !Number.isSafeInteger(persisted.generation) ||
    persisted.generation <= 0 ||
    !validIso(persisted.sourceCheckedAt) ||
    !validIso(persisted.requestedAt)
  ) {
    throw new CacheError(
      'Redis stored an invalid V2 entry checkpoint obligation',
      'LIVE_V2_ENTRY_CHECKPOINT_DESIRED_INVALID',
    );
  }
  return persisted as unknown as EntryLiveCheckpointDesiredV2;
}

export async function readEntryCheckpointDesiredV2(
  scope: EntryScope,
  redisClient?: Redis,
): Promise<EntryLiveCheckpointDesiredV2 | null> {
  assertEntryScope(scope);
  const redis = redisClient ?? (await redisSingleton.getClient());
  const raw = await redis.get(entryLiveV2CheckpointDesiredKey(scope));
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as unknown;
    if (
      !isRecord(value) ||
      value.contractVersion !== LIVE_POINTS_CONTRACT_VERSION ||
      value.season !== scope.season ||
      value.eventId !== scope.eventId ||
      value.entryId !== scope.entryId ||
      typeof value.publicationId !== 'string' ||
      typeof value.generation !== 'number' ||
      !Number.isSafeInteger(value.generation) ||
      value.generation <= 0 ||
      !validIso(value.sourceCheckedAt) ||
      !validIso(value.requestedAt)
    )
      return null;
    return value as unknown as EntryLiveCheckpointDesiredV2;
  } catch {
    return null;
  }
}

export async function clearEntryCheckpointDesiredV2(
  desired: EntryLiveCheckpointDesiredV2,
  redisClient?: Redis,
): Promise<boolean> {
  const scope = {
    season: desired.season,
    eventId: desired.eventId,
    entryId: desired.entryId,
  } as const;
  const redis = redisClient ?? (await redisSingleton.getClient());
  return (
    Number(
      await redis.eval(
        CLEAR_CHECKPOINT_DESIRED_SCRIPT,
        1,
        entryLiveV2CheckpointDesiredKey(scope),
        desired.publicationId,
        String(desired.generation),
        desired.sourceCheckedAt,
      ),
    ) === 1
  );
}

export function entryLiveInputFromFplPicks(
  season: FplSeasonRef,
  eventId: number,
  entryId: number,
  picks: RawFPLEntryEventPicksResponse,
  sourceCheckedAt: Date | string,
  assistantManagerPoints?: AssistantManagerPointsFact,
): EntryLiveInputV2 {
  return buildEntryInputFromPicks(
    season.seasonCode,
    eventId,
    entryId,
    picks,
    exactTimestamp(sourceCheckedAt),
    assistantManagerPoints,
  );
}
