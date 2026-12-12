import { Job, type JobsOptions, Queue } from 'bullmq';

import { getQueueConnection } from '../utils/queue';
import { entrySyncQueueName } from './names';
import { livePicksQueue } from './live-picks.queue';
import { BULL_COMPLETED_RETENTION, BULL_FAILED_RETENTION } from './retention';
import { getConfig } from '../utils/config';

export { entrySyncQueueName } from './names';

export type EntrySyncJobName = 'entry-info' | 'entry-picks' | 'entry-transfers' | 'entry-results';

export type EntrySyncJobSource = 'cron' | 'manual' | 'api' | 'catchup' | 'reconcile';
export type EntrySyncLane = 'entry-sync' | 'live-picks';
export type EntrySyncExecutionIntent = 'refresh' | 'retry' | 'force' | 'reconcile' | 'unknown';

const runtimeConfig = getConfig();
export const ENTRY_SYNC_DEFAULT_CHUNK_SIZE = runtimeConfig.ENTRY_SYNC_CHUNK_SIZE;
export const ENTRY_SYNC_DEFAULT_CONCURRENCY = runtimeConfig.ENTRY_SYNC_CONCURRENCY;
export const ENTRY_SYNC_DEFAULT_THROTTLE_MS = runtimeConfig.ENTRY_SYNC_THROTTLE_MS;

export interface EntrySyncJobData {
  seasonId: number;
  seasonCode: string;
  source?: EntrySyncJobSource;
  /** Internal intent used to keep user force-refreshes distinct from retries. */
  executionIntent?: EntrySyncExecutionIntent;
  /** The live-picks lane is an isolated Bull queue; old payloads default to entry-sync. */
  lane?: EntrySyncLane;
  triggeredAt: string;
  entryIds?: number[];
  retryCount?: number;
  afterEntryId?: number;
  /** Continue the table scan here only after an exact failed-ID retry succeeds. */
  resumeAfterEntryId?: number;
  chunkSize?: number;
  concurrency?: number;
  throttleMs?: number;
  eventId?: number;
  runId?: string;
  /** Durable scheduler obligation carried through every scan chunk/retry. */
  obligationId?: string;
  obligationGeneration?: number;
  /** Exact freshness window being repaired. */
  freshnessWindowId?: number;
  /** Stable source checkpoint retained across scan chunks and retries. */
  freshAfter?: string;
  /** Original caller watermark used to audit retries of forced refreshes. */
  requestWatermark?: string;
  queueKey?: string;
  /** Stable BullMQ single-flight identity for restart-sensitive fan-out jobs. */
  deduplicationId?: string;
  /** Propagated through continuation/retry chunks for deterministic daily jobs. */
  removeOnSettle?: boolean;
  /** Post-deadline picks/transfers require the status-only bootstrap gate. */
  bootstrapGateRequired?: boolean;
}

export const entrySyncQueue = new Queue<EntrySyncJobData>(entrySyncQueueName, {
  connection: getQueueConnection(),
  defaultJobOptions: {
    attempts: 3,
    backoff: {
      type: 'exponential',
      delay: 60_000,
    },
    removeOnComplete: BULL_COMPLETED_RETENTION,
    removeOnFail: BULL_FAILED_RETENTION,
  },
});

// Manual jobs can finish and be removed before a subsequent getJob. The
// deterministic ID lets us read the winning payload in the same Redis EXEC
// as BullMQ's add script, including when another caller already owns that ID.
export async function addManualEntrySyncJob(
  queue: Queue<EntrySyncJobData>,
  name: EntrySyncJobName,
  data: EntrySyncJobData,
  opts: JobsOptions & { jobId: string },
): Promise<Job<EntrySyncJobData>> {
  const proposed = new Job<EntrySyncJobData>(
    queue,
    name,
    data,
    { ...queue.defaultJobOptions, ...opts },
    opts.jobId,
  );
  const transaction = (await queue.client).multi();
  await proposed.addJob(transaction);
  transaction.hgetall(queue.toKey(opts.jobId));
  const [added, read] = (await transaction.exec()) ?? [];
  if (added?.[0]) throw added[0];
  if (read?.[0]) throw read[0];
  if (added?.[1] !== opts.jobId || !read?.[1]?.data) {
    throw new Error('Manual entry sync admission did not return the accepted job');
  }
  const accepted = Job.fromJSON<EntrySyncJobData>(queue, read[1], opts.jobId);
  queue.emit('waiting', accepted);
  return accepted;
}

export { livePicksQueue } from './live-picks.queue';

export async function closeEntrySyncQueue() {
  await entrySyncQueue.close();
  await livePicksQueue.close();
}
