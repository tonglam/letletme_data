import { randomUUID } from 'crypto';
import type { Job } from 'bullmq';

import {
  addManualEntrySyncJob,
  entrySyncQueue,
  type EntrySyncJobData,
  type EntrySyncLane,
  type EntrySyncJobName,
  type EntrySyncJobSource,
  type EntrySyncExecutionIntent,
  ENTRY_SYNC_DEFAULT_CHUNK_SIZE,
  ENTRY_SYNC_DEFAULT_CONCURRENCY,
  ENTRY_SYNC_DEFAULT_THROTTLE_MS,
} from '../queues/entry-sync.queue';
import { livePicksQueue } from '../queues/live-picks.queue';
import type { FplSeasonRef } from '../domain/fpl-season';
import { getCurrentEvent } from '../services/events.service';
import { logError, logInfo } from '../utils/logger';
import { contentHash } from '../utils/content-hash';
import { stableHash } from '../utils/stable-hash';
import { trackQueueRunJob } from '../services/queue-run-tracker';
import { isQueueDrainOnly, QueueDrainOnlyError } from '../services/queue-governance.service';

export interface EntrySyncJobOptions {
  entryIds?: number[];
  retryCount?: number;
  afterEntryId?: number;
  resumeAfterEntryId?: number;
  chunkSize?: number;
  concurrency?: number;
  throttleMs?: number;
  jobId?: string;
  delayMs?: number;
  eventId?: number;
  runId?: string;
  obligationId?: string;
  obligationGeneration?: number;
  /** Exact freshness window being repaired, inherited by retries/continuations. */
  freshnessWindowId?: number;
  /** Stable source checkpoint shared by a post-match pipeline. */
  freshAfter?: string;
  /** Original caller watermark used to audit retries of forced refreshes. */
  requestWatermark?: string;
  /** Stable deduplication key for every table-scan chunk in one trigger lane. */
  queueKey?: string;
  /** Optional Redis-backed deduplication identity that survives process restarts. */
  deduplicationId?: string;
  /** Minimum interval between accepted jobs after the active single-flight settles. */
  deduplicationCadenceMs?: number;
  removeOnSettle?: boolean;
  lane?: EntrySyncLane;
  /** Internal intent; retries must re-audit instead of force-refreshing warm rows. */
  executionIntent?: EntrySyncExecutionIntent;
  /** Require bootstrap HTTP 200 before provider work for one-shot event scans. */
  bootstrapGateRequired?: boolean;
}

export function retainEntrySyncChainOptions(
  options:
    | Pick<
        EntrySyncJobOptions,
        | 'runId'
        | 'queueKey'
        | 'removeOnSettle'
        | 'obligationId'
        | 'obligationGeneration'
        | 'freshnessWindowId'
        | 'freshAfter'
        | 'requestWatermark'
        | 'lane'
        | 'executionIntent'
        | 'bootstrapGateRequired'
      >
    | undefined,
): Pick<
  EntrySyncJobOptions,
  | 'runId'
  | 'queueKey'
  | 'removeOnSettle'
  | 'obligationId'
  | 'obligationGeneration'
  | 'freshnessWindowId'
  | 'freshAfter'
  | 'requestWatermark'
  | 'lane'
  | 'executionIntent'
  | 'bootstrapGateRequired'
> {
  return {
    runId: options?.runId,
    obligationId: options?.obligationId,
    obligationGeneration: options?.obligationGeneration,
    freshnessWindowId: options?.freshnessWindowId,
    queueKey: options?.queueKey,
    removeOnSettle: options?.removeOnSettle,
    freshAfter: options?.freshAfter,
    requestWatermark: options?.requestWatermark,
    lane: options?.lane,
    executionIntent: options?.executionIntent,
    bootstrapGateRequired: options?.bootstrapGateRequired,
  };
}

export function entryQueueForLane(lane: EntrySyncLane | undefined) {
  // Live Points is a hard cut: the provider lane is always isolated from the
  // generic entry-sync queue.  A rollout flag must never silently route live
  // picks back to the old worker, because that recreates the mixed-version
  // publication path this lane is designed to remove.
  return lane === 'live-picks' ? livePicksQueue : entrySyncQueue;
}

function hashEntryListKey(
  entryIds: readonly number[],
  eventId?: number,
  retryCount?: number,
  runId?: string,
): string {
  const sorted = [...entryIds].sort((a, b) => a - b).join(',');
  // Include retryCount so delayed full-batch retries do not collide with the
  // still-active original jobId (BullMQ dedupes identical jobIds). Internal
  // retries also include their scan identity so overlapping scans cannot
  // swallow one another's continuation.
  const retryScope = (retryCount ?? 0) > 0 ? `|run${runId ?? ''}` : '';
  return stableHash(`${sorted}|e${eventId ?? ''}|r${retryCount ?? 0}${retryScope}`);
}

function hashEntryListContentKey(entryIds: readonly number[], eventId?: number): string {
  const sorted = [...entryIds].sort((a, b) => a - b).join(',');
  return stableHash(`${sorted}|e${eventId ?? ''}`);
}

function sanitizePositiveInt(value: number | undefined, fallback: number) {
  if (typeof value !== 'number') return fallback;
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return Math.floor(value);
}

function sanitizeCursor(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0;
  return Math.floor(value);
}

function isPendingEntrySyncState(state: string): boolean {
  // BullMQ reports jobs in a paused list as waiting.
  return state === 'waiting' || state === 'active' || state === 'delayed';
}

function matchesExplicitDeduplicationScope(
  job: Job<EntrySyncJobData>,
  input: {
    jobName: EntrySyncJobName;
    season: FplSeasonRef;
    source: EntrySyncJobSource;
    eventId: number | undefined;
    queueKey: string;
    deduplicationId: string;
    listScope?: { entryIds: number[]; freshAfter?: string; requestWatermark?: string };
  },
): boolean {
  if (
    job.name !== input.jobName ||
    job.data.seasonId !== input.season.seasonId ||
    job.data.source !== input.source ||
    job.data.eventId !== input.eventId
  ) {
    return false;
  }
  // Jobs created before the single-flight migration do not carry the durable
  // identity in their payload. Their event-scoped queue key is the safe bridge.
  if (
    job.data.deduplicationId !== input.deduplicationId &&
    !(job.data.deduplicationId === undefined && job.data.queueKey === input.queueKey)
  ) {
    return false;
  }
  const scope = input.listScope;
  if (!scope) return true;
  // A worker records its own watermark at first execution. Only a caller-supplied
  // watermark constrains a later enqueue. Never let an older fence absorb it.
  if (
    !job.data.entryIds ||
    (job.data.retryCount ?? 0) > 0 ||
    job.data.executionIntent === 'retry' ||
    job.data.obligationId !== undefined ||
    job.data.obligationGeneration !== undefined ||
    (job.data.afterEntryId ?? 0) > 0 ||
    job.data.resumeAfterEntryId !== undefined ||
    job.data.freshAfter !== scope.freshAfter ||
    (scope.requestWatermark !== undefined && job.data.requestWatermark !== scope.requestWatermark)
  ) {
    return false;
  }
  const stored = new Set(job.data.entryIds);
  return stored.size === scope.entryIds.length && scope.entryIds.every((id) => stored.has(id));
}

async function findReusableExplicitDeduplicationJob(
  input: Parameters<typeof matchesExplicitDeduplicationScope>[1] & {
    cadenceMs: number;
    redisDeduplicationId: string;
    queue: typeof entrySyncQueue;
  },
): Promise<{ job: Job<EntrySyncJobData>; reason: 'non-terminal' | 'cadence' } | null> {
  const id = await input.queue.getDeduplicationJobId(input.redisDeduplicationId);
  if (id) {
    const [indexed, state] = await Promise.all([
      input.queue.getJob(id),
      input.queue.getJobState(id),
    ]);
    if (
      indexed &&
      isPendingEntrySyncState(state) &&
      matchesExplicitDeduplicationScope(indexed, input)
    ) {
      return { job: indexed, reason: 'non-terminal' };
    }
  }

  // Older jobs and continuations can lack the current lifecycle key.
  const nonTerminalJobs = await input.queue.getJobs(['waiting', 'delayed', 'active', 'paused']);
  const nonTerminal = nonTerminalJobs.find((job) => matchesExplicitDeduplicationScope(job, input));
  if (nonTerminal) return { job: nonTerminal, reason: 'non-terminal' };

  // The queue bounds retention. A second cutoff can hide a retained match.
  const completedJobs = await input.queue.getJobs(['completed']);
  const nowMs = Date.now();
  const recentCompleted = completedJobs
    .filter((job) => matchesExplicitDeduplicationScope(job, input))
    .map((job) => ({ job, triggeredAt: Date.parse(job.data.triggeredAt) }))
    .filter(
      ({ triggeredAt }) =>
        Number.isFinite(triggeredAt) &&
        triggeredAt <= nowMs &&
        nowMs - triggeredAt < input.cadenceMs,
    )
    .sort((a, b) => b.triggeredAt - a.triggeredAt)[0]?.job;
  return recentCompleted ? { job: recentCompleted, reason: 'cadence' } : null;
}

export type EntrySyncEnqueueOutcome = Readonly<{
  job: Job<EntrySyncJobData>;
  dedupReused: boolean;
}>;

async function enqueueEntrySyncJobWithOutcome(
  jobName: EntrySyncJobName,
  season: FplSeasonRef,
  source: EntrySyncJobSource = 'cron',
  options: EntrySyncJobOptions = {},
): Promise<EntrySyncEnqueueOutcome> {
  try {
    const lane = options.lane ?? 'entry-sync';
    const queue = entryQueueForLane(lane);
    if (await isQueueDrainOnly(queue.name)) {
      throw new QueueDrainOnlyError(queue.name);
    }
    const chunkSize = sanitizePositiveInt(options.chunkSize, ENTRY_SYNC_DEFAULT_CHUNK_SIZE);
    const afterEntryId = sanitizeCursor(options.afterEntryId);
    const concurrency = sanitizePositiveInt(options.concurrency, ENTRY_SYNC_DEFAULT_CONCURRENCY);
    const throttleMs = sanitizePositiveInt(options.throttleMs, ENTRY_SYNC_DEFAULT_THROTTLE_MS);

    const chunkKey =
      options.eventId !== undefined
        ? `${afterEntryId}-event-${options.eventId}`
        : `${afterEntryId}`;
    const isManualScanRoot =
      source === 'manual' &&
      options.entryIds === undefined &&
      afterEntryId === 0 &&
      options.runId === undefined &&
      options.queueKey === undefined;
    if (isManualScanRoot) {
      const isManualScan = (job: Job<EntrySyncJobData>) =>
        job.name === jobName &&
        job.data.seasonId === season.seasonId &&
        job.data.source === 'manual' &&
        job.data.queueKey === 'manual' &&
        // A failed-ID retry carries the cursor of the scan it must resume.
        (job.data.entryIds === undefined || job.data.resumeAfterEntryId !== undefined);
      const root = await queue.getJob(`${jobName}-${season.seasonCode}-manual-chunk-${chunkKey}`);
      if (
        root &&
        isManualScan(root) &&
        root.data.eventId === options.eventId &&
        isPendingEntrySyncState(await root.getState())
      ) {
        return { job: root, dedupReused: true };
      }
      const pendingJobs = await queue.getJobs(['waiting', 'delayed', 'active', 'paused']);
      const hasEventScopedManualScan = pendingJobs.some(
        (job) => isManualScan(job) && job.data.eventId !== undefined,
      );
      // Results/picks/transfers roots historically omitted eventId and let the
      // worker resolve it. Once a continuation has resolved its target, an
      // unscoped root must resolve the same current event before deciding
      // whether it can be reused; otherwise a continuation from the previous
      // GW can suppress the new scan after the event advances.
      const resolvedManualEventId =
        options.eventId ??
        (jobName !== 'entry-info' && hasEventScopedManualScan
          ? (await getCurrentEvent(season))?.id
          : undefined);
      const existingManualScan = pendingJobs.find(
        (job) => isManualScan(job) && job.data.eventId === resolvedManualEventId,
      );
      if (existingManualScan) {
        logInfo('Entry sync manual scan already active; reusing existing', {
          jobId: existingManualScan.id,
          jobName,
          source,
          queue: queue.name,
          runId: existingManualScan.data.runId,
        });
        return { job: existingManualScan, dedupReused: true };
      }
    }

    // Stable runId for this chain. Retries and following chunks keep the same
    // runId. Every new manual scan gets a distinct correlation ID; its first
    // chunk still uses a separate stable queue key to dedupe concurrent triggers.
    const runId = options.runId ?? (source === 'cron' ? `${Date.now()}` : randomUUID());
    const tableScanQueueKey = options.queueKey ?? (source === 'manual' ? 'manual' : runId);
    const isEntryList = options.entryIds !== undefined;
    const lifecycleDedupeEntryList =
      source === 'api' &&
      isEntryList &&
      (options.retryCount ?? 0) === 0 &&
      options.jobId === undefined;
    const explicitDeduplicationId = options.deduplicationId?.trim();
    const explicitDeduplicationCadenceMs = options.deduplicationCadenceMs;
    if (
      explicitDeduplicationId === '' ||
      (explicitDeduplicationId === undefined && explicitDeduplicationCadenceMs !== undefined) ||
      (explicitDeduplicationCadenceMs !== undefined &&
        (!Number.isFinite(explicitDeduplicationCadenceMs) || explicitDeduplicationCadenceMs < 1))
    ) {
      throw new Error(
        'Entry sync deduplication requires a non-empty id; cadence is optional for active-only single-flight',
      );
    }
    // A retained terminal ID must not intercept a later accepted execution.
    // Keep caller-owned IDs, scheduler generations and retry chains unchanged.
    const listScope =
      explicitDeduplicationId &&
      explicitDeduplicationCadenceMs &&
      options.entryIds?.length &&
      (options.retryCount ?? 0) === 0 &&
      options.executionIntent !== 'retry' &&
      options.jobId === undefined &&
      options.obligationId === undefined &&
      options.obligationGeneration === undefined &&
      afterEntryId === 0 &&
      options.resumeAfterEntryId === undefined
        ? {
            entryIds: [...new Set(options.entryIds)].sort((a, b) => a - b),
            freshAfter: options.freshAfter,
            requestWatermark: options.requestWatermark,
          }
        : undefined;
    const redisDeduplicationId = listScope
      ? contentHash({
          jobName,
          seasonId: season.seasonId,
          source,
          eventId: options.eventId,
          lane,
          explicitDeduplicationId,
          ...listScope,
        })
      : explicitDeduplicationId;
    if (explicitDeduplicationId && redisDeduplicationId && explicitDeduplicationCadenceMs) {
      const reusable = await findReusableExplicitDeduplicationJob({
        jobName,
        season,
        source,
        eventId: options.eventId,
        queueKey: tableScanQueueKey,
        deduplicationId: explicitDeduplicationId,
        listScope,
        redisDeduplicationId,
        cadenceMs: explicitDeduplicationCadenceMs,
        queue,
      });
      if (reusable) {
        logInfo('Entry sync explicit deduplication reused existing job', {
          jobId: reusable.job.id,
          jobName,
          source,
          queue: queue.name,
          runId: reusable.job.data.runId,
          reason: reusable.reason,
        });
        await trackQueueRunJob(reusable.job.data.runId, queue.name, reusable.job.id);
        return { job: reusable.job, dedupReused: true };
      }
    }
    // Keep queue evidence for every non-manual trigger, including explicit
    // entry-list/API scans. Manual one-shots may still clean up on settle.
    const removeOnSettle = source === 'manual' && options.removeOnSettle !== false;

    const triggeredAt = new Date().toISOString();
    // A request watermark is a PostgreSQL ordering boundary, not an
    // application-host timestamp.  Force/retry jobs without an inherited
    // watermark capture the boundary in the worker immediately before their
    // freshness audit; continuations and explicit callers retain the exact
    // value here.
    const requestWatermark = options.requestWatermark;
    const jobData = {
      seasonId: season.seasonId,
      seasonCode: season.seasonCode,
      source,
      executionIntent: options.executionIntent,
      lane,
      triggeredAt,
      requestWatermark,
      entryIds: options.entryIds,
      retryCount: options.retryCount,
      afterEntryId,
      resumeAfterEntryId: options.resumeAfterEntryId,
      chunkSize,
      concurrency,
      throttleMs,
      eventId: options.eventId,
      runId,
      obligationId: options.obligationId,
      obligationGeneration: options.obligationGeneration,
      freshnessWindowId: options.freshnessWindowId,
      freshAfter: options.freshAfter,
      queueKey: tableScanQueueKey,
      deduplicationId: explicitDeduplicationId,
      removeOnSettle,
      bootstrapGateRequired: options.bootstrapGateRequired,
    };

    const entryListContentKey = hashEntryListContentKey(
      listScope?.entryIds ?? options.entryIds ?? [],
      options.eventId,
    );
    // API and cadenced entry lists use BullMQ's lifecycle deduplication key while
    // keeping a unique job record for every terminal re-trigger. Internal
    // retries and coordinator-owned jobs retain their run-scoped IDs.
    const defaultJobId =
      lifecycleDedupeEntryList || listScope
        ? `${jobName}-${season.seasonCode}-entry-list-${entryListContentKey}-run-${randomUUID()}`
        : isEntryList
          ? `${jobName}-${season.seasonCode}-entry-list-${hashEntryListKey(options.entryIds ?? [], options.eventId, options.retryCount, runId)}`
          : `${jobName}-${season.seasonCode}-${tableScanQueueKey}-chunk-${chunkKey}`;
    const jobId = options.jobId ?? defaultJobId;
    // Deterministic IDs must not block re-triggers after settle.
    const jobOptions = {
      attempts: 3,
      backoff: {
        type: 'exponential',
        delay: 60_000,
      },
      jobId,
      delay: options.delayMs,
      ...(redisDeduplicationId
        ? {
            deduplication: {
              id: redisDeduplicationId,
            },
          }
        : lifecycleDedupeEntryList
          ? {
              deduplication: {
                id: `${jobName}-${season.seasonCode}-entry-list-${entryListContentKey}`,
              },
            }
          : {}),
      ...(removeOnSettle ? { removeOnComplete: true, removeOnFail: true } : {}),
    };
    const usesRedisDeduplication = Boolean(explicitDeduplicationId) || lifecycleDedupeEntryList;
    const manualRoot =
      !usesRedisDeduplication &&
      (isManualScanRoot ||
        (source === 'manual' && isEntryList && options.jobId === undefined && !options.retryCount));
    const addedJob = manualRoot
      ? await addManualEntrySyncJob(queue, jobName, jobData, jobOptions)
      : await queue.add(jobName, jobData, jobOptions);
    // Lifecycle deduplication can return a different retained ID with the
    // proposed payload. Load the actual job before deriving ownership.
    const job = usesRedisDeduplication
      ? addedJob.id
        ? await queue.getJob(addedJob.id)
        : null
      : addedJob;
    if (!job) {
      throw new Error('Entry sync deduplicated job could not be loaded from Redis');
    }

    logInfo('Entry sync job enqueued', {
      jobId: job.id,
      jobName,
      source,
      queue: queue.name,
      afterEntryId,
      chunkSize,
      runId: job.data.runId,
    });
    await trackQueueRunJob(job.data.runId, queue.name, job.id);
    return {
      job,
      // A duplicate deterministic ID can match the proposed ID even when
      // another run won admission.
      dedupReused:
        (usesRedisDeduplication || manualRoot) &&
        (addedJob.id !== jobId || job.data.runId !== runId),
    };
  } catch (error) {
    logError('Failed to enqueue entry sync job', error, { jobName, source });
    throw error;
  }
}

export const enqueueEntryInfoSyncJob = (
  season: FplSeasonRef,
  source?: EntrySyncJobSource,
  options?: EntrySyncJobOptions,
) => enqueueEntrySyncJobWithOutcome('entry-info', season, source, options).then(({ job }) => job);

export const enqueueEntryPicksSyncJob = (
  season: FplSeasonRef,
  source?: EntrySyncJobSource,
  options?: EntrySyncJobOptions,
) => enqueueEntrySyncJobWithOutcome('entry-picks', season, source, options).then(({ job }) => job);

export const enqueueEntryPicksSyncJobWithOutcome = (
  season: FplSeasonRef,
  source?: EntrySyncJobSource,
  options?: EntrySyncJobOptions,
) => enqueueEntrySyncJobWithOutcome('entry-picks', season, source, options);

export const enqueueEntryTransfersSyncJob = (
  season: FplSeasonRef,
  source?: EntrySyncJobSource,
  options?: EntrySyncJobOptions,
) =>
  enqueueEntrySyncJobWithOutcome('entry-transfers', season, source, options).then(({ job }) => job);

export const enqueueEntryResultsSyncJob = (
  season: FplSeasonRef,
  source?: EntrySyncJobSource,
  options?: EntrySyncJobOptions,
) =>
  enqueueEntrySyncJobWithOutcome('entry-results', season, source, options).then(({ job }) => job);
