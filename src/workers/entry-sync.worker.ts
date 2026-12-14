import { QueueEvents, Worker, type Job } from 'bullmq';
import { and, asc, eq, gt } from 'drizzle-orm';

import { fplClient } from '../clients/fpl';
import {
  isExplicitEntryRepairRequest,
  planEventEligibleEntrySyncWork,
  shouldRefreshEntryInfoFromSource,
  shouldRefreshEntryPicks,
  isReusableEntryPicksHeadForRetry,
  resolveEntrySyncExecutionIntent,
  resolveEntrySyncTargetEventId,
  resolveRichResultFreshnessCutoff,
} from '../domain/entry-sync';
import { decideEntrySyncChain, planEntryInfoSyncWork } from '../domain/entry-sync-chain';
import { entriesInCompetition } from '../db/schemas/index.schema';
import { getDb } from '../db/singleton';
import type { FplSeasonRef } from '../domain/fpl-season';
import { requireCurrentSeasonForJob } from '../services/season-scoped-job.service';
import {
  type EntrySyncJobData,
  type EntrySyncJobSource,
  type EntrySyncJobName,
  ENTRY_SYNC_DEFAULT_CHUNK_SIZE,
  ENTRY_SYNC_DEFAULT_CONCURRENCY,
  ENTRY_SYNC_DEFAULT_THROTTLE_MS,
  entrySyncQueue,
  type EntrySyncLane,
  entrySyncQueueName,
} from '../queues/entry-sync.queue';
import type { Queue } from 'bullmq';
import {
  enqueueEntryInfoSyncJob,
  enqueueEntryPicksSyncJob,
  enqueueEntryResultsSyncJob,
  enqueueEntryTransfersSyncJob,
  retainEntrySyncChainOptions,
  type EntrySyncJobOptions,
} from '../jobs/entry-sync-enqueue';
import { runLivePicksRefreshJob, type LivePicksRefreshJobData } from '../jobs/live-picks.jobs';
import { syncEntryInfo } from '../services/entry-info.service';
import { getCurrentEvent } from '../services/events.service';
import { entryEventPicksRepository } from '../repositories/entry-event-picks';
import { entryEventResultsRepository } from '../repositories/entry-event-results';
import { entryEventTransfersRepository } from '../repositories/entry-event-transfers';
import { entryInfoRepository } from '../repositories/entry-infos';
import { eventRepository } from '../repositories/events';
import {
  syncEntryEventPicks,
  syncEntryEventResults,
  syncEntryEventTransfers,
  checkpointEntryLiveInputV2,
} from '../services/entries.service';
import { publishActiveTournamentTrendScopesAfterEntryPicks } from '../services/tournament-event-picks.service';
import {
  markEntryInfoSyncedToday,
  shouldMarkEntryInfoSynced,
} from '../jobs/entry-info-sync-marker';
import {
  reconcileDataSyncBatchCostAfterTerminalFailure,
  resolveBullMqAttemptQueueWaitMs,
  resolveDataSyncAttempt,
  runDataSyncAttempt,
  type DataSyncAttemptContext,
} from '../utils/data-sync-attempt';
import { latestFreshnessTimestamp } from '../domain/freshness';
import { readDatabaseOrderingTimestamp } from '../db/ordering-timestamp';
import { logJobTriggered, runTrackedJob } from '../utils/job-run-logger';
import { runWithJobLogContext } from '../utils/job-log-context';
import { logError, logInfo } from '../utils/logger';
import { alertOnFinalFailure } from '../utils/notify';
import { isTerminalJobFailure } from '../utils/worker-failure';
import { IncompleteDataSyncError } from '../utils/errors';
import { withMutationScopes } from '../utils/mutation-scopes';
import { mapWithConcurrency } from '../utils/async';
import { getQueueConnection } from '../utils/queue';
import {
  findMissingEntryLiveInputIds,
  markLivePicksEntryComplete,
  persistLivePicksDurableFreshnessEvidence,
  ensureLiveBootstrapReady,
  clearLivePicksLeagueRepairRequired,
  isLivePicksLeagueRepairRequired,
  markLivePicksLeagueRepairRequired,
  republishLiveLeagueScopesAfterPicksRepair,
} from '../services/live-lifecycle-orchestrator';
import { renewSchedulerObligation } from '../repositories/scheduler-obligations';
import {
  completeSchedulerObligation,
  completeSchedulerObligationByBullJobId,
  deferSchedulerObligationForWorker,
  failSchedulerObligation,
  failSchedulerObligationByBullJobId,
} from '../services/scheduler-obligation-lifecycle.service';
import type { WorkerRuntime } from './worker-runtime';
import {
  inspectSchedulerObligationFence,
  startCurrentSchedulerJob,
} from '../utils/scheduler-obligation-fence';

const maxRetryCycles = 2;
const retryBaseDelayMs = 5 * 60_000;
const retryMaxDelayMs = 30 * 60_000;

interface LoadedEntryIds {
  entryIds: number[];
  hasMore: boolean;
  lastEntryId: number | null;
  chunkSize: number;
  afterEntryId: number;
  fetchedFromDb: boolean;
}

interface SyncEntriesOptions {
  concurrency: number;
  throttleMs: number;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function republishLiveLeagueScopesOrThrow(
  season: FplSeasonRef,
  eventId: number,
): Promise<void> {
  try {
    const result = await republishLiveLeagueScopesAfterPicksRepair(season, eventId);
    if (result.status === 'waiting') {
      throw new Error(
        `DATA_INCOMPLETE:LIVE_LEAGUE_PUBLICATION_WAITING:${result.reason ?? 'UNKNOWN'}`,
      );
    }
    await clearLivePicksLeagueRepairRequired(season.seasonCode, eventId);
  } catch (error) {
    // Keep the coordinator retryable even when the picks probe has its own
    // nextProbeAt backoff. Without this durable marker a Bull retry can be
    // accepted as a harmless picks backoff and skip the outstanding league
    // repair/cascade.
    await markLivePicksLeagueRepairRequired(season.seasonCode, eventId);
    throw error;
  }
}

function resolveRetryDelayMs(retryCount: number): number {
  const delayMultiplier = Math.max(retryCount, 1);
  return Math.min(retryBaseDelayMs * delayMultiplier, retryMaxDelayMs);
}

async function renewEntrySyncObligationLease(
  jobData: Pick<EntrySyncJobData, 'obligationId' | 'obligationGeneration'> | undefined,
  additionalLeaseMs = 0,
): Promise<boolean> {
  if (!jobData) return true;
  const fence = inspectSchedulerObligationFence(jobData);
  if (fence.kind === 'none') return true;
  if (fence.kind === 'malformed') return false;
  return renewSchedulerObligation({
    obligationId: fence.obligationId,
    generation: fence.generation,
    additionalLeaseMs,
  });
}

export async function loadEntryIdsForSync(
  season: FplSeasonRef,
  jobData?: EntrySyncJobData,
): Promise<LoadedEntryIds> {
  const chunkSize = jobData?.chunkSize ?? ENTRY_SYNC_DEFAULT_CHUNK_SIZE;
  const afterEntryId = jobData?.afterEntryId ?? 0;

  if (jobData?.entryIds && jobData.entryIds.length > 0) {
    const entryIds = Array.from(new Set(jobData.entryIds));
    return {
      entryIds,
      hasMore: false,
      lastEntryId: null,
      chunkSize,
      afterEntryId,
      fetchedFromDb: false,
    };
  }

  const db = await getDb();
  const rows = await db
    .select({ id: entriesInCompetition.entryId })
    .from(entriesInCompetition)
    .where(
      and(
        eq(entriesInCompetition.seasonId, season.seasonId),
        gt(entriesInCompetition.entryId, afterEntryId),
      ),
    )
    .orderBy(asc(entriesInCompetition.entryId))
    .limit(chunkSize);

  const ids = rows.map((row) => row.id);
  return {
    entryIds: ids,
    hasMore: ids.length === chunkSize,
    lastEntryId: ids.at(-1) ?? null,
    chunkSize,
    afterEntryId,
    fetchedFromDb: true,
  };
}

async function syncEntries(
  label: string,
  entryIds: number[],
  handler: (entryId: number) => Promise<unknown>,
  options: SyncEntriesOptions,
): Promise<{ total: number; success: number; failed: number; failedIds: number[] }> {
  if (entryIds.length === 0) {
    return { total: 0, success: 0, failed: 0, failedIds: [] };
  }

  logInfo(`Found entries for ${label}`, {
    count: entryIds.length,
    concurrency: options.concurrency,
  });

  let success = 0;
  let failed = 0;
  const failedIds: number[] = [];
  let index = 0;
  const workerCount = Math.max(1, Math.min(options.concurrency, entryIds.length));

  const runWorker = async () => {
    while (index < entryIds.length) {
      const currentIndex = index;
      index += 1;
      if (currentIndex >= entryIds.length) {
        break;
      }
      const entryId = entryIds[currentIndex];
      try {
        await handler(entryId);
        success += 1;
      } catch (error) {
        failed += 1;
        failedIds.push(entryId);
        logError(`${label} failed for entry`, error, { entryId });
      }

      if (options.throttleMs > 0) {
        await sleep(options.throttleMs);
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, runWorker));

  return { total: entryIds.length, success, failed, failedIds };
}

async function enqueueEntryJob(
  season: FplSeasonRef,
  jobName: EntrySyncJobName,
  source: EntrySyncJobSource | undefined,
  options: EntrySyncJobOptions,
) {
  switch (jobName) {
    case 'entry-info':
      return enqueueEntryInfoSyncJob(season, source, options);
    case 'entry-picks':
      return enqueueEntryPicksSyncJob(season, source, options);
    case 'entry-transfers':
      return enqueueEntryTransfersSyncJob(season, source, options);
    case 'entry-results':
      return enqueueEntryResultsSyncJob(season, source, options);
  }
}

async function scheduleRetry(
  season: FplSeasonRef,
  jobName: EntrySyncJobName,
  jobData: Partial<EntrySyncJobData> | undefined,
  failedIds: number[],
  retryCount: number,
) {
  const delayMs = resolveRetryDelayMs(retryCount);

  return enqueueEntryJob(season, jobName, jobData?.source, {
    entryIds: failedIds,
    retryCount,
    concurrency: jobData?.concurrency,
    throttleMs: jobData?.throttleMs,
    delayMs,
    eventId: jobData?.eventId,
    ...retainEntrySyncChainOptions(jobData),
    // The retry intent must win over a force/reconcile intent retained from
    // the failed delivery; otherwise explicit failed IDs would be refreshed
    // again instead of being re-audited against the current source fence.
    executionIntent: 'retry',
    resumeAfterEntryId: jobData?.resumeAfterEntryId,
  });
}

type RequiredEntrySelector = (
  entryIds: number[],
) => Promise<{ requiredEntryIds: number[]; reusedUnits: number }>;

interface HandleEntryJobOptions {
  selectRequired?: RequiredEntrySelector;
  auditRequired?: (entryIds: number[]) => Promise<number[]>;
  afterComplete?: PostCommitIntent;
}

type PostCommitIntent = () => Promise<void>;

interface EntrySyncSummary {
  total: number;
  success: number;
  failed: number;
  failedIds: number[];
  hasMore: boolean;
  fetchedFromDb: boolean;
  scanComplete: boolean;
  requiredUnits: number;
  reusedUnits: number;
  skippedUnits: number;
  succeededUnits: number;
  failedUnits: number;
}

interface EntrySyncMutationResult {
  value: EntrySyncSummary;
  afterCommit?: PostCommitIntent;
}

async function handleEntryJob(
  season: FplSeasonRef,
  jobName: EntrySyncJobName,
  label: string,
  handler: (entryId: number) => Promise<unknown>,
  jobData?: EntrySyncJobData,
  options: HandleEntryJobOptions = {},
): Promise<EntrySyncMutationResult> {
  const loaded = await loadEntryIdsForSync(season, jobData);
  if (loaded.entryIds.length === 0) {
    logInfo(`No entries found for ${label}`, {
      jobName,
      afterEntryId: loaded.afterEntryId,
    });
    const afterCommit = loaded.fetchedFromDb ? options.afterComplete : undefined;
    return {
      value: {
        total: 0,
        success: 0,
        failed: 0,
        failedIds: [],
        hasMore: false,
        fetchedFromDb: loaded.fetchedFromDb,
        scanComplete: loaded.fetchedFromDb,
        requiredUnits: 0,
        reusedUnits: 0,
        skippedUnits: 0,
        succeededUnits: 0,
        failedUnits: 0,
      },
      ...(afterCommit ? { afterCommit } : {}),
    };
  }

  const concurrency = jobData?.concurrency ?? ENTRY_SYNC_DEFAULT_CONCURRENCY;
  const throttleMs = jobData?.throttleMs ?? ENTRY_SYNC_DEFAULT_THROTTLE_MS;

  const eligibility =
    jobName === 'entry-info' || jobData?.eventId === undefined
      ? { eligibleEntryIds: loaded.entryIds, skippedUnits: 0 }
      : planEventEligibleEntrySyncWork(
          loaded.entryIds,
          await entryInfoRepository.findByIds(season, loaded.entryIds),
          jobData.eventId,
        );
  if (eligibility.skippedUnits > 0) {
    logInfo('Skipped entries that did not exist for the target event', {
      jobName,
      eventId: jobData?.eventId,
      skippedUnits: eligibility.skippedUnits,
    });
  }

  const selection = options.selectRequired
    ? await options.selectRequired(eligibility.eligibleEntryIds)
    : { requiredEntryIds: eligibility.eligibleEntryIds, reusedUnits: 0 };
  let result = await syncEntries(label, selection.requiredEntryIds, handler, {
    concurrency,
    throttleMs,
  });

  if (options.auditRequired && selection.requiredEntryIds.length > 0) {
    const missingIds = await options.auditRequired(selection.requiredEntryIds);
    if (missingIds.length > 0) {
      const failedIds = [...new Set([...result.failedIds, ...missingIds])];
      result = {
        ...result,
        success: Math.max(0, result.total - failedIds.length),
        failed: failedIds.length,
        failedIds,
      };
    }
  }

  const decision = decideEntrySyncChain({
    failedUnits: result.failed,
    retryCount: jobData?.retryCount ?? 0,
    maxRetryCycles,
    fetchedFromDb: loaded.fetchedFromDb,
    hasMore: loaded.hasMore,
    lastEntryId: loaded.lastEntryId,
    resumeAfterEntryId: jobData?.resumeAfterEntryId,
  });

  if (decision.action === 'retry_failed') {
    return {
      value: {
        ...result,
        total: loaded.entryIds.length,
        hasMore: true,
        fetchedFromDb: loaded.fetchedFromDb,
        scanComplete: false,
        requiredUnits: selection.requiredEntryIds.length,
        reusedUnits: selection.reusedUnits,
        skippedUnits: eligibility.skippedUnits,
        succeededUnits: result.success,
        failedUnits: result.failed,
      },
      afterCommit: async () => {
        // Keep the obligation alive through the delayed retry.  A fixed lease
        // measured from the first generation would expire while the next
        // retry is still waiting in BullMQ, allowing the scheduler to enqueue
        // an overlapping generation against the same mutation scopes.
        const leaseRenewed = await renewEntrySyncObligationLease(
          jobData,
          resolveRetryDelayMs(decision.retryCount),
        );
        if (!leaseRenewed) {
          logInfo('Entry sync retry skipped for stale scheduler generation', {
            jobName,
            obligationId: jobData?.obligationId,
            obligationGeneration: jobData?.obligationGeneration,
          });
          return;
        }
        const retryJob = await scheduleRetry(
          season,
          jobName,
          { ...jobData, resumeAfterEntryId: decision.resumeAfterEntryId },
          result.failedIds,
          decision.retryCount,
        );
        logInfo('Entry sync retry enqueued', {
          jobName,
          retryCount: decision.retryCount,
          failed: result.failedIds.length,
          jobId: retryJob?.id,
        });
      },
    };
  }

  if (decision.action === 'fail') {
    const error = new IncompleteDataSyncError(
      `Entry ${jobName} synchronization exhausted its bounded retries`,
      selection.requiredEntryIds.length,
      selection.reusedUnits,
      result.success,
      result.failed,
    );
    logError('Entry sync retry limit reached', error, {
      jobName,
      retryCount: (jobData?.retryCount ?? 0) + 1,
      failed: result.failedIds.length,
    });
    throw error;
  }

  if (decision.action === 'continue_scan') {
    const value: EntrySyncSummary = {
      ...result,
      total: loaded.entryIds.length,
      hasMore: true,
      fetchedFromDb: loaded.fetchedFromDb,
      scanComplete: false,
      requiredUnits: selection.requiredEntryIds.length,
      reusedUnits: selection.reusedUnits,
      skippedUnits: eligibility.skippedUnits,
      succeededUnits: result.success,
      failedUnits: result.failed,
    };
    return {
      value,
      afterCommit: async () => {
        const leaseRenewed = await renewEntrySyncObligationLease(jobData);
        if (!leaseRenewed) {
          logInfo('Entry sync continuation skipped for stale scheduler generation', {
            jobName,
            obligationId: jobData?.obligationId,
            obligationGeneration: jobData?.obligationGeneration,
          });
          return;
        }
        const nextJob = await enqueueEntryJob(season, jobName, jobData?.source, {
          afterEntryId: decision.afterEntryId,
          chunkSize: loaded.chunkSize,
          concurrency,
          throttleMs,
          eventId: jobData?.eventId,
          ...retainEntrySyncChainOptions(jobData),
          // A successful failed-ID retry only repairs that bounded set. The
          // following keyset chunk must resume the original source intent so
          // a retry marker cannot suppress its freshness audit.
          executionIntent: resolveEntrySyncExecutionIntent(jobData?.source),
        });
        logInfo('Entry sync next keyset chunk enqueued', {
          jobName,
          afterEntryId: decision.afterEntryId,
          jobId: nextJob?.id,
        });
      },
    };
  }

  const scanComplete = loaded.fetchedFromDb && decision.action === 'complete';
  const afterCommit = scanComplete ? options.afterComplete : undefined;
  return {
    value: {
      ...result,
      total: loaded.entryIds.length,
      hasMore: false,
      fetchedFromDb: loaded.fetchedFromDb,
      scanComplete,
      requiredUnits: selection.requiredEntryIds.length,
      reusedUnits: selection.reusedUnits,
      skippedUnits: eligibility.skippedUnits,
      succeededUnits: result.success,
      failedUnits: result.failed,
    },
    ...(afterCommit ? { afterCommit } : {}),
  };
}

export function createEntrySyncWorker(
  input: {
    queue?: Queue<EntrySyncJobData>;
    queueName?: string;
    concurrency?: number;
    lane?: EntrySyncLane;
  } = {},
): WorkerRuntime {
  const connection = getQueueConnection();
  const workerQueue = input.queue ?? entrySyncQueue;
  const workerQueueName = input.queueName ?? entrySyncQueueName;

  const processor = async (job: Job<EntrySyncJobData>) => {
    const jobId = job.id ?? `${job.name}-${job.timestamp}`;
    if (
      !(await startCurrentSchedulerJob(job.data, {
        queueName: job.queueName,
        jobName: job.name,
        jobId,
      }))
    ) {
      return { skipped: true, staleSchedulerGeneration: true };
    }
    // Validate the season before any live-picks canary or other provider work.
    // A stale root must not write an older season merely because it takes the
    // dedicated branch before the ordinary entry path's guard.
    const season = await requireCurrentSeasonForJob(job.data);
    if (
      job.data.bootstrapGateRequired === true &&
      (job.name === 'entry-picks' || job.name === 'entry-transfers') &&
      typeof job.data.eventId === 'number'
    ) {
      const bootstrap = await ensureLiveBootstrapReady(season, job.data.eventId, new Date());
      if (bootstrap.status !== 'ready') {
        const evidence = {
          reason:
            bootstrap.status === 'unknown'
              ? 'SOURCE_NOT_READY:BOOTSTRAP_PROBE_UNKNOWN'
              : 'SOURCE_NOT_READY:BOOTSTRAP_HTTP_NOT_200',
          bootstrapStatus: bootstrap.status,
          bootstrapHttpStatus: bootstrap.httpStatus,
          bootstrapCheckedAt: bootstrap.checkedAt,
          bootstrapNextProbeAt: bootstrap.nextProbeAt,
          eventId: job.data.eventId,
        };
        const fence = inspectSchedulerObligationFence(job.data);
        if (fence.kind === 'complete') {
          const deferred = await deferSchedulerObligationForWorker({
            obligationId: fence.obligationId,
            generation: fence.generation,
            dependencyWait: { reasonCodes: [evidence.reason] },
            evidence,
          });
          if (!deferred) throw new Error('Stale scheduler bootstrap gate');
        }
        return { ...evidence, status: 'waiting-dependencies' as const, scanComplete: false };
      }
    }
    // The dedicated live-picks lane carries one root canary job followed by
    // entry-picks child jobs. Both must share the same consumer so the root
    // cannot be accidentally treated as a normal entry payload (or marked
    // complete before its fan-out drains). An accepted coordinator backoff is
    // an explicit skipped root: it must not leave the current obligation
    // running until enqueue recovery misclassifies the completed Bull job.
    if (job.name === 'live-picks-refresh') {
      // The root canary runs before the normal entry-sync runTrackedJob path.
      // Install the queue context here so its provider admission waits are
      // attributed to the live-picks scope rather than only global/unattributed
      // telemetry.
      const result = await runWithJobLogContext(
        {
          jobType: 'queue',
          queueName: workerQueueName,
          jobName: job.name,
          jobId,
          eventId: job.data.eventId,
          attempt: job.attemptsMade,
        },
        () =>
          runLivePicksRefreshJob(job.data as unknown as LivePicksRefreshJobData, {
            // A retry after a completed picks scan must revisit league repair
            // even when the Redis marker could not be written during an outage.
            forceLeagueRepair: job.attemptsMade > 0,
          }),
      );
      const fence = inspectSchedulerObligationFence(job.data);
      if (result.status === 'waiting-dependencies') {
        if (fence.kind === 'complete') {
          const deferred = await deferSchedulerObligationForWorker({
            obligationId: fence.obligationId,
            generation: fence.generation,
            dependencyWait: {
              reasonCodes: [
                result.sourceReason === 'BOOTSTRAP_PROBE_UNKNOWN'
                  ? 'SOURCE_NOT_READY:BOOTSTRAP_PROBE_UNKNOWN'
                  : result.sourceReason === 'BOOTSTRAP_HTTP_NOT_200'
                    ? 'SOURCE_NOT_READY:BOOTSTRAP_HTTP_NOT_200'
                    : result.sourceReason === 'PICKS_PROBE_BACKOFF'
                      ? 'SOURCE_NOT_READY:PICKS_PROBE_BACKOFF'
                      : 'SOURCE_NOT_READY:PICKS_CANARY_NOT_READY',
              ],
            },
            evidence: {
              queue: workerQueueName,
              jobName: job.name,
              eventId: job.data.eventId,
              sourceReady: result.sourceReady,
              sourceReason: result.sourceReason,
              scanComplete: result.scanComplete,
              finalizer: 'live-picks-bootstrap-gate',
            },
          });
          if (!deferred) throw new Error('Stale scheduler bootstrap gate');
        }
        return result;
      }
      if (result.outcome === 'accepted-backoff') {
        if (fence.kind === 'complete') {
          await completeSchedulerObligation({
            obligationId: fence.obligationId,
            generation: fence.generation,
            status: 'skipped',
            evidence: {
              queue: workerQueueName,
              jobName: job.name,
              eventId: job.data.eventId,
              reason: 'live-picks-probe-backoff-accepted',
              sourceReady: result.sourceReady,
              scanComplete: result.scanComplete,
            },
          });
        }
        return result;
      }
      if (result.scanComplete) {
        if (job.data.eventId === undefined) {
          throw new Error('Live Picks root completed without an event id');
        }
        await republishLiveLeagueScopesOrThrow(season, job.data.eventId);
        if (job.data.freshnessWindowId !== undefined && result.freshnessEvidenceRecorded !== true) {
          throw new Error('Live Picks root completed without durable freshness evidence');
        }
        if (fence.kind === 'complete') {
          await completeSchedulerObligation({
            obligationId: fence.obligationId,
            generation: fence.generation,
            status: 'succeeded',
            evidence: {
              queue: workerQueueName,
              jobName: job.name,
              eventId: job.data.eventId,
              canaryCount: result.canaryCount,
              finalizer: 'root-no-fanout',
              freshnessEvidenceRecorded: result.freshnessEvidenceRecorded === true,
            },
          });
        }
      }
      return result;
    }
    const attempt = resolveDataSyncAttempt(
      job.data?.source,
      job.attemptsMade,
      job.data?.retryCount,
    );
    const context = {
      jobType: 'queue' as const,
      queueName: job.queueName,
      jobId,
      jobName: job.name,
      source: attempt.source as string | undefined,
      eventId: job.data?.eventId,
      attempt: attempt.attempt,
      queueWaitMs: resolveBullMqAttemptQueueWaitMs(job),
    };

    logJobTriggered(context);

    const executionIntent =
      attempt.attempt > 1 || (job.data?.retryCount ?? 0) > 0
        ? ('retry' as const)
        : (job.data?.executionIntent ?? resolveEntrySyncExecutionIntent(job.data?.source));
    // A Bull automatic retry reuses the original payload. Capture the
    // database ordering boundary once and persist it back to that payload
    // before any provider work, so a later attempt audits the rows committed
    // by the first attempt instead of manufacturing a newer watermark.
    let requestWatermark = job.data?.requestWatermark;
    if (requestWatermark === undefined) {
      const ordering = await readDatabaseOrderingTimestamp();
      requestWatermark = ordering.exact;
      await job.updateData({ ...job.data, requestWatermark });
    }

    const attemptContext: DataSyncAttemptContext = {
      queue: job.queueName,
      jobName: job.name,
      runId: job.data?.runId ?? String(jobId),
      batchId: String(jobId),
      parentRunId: job.data?.runId,
      source: attempt.source,
      attempt: attempt.attempt,
      targetEventId: job.data?.eventId,
      season,
      queueWaitMs: context.queueWaitMs,
      // Resolve this before runDataSyncAttempt emits the attempt report.  A
      // Bull automatic retry has no new payload, so reporting the raw intent
      // would claim a force/refresh execution even though the worker applies
      // the retry branch below.
      executionIntent,
    };

    return runDataSyncAttempt(attemptContext, async () => {
      const targetEventId = await resolveEntrySyncTargetEventId(
        job.name as EntrySyncJobName,
        job.data?.eventId,
        async () => (await getCurrentEvent(season))?.id ?? null,
      );
      const effectiveExecutionIntent = attemptContext.executionIntent!;
      const effectiveJobData =
        targetEventId !== undefined
          ? {
              ...job.data,
              eventId: targetEventId,
              executionIntent: effectiveExecutionIntent,
              ...(requestWatermark === undefined ? {} : { requestWatermark }),
            }
          : {
              ...job.data,
              executionIntent: effectiveExecutionIntent,
              ...(requestWatermark === undefined ? {} : { requestWatermark }),
            };
      context.eventId = targetEventId;
      if (targetEventId !== undefined) {
        await attemptContext.onTargetEventResolved?.(targetEventId);
        attemptContext.targetEventId = targetEventId;
      }
      const runMutation = async (): Promise<EntrySyncMutationResult> => {
        // Only explicit, bounded FINAL reconciliations may reuse a first-attempt
        // observation. Ordinary explicit repairs must still fetch from source.
        const finalRefreshAfter =
          job.data?.executionIntent === 'reconcile' && job.data.deduplicationId
            ? job.data.freshAfter
            : undefined;
        switch (job.name) {
          case 'entry-info': {
            const result = await handleEntryJob(
              season,
              'entry-info',
              'entry info sync',
              (entryId) => syncEntryInfo(season, entryId, undefined, targetEventId),
              effectiveJobData,
              {
                selectRequired: async (entryIds) => {
                  if (targetEventId === undefined) {
                    return { requiredEntryIds: entryIds, reusedUnits: 0 };
                  }
                  const retrying = effectiveJobData?.executionIntent === 'retry';
                  // A legacy retry without the original watermark cannot
                  // prove that its profile observation belongs to this
                  // request. Re-read the bounded IDs rather than completing
                  // from an older checkpoint.
                  if (retrying && !effectiveJobData?.requestWatermark) {
                    return { requiredEntryIds: entryIds, reusedUnits: 0 };
                  }
                  const requiredEntryIds = await entryInfoRepository.findIdsNeedingSnapshotSync(
                    season,
                    entryIds,
                    targetEventId,
                    retrying ? effectiveJobData.requestWatermark : finalRefreshAfter,
                  );
                  return planEntryInfoSyncWork(
                    entryIds,
                    requiredEntryIds,
                    !finalRefreshAfter && shouldRefreshEntryInfoFromSource(effectiveJobData),
                  );
                },
              },
            );
            // Only a complete scheduled database scan can satisfy the
            // daily marker; targeted API and retry jobs remain eligible.
            const shouldMark =
              effectiveJobData?.source === 'cron' &&
              shouldMarkEntryInfoSynced(
                result.value.fetchedFromDb,
                result.value.hasMore,
                result.value.failed,
              );
            return {
              value: result.value,
              afterCommit: async () => {
                await result.afterCommit?.();
                if (shouldMark) await markEntryInfoSyncedToday(new Date(), job.id);
              },
            };
          }
          case 'entry-picks':
            return handleEntryJob(
              season,
              'entry-picks',
              'entry picks sync',
              (entryId) =>
                syncEntryEventPicks(season, entryId, targetEventId!, {
                  sourceCheckedAt: requestWatermark,
                  deferAssistantManagerPoints: effectiveJobData?.lane === 'live-picks',
                  preserveExistingPicksBase: effectiveJobData?.lane === 'live-picks',
                }),
              effectiveJobData,
              {
                afterComplete:
                  targetEventId !== undefined &&
                  effectiveJobData?.entryIds === undefined &&
                  input.lane !== 'live-picks' &&
                  effectiveJobData?.lane !== 'live-picks'
                    ? () => publishActiveTournamentTrendScopesAfterEntryPicks(season, targetEventId)
                    : undefined,
                selectRequired: async (entryIds) => {
                  if (targetEventId === undefined) {
                    return { requiredEntryIds: entryIds, reusedUnits: 0 };
                  }
                  if (effectiveJobData?.lane === 'live-picks') {
                    const requiredEntryIds = await findMissingEntryLiveInputIds(
                      season,
                      targetEventId,
                      entryIds,
                      { repairCheckpoint: false },
                    );
                    return {
                      requiredEntryIds,
                      reusedUnits: entryIds.length - requiredEntryIds.length,
                    };
                  }
                  // Explicit API/manual entry lists are repair requests,
                  // so they must refetch even when a warm row exists. Only
                  // scheduled scans may reuse a complete picks row.
                  if (shouldRefreshEntryPicks(effectiveJobData)) {
                    return { requiredEntryIds: entryIds, reusedUnits: 0 };
                  }
                  if (effectiveJobData?.executionIntent === 'retry') {
                    // A retry carries the original request watermark. Reuse
                    // only a complete durable head observed at or after that
                    // boundary; old payloads without a watermark are audited
                    // against the provider instead of being trusted warm.
                    const heads = await entryEventPicksRepository.findHeadsByEventAndEntryIds(
                      season,
                      targetEventId,
                      entryIds,
                    );
                    const reusable = new Set(
                      heads
                        .filter((head) =>
                          isReusableEntryPicksHeadForRetry(head, effectiveJobData.requestWatermark),
                        )
                        .map((head) => head.entryId),
                    );
                    return {
                      requiredEntryIds: entryIds.filter((entryId) => !reusable.has(entryId)),
                      reusedUnits: reusable.size,
                    };
                  }
                  const existing = new Set(
                    await entryEventPicksRepository.findEntryIdsByEvent(
                      season,
                      targetEventId,
                      entryIds,
                    ),
                  );
                  return {
                    requiredEntryIds: entryIds.filter((entryId) => !existing.has(entryId)),
                    reusedUnits: existing.size,
                  };
                },
                auditRequired: async (entryIds) => {
                  if (effectiveJobData?.lane === 'live-picks') {
                    return findMissingEntryLiveInputIds(season, targetEventId!, entryIds);
                  }
                  // syncEntryEventPicks is Redis-first. Complete its merged
                  // V2 checkpoint obligation before auditing SQL rows, so a
                  // successful source fetch is not incorrectly retried merely
                  // because the async durable copy had not run yet.
                  await mapWithConcurrency(entryIds, 8, async (entryId) => {
                    const status = await checkpointEntryLiveInputV2(
                      season,
                      targetEventId!,
                      entryId,
                    );
                    if (status === 'missing') {
                      throw new Error(
                        `Entry ${entryId} has no complete V2 input to checkpoint for event ${targetEventId}`,
                      );
                    }
                  });
                  if (
                    effectiveJobData?.executionIntent === 'retry' &&
                    effectiveJobData.requestWatermark
                  ) {
                    const heads = await entryEventPicksRepository.findHeadsByEventAndEntryIds(
                      season,
                      targetEventId!,
                      entryIds,
                    );
                    const reusable = new Set(
                      heads
                        .filter((head) =>
                          isReusableEntryPicksHeadForRetry(head, effectiveJobData.requestWatermark),
                        )
                        .map((head) => head.entryId),
                    );
                    return entryIds.filter((entryId) => !reusable.has(entryId));
                  }
                  const persisted = await entryEventPicksRepository.findEntryIdsByEvent(
                    season,
                    targetEventId!,
                    entryIds,
                  );
                  const persistedSet = new Set(persisted);
                  return entryIds.filter((entryId) => !persistedSet.has(entryId));
                },
              },
            );
          case 'entry-transfers':
            let selectedTransferFreshAfter: string | Date | undefined;
            return handleEntryJob(
              season,
              'entry-transfers',
              'entry transfers sync',
              (entryId) => syncEntryEventTransfers(season, entryId, targetEventId!),
              effectiveJobData,
              {
                selectRequired: async (entryIds) => {
                  if (targetEventId === undefined) {
                    return { requiredEntryIds: entryIds, reusedUnits: 0 };
                  }
                  if (!finalRefreshAfter && isExplicitEntryRepairRequest(effectiveJobData)) {
                    return { requiredEntryIds: entryIds, reusedUnits: 0 };
                  }
                  const retrying = effectiveJobData?.executionIntent === 'retry';
                  const transferFreshAfter =
                    effectiveJobData.freshAfter ??
                    (retrying ? effectiveJobData.requestWatermark : undefined);
                  selectedTransferFreshAfter = transferFreshAfter;
                  if (retrying && !transferFreshAfter) {
                    return { requiredEntryIds: entryIds, reusedUnits: 0 };
                  }
                  const [checkpointGaps, staleSources] = await Promise.all([
                    entryEventTransfersRepository.findEntryIdsNeedingSync(
                      season,
                      entryIds,
                      targetEventId,
                    ),
                    transferFreshAfter
                      ? entryEventTransfersRepository.findEntryIdsNeedingSourceRefresh(
                          season,
                          entryIds,
                          transferFreshAfter,
                        )
                      : Promise.resolve([]),
                  ]);
                  const required = new Set([...checkpointGaps, ...staleSources]);
                  const requiredEntryIds = entryIds.filter((entryId) => required.has(entryId));
                  return {
                    requiredEntryIds,
                    reusedUnits: entryIds.length - requiredEntryIds.length,
                  };
                },
                auditRequired: async (entryIds) => {
                  const [checkpointGaps, staleSources] = await Promise.all([
                    entryEventTransfersRepository.findEntryIdsNeedingSync(
                      season,
                      entryIds,
                      targetEventId!,
                    ),
                    selectedTransferFreshAfter
                      ? entryEventTransfersRepository.findEntryIdsNeedingSourceRefresh(
                          season,
                          entryIds,
                          selectedTransferFreshAfter,
                        )
                      : Promise.resolve([]),
                  ]);
                  return [...new Set([...checkpointGaps, ...staleSources])];
                },
              },
            );
          case 'entry-results':
            // All required entries in this worker batch share one validated
            // event-live observation. The promise is lazy so a fully reused
            // batch sends no provider request, and a failed observation is
            // shared by every entry rather than retried as a fan-out.
            let sharedEventLive:
              | Promise<{
                  providerEventLive: Awaited<ReturnType<typeof fplClient.getEventLive>>;
                  sourceCheckedAt: string;
                }>
              | undefined;
            const getSharedEventLive = () =>
              (sharedEventLive ??= (async () => {
                const sourceCheckedAt = await readDatabaseOrderingTimestamp();
                const providerEventLive = await fplClient.getEventLive(targetEventId!);
                return { providerEventLive, sourceCheckedAt: sourceCheckedAt.exact };
              })());
            let selectedResultFreshAfter: Date | string | undefined;
            return handleEntryJob(
              season,
              'entry-results',
              'entry results sync',
              async (entryId) =>
                (async () => {
                  const shared = await getSharedEventLive();
                  return syncEntryEventResults(season, entryId, targetEventId!, {
                    providerEventLive: shared.providerEventLive,
                    providerEventLiveSourceCheckedAt: shared.sourceCheckedAt,
                  });
                })(),
              effectiveJobData,
              {
                selectRequired: async (entryIds) => {
                  if (targetEventId === undefined) {
                    return { requiredEntryIds: entryIds, reusedUnits: 0 };
                  }
                  // Explicit API/manual entry lists are repair requests.
                  // A finalized checkpoint must not suppress their source
                  // refresh, matching the adjacent picks repair behavior.
                  if (isExplicitEntryRepairRequest(effectiveJobData)) {
                    return { requiredEntryIds: entryIds, reusedUnits: 0 };
                  }
                  // A coordinated post-match lane supplies one shared source
                  // boundary. The canonical entry scan refreshes rows older
                  // than that boundary; downstream tournament/league/My FPL
                  // stages reuse those exact rows instead of starting a new
                  // full provider fan-out from their own wall clock.
                  const event = await eventRepository.findById(season, targetEventId);
                  const finalizationDate = resolveRichResultFreshnessCutoff(event);
                  const retryFreshAfter =
                    effectiveJobData.executionIntent === 'retry'
                      ? effectiveJobData.requestWatermark
                      : undefined;
                  const sharedFreshAfter = effectiveJobData.freshAfter
                    ? retryFreshAfter
                      ? latestFreshnessTimestamp(effectiveJobData.freshAfter, retryFreshAfter)
                      : effectiveJobData.freshAfter
                    : retryFreshAfter;
                  if (!finalizationDate && !sharedFreshAfter) {
                    return { requiredEntryIds: entryIds, reusedUnits: 0 };
                  }
                  const finalizationCutoff = finalizationDate
                    ? ((await eventRepository.findDataCheckedAtExact(season, targetEventId)) ??
                      finalizationDate)
                    : null;
                  const freshAfter = sharedFreshAfter
                    ? latestFreshnessTimestamp(sharedFreshAfter, finalizationCutoff)
                    : finalizationCutoff!;
                  selectedResultFreshAfter = freshAfter;
                  const requiredEntryIds =
                    await entryEventResultsRepository.findEntryIdsNeedingRichSync(
                      season,
                      entryIds,
                      targetEventId,
                      freshAfter,
                    );
                  return {
                    requiredEntryIds,
                    reusedUnits: entryIds.length - requiredEntryIds.length,
                  };
                },
                auditRequired: async (entryIds) =>
                  selectedResultFreshAfter
                    ? entryEventResultsRepository.findEntryIdsNeedingRichSync(
                        season,
                        entryIds,
                        targetEventId!,
                        selectedResultFreshAfter,
                      )
                    : [],
              },
            );
          default:
            throw new Error(`Unknown entry-sync job: ${job.name}`);
        }
      };
      return runTrackedJob(context, async () => {
        const scoped = await withMutationScopes(
          {
            queueName: job.queueName,
            jobName: job.name,
            jobId,
            eventId: targetEventId,
          },
          runMutation,
        );
        if (scoped.afterCommit) await scoped.afterCommit();
        const fence = effectiveJobData
          ? inspectSchedulerObligationFence(effectiveJobData)
          : { kind: 'none' as const };
        const livePicksChildComplete =
          job.name === 'entry-picks' &&
          effectiveJobData?.lane === 'live-picks' &&
          scoped.value.failedUnits === 0 &&
          scoped.value.hasMore === false;
        let livePicksCoverageComplete = false;
        let livePicksFreshnessEvidenceRecorded = false;
        if (livePicksChildComplete && targetEventId !== undefined) {
          const entryIds = [...new Set(effectiveJobData?.entryIds ?? [])];
          const drained = await Promise.all(
            entryIds.map((entryId) =>
              markLivePicksEntryComplete(season.seasonCode, targetEventId, entryId),
            ),
          );
          // Only the worker that observes the pending set become empty may
          // settle the event-scoped scheduler obligation. A successful child
          // must never make a partial cohort look complete.
          livePicksCoverageComplete = drained.some(Boolean);
          if (livePicksCoverageComplete && effectiveJobData?.freshnessWindowId !== undefined) {
            await persistLivePicksDurableFreshnessEvidence(
              season,
              targetEventId,
              effectiveJobData.freshnessWindowId,
              true,
            );
            livePicksFreshnessEvidenceRecorded = true;
          }
          const leagueRepairRequired =
            !livePicksCoverageComplete && job.attemptsMade > 0
              ? await isLivePicksLeagueRepairRequired(season.seasonCode, targetEventId)
              : false;
          if (livePicksCoverageComplete || leagueRepairRequired || job.attemptsMade > 0) {
            await republishLiveLeagueScopesOrThrow(season, targetEventId);
          }
        }
        if (
          fence.kind === 'complete' &&
          scoped.value.failedUnits === 0 &&
          (livePicksChildComplete ? livePicksCoverageComplete : scoped.value.scanComplete)
        ) {
          await completeSchedulerObligation({
            obligationId: fence.obligationId,
            generation: fence.generation,
            status: 'succeeded',
            evidence: {
              queue: workerQueueName,
              jobName: job.name,
              eventId: targetEventId,
              requiredUnits: scoped.value.requiredUnits,
              succeededUnits: scoped.value.succeededUnits,
              reusedUnits: scoped.value.reusedUnits,
              skippedUnits: scoped.value.skippedUnits,
              freshnessEvidenceRecorded: livePicksFreshnessEvidenceRecorded,
            },
          });
        }
        return scoped.value;
      });
    });
  };

  const worker = new Worker<EntrySyncJobData>(workerQueueName, processor, {
    connection,
    ...(input.concurrency === undefined ? {} : { concurrency: input.concurrency }),
    lockDuration: 120_000,
    maxStalledCount: 2,
    stalledInterval: 15_000,
  });
  const queueEvents = new QueueEvents(workerQueueName, { connection });

  worker.on('completed', (job) => {
    logInfo('Entry sync job completed', { jobId: job.id, name: job.name });
    const fence = inspectSchedulerObligationFence(job.data);
    // A live-picks root only gates the canary and schedules the child scan;
    // its obligation is settled by the child finalizer (or its exact retry).
    if (job.name === 'live-picks-refresh') return;
    if (job.id !== undefined && fence.kind === 'none') {
      void completeSchedulerObligationByBullJobId({
        bullJobId: job.id,
        evidence: { queue: workerQueueName, jobName: job.name, lane: input.lane ?? 'entry-sync' },
      }).catch(() => undefined);
    }
  });
  worker.on('failed', (job, error) => {
    logError('Entry sync job failed', error, {
      jobId: job?.id,
      name: job?.name,
      attemptsMade: job?.attemptsMade,
    });
    if (job) {
      void alertOnFinalFailure(job, error);
      const fence = inspectSchedulerObligationFence(job.data);
      if (isTerminalJobFailure(job, error)) {
        void reconcileDataSyncBatchCostAfterTerminalFailure({
          queue: job.queueName,
          jobName: job.name,
          runId: job.data.runId ?? String(job.id ?? `${job.name}-${job.timestamp}`),
          batchId: String(job.id ?? `${job.name}-${job.timestamp}`),
          // Delayed full-batch retries reset BullMQ's attemptsMade while
          // retaining retryCount in the payload. Reconstruct the same
          // logical attempt identity used by the processor so an orphaned
          // marker is always fenced and closed.
          attempt: resolveDataSyncAttempt(job.data?.source, job.attemptsMade, job.data?.retryCount)
            .attempt,
          error,
        }).catch((reconciliationError) => {
          logError('Failed to reconcile terminal entry batch cost marker', reconciliationError, {
            jobId: job.id,
            jobName: job.name,
          });
        });
      }
      if (isTerminalJobFailure(job, error) && fence.kind === 'complete') {
        void failSchedulerObligation({
          obligationId: fence.obligationId,
          generation: fence.generation,
          error,
        }).catch(() => undefined);
      } else if (
        job.id !== undefined &&
        isTerminalJobFailure(job, error) &&
        fence.kind === 'none'
      ) {
        void failSchedulerObligationByBullJobId({ bullJobId: job.id, error }).catch(
          () => undefined,
        );
      }
    }
  });

  return {
    workers: [worker],
    queueEvents: [queueEvents],
    monitorTargets: [{ queue: workerQueue, queueEvents, queueName: workerQueueName }],
  };
}
