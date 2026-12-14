import { assertIntegrationEnv } from '../helpers/env-guard';

assertIntegrationEnv();
import type { Job, Queue, Worker } from 'bullmq';
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';

import { fplClient } from '../../../src/clients/fpl';
import { getDbClient } from '../../../src/db/singleton';
import { explicitSeasonRef } from '../../../src/domain/fpl-season';
import {
  enqueueEntryInfoSyncJob,
  enqueueEntryPicksSyncJobWithOutcome,
  enqueueEntryTransfersSyncJob,
} from '../../../src/jobs/entry-sync-enqueue';
import { clearQueueRunJobs, listQueueRunJobs } from '../../../src/services/queue-run-tracker';
import { recordedEntryHistory, recordedEntrySummary } from '../../fixtures/entry-info.fixtures';
import { entrySyncQueue, type EntrySyncJobData } from '../../../src/queues/entry-sync.queue';
import { createEntrySyncWorker } from '../../../src/workers/entry-sync.worker';
import type { WorkerRuntime } from '../../../src/workers/worker-runtime';

describe('Entry Sync Worker Integration Tests', () => {
  let entrySyncRuntime: WorkerRuntime;
  let entrySyncWorker: Worker;
  const entrySyncQueues = [entrySyncQueue];

  async function cleanEntrySyncQueues() {
    await Promise.all(
      entrySyncQueues.map(async (queue: Queue<EntrySyncJobData>) => {
        await queue.drain();
        await queue.clean(0, 0, 'completed');
        await queue.clean(0, 0, 'failed');
      }),
    );
  }

  beforeAll(async () => {
    entrySyncRuntime = createEntrySyncWorker();
    const worker = entrySyncRuntime.workers[0];
    if (!worker) throw new Error('Entry sync worker was not created');
    entrySyncWorker = worker;
    await Promise.all(entrySyncRuntime.workers.map((worker) => worker.waitUntilReady()));

    await cleanEntrySyncQueues();
  });

  afterAll(async () => {
    entrySyncRuntime.stop?.();
    await Promise.all(entrySyncRuntime.workers.map((worker) => worker.close()));
    await Promise.all(entrySyncRuntime.queueEvents.map((events) => events.close()));
  });

  describe('Worker Status', () => {
    test('should be ready and running', async () => {
      const isRunning = await entrySyncWorker.isRunning();
      expect(isRunning).toBe(true);
    });

    test('should have correct queue name', () => {
      expect(entrySyncQueues.map((queue) => queue.name)).toContain(entrySyncWorker.name);
    });
  });

  describe('Queue Operations', () => {
    test('manual one-shots return the accepted payload without a post-admission Redis read', async () => {
      const season = explicitSeasonRef('8182');
      // A fast worker may remove the job as soon as admission commits.
      const lateRead = spyOn(entrySyncQueue, 'getJob').mockResolvedValue(undefined);
      try {
        const { job, dedupReused } = await enqueueEntryPicksSyncJobWithOutcome(season, 'manual', {
          eventId: 1,
          entryIds: [909_104],
          delayMs: 600_000,
        });
        try {
          expect(dedupReused).toBe(false);
          expect(job.opts.removeOnComplete).toBe(true);
          expect(job.opts.removeOnFail).toBe(true);
          expect(await listQueueRunJobs(job.data.runId!)).toEqual([
            { queueName: entrySyncQueue.name, jobId: job.id! },
          ]);
        } finally {
          await job.remove();
          await clearQueueRunJobs(job.data.runId!);
        }
      } finally {
        lateRead.mockRestore();
      }
    });

    test('tracks one persisted run for eight concurrent manual requests', async () => {
      const season = explicitSeasonRef('8182');
      const pending = await Promise.all(
        Array.from({ length: 8 }, () =>
          enqueueEntryPicksSyncJobWithOutcome(season, 'manual', { eventId: 1, delayMs: 600_000 }),
        ),
      );
      const stored = await entrySyncQueue.getJob(pending[0].job.id!);
      try {
        expect(stored?.data.runId).toBeString();
        expect(new Set(pending.map(({ job }) => job.id)).size).toBe(1);
        expect(new Set(pending.map(({ job }) => job.data.runId))).toEqual(
          new Set([stored!.data.runId]),
        );
        expect(pending.filter(({ dedupReused }) => !dedupReused)).toHaveLength(1);
        expect(await listQueueRunJobs(stored!.data.runId!)).toEqual([
          { queueName: entrySyncQueue.name, jobId: stored!.id! },
        ]);
      } finally {
        await stored?.remove();
        for (const runId of new Set(pending.map(({ job }) => job.data.runId))) {
          if (runId) await clearQueueRunJobs(runId);
        }
      }
    });

    test('re-runs both FINAL refreshes after cadence despite retained completed jobs', async () => {
      const sql = await getDbClient();
      const season = explicitSeasonRef('8182');
      const id = 909_104;
      const previous = await sql.begin(async (tx) => {
        const previous =
          await tx`UPDATE fpl.seasons SET is_current=false WHERE is_current RETURNING season_id`;
        await tx`
          INSERT INTO fpl.seasons (season_id,season_code,display_name,start_year,end_year,lifecycle_state,is_current)
          VALUES (${season.seasonId},'8182','Test cadence',2081,2082,'active',true)
        `;
        await tx`INSERT INTO fpl.events (season_id,event_id,name) VALUES (${season.seasonId},1,'Test event')`;
        return previous;
      });
      let profileName = 'Current profile';
      const summary = spyOn(fplClient, 'getEntrySummary').mockImplementation(async (entryId) => ({
        ...structuredClone(recordedEntrySummary),
        id: entryId,
        name: profileName,
        leagues: { classic: [], h2h: [] },
      }));
      const history = spyOn(fplClient, 'getEntryHistory').mockResolvedValue({
        current: recordedEntryHistory.current,
        past: [],
        chips: [],
      });
      const transfers = spyOn(fplClient, 'getEntryTransfers').mockResolvedValue([]);
      const live = spyOn(fplClient, 'getEventLive').mockResolvedValue({ elements: [] });
      const jobs: Job<EntrySyncJobData>[] = [];
      try {
        const profile = () =>
          enqueueEntryInfoSyncJob(season, 'reconcile', {
            eventId: 1,
            entryIds: [id],
            queueKey: 'live-final-profile-test',
            deduplicationId: 'live-final-profile-test-list',
            deduplicationCadenceMs: 60_000,
          });
        const transfer = () =>
          enqueueEntryTransfersSyncJob(season, 'catchup', {
            eventId: 1,
            entryIds: [id],
            freshAfter: '2026-01-01T00:00:00.000001Z',
            queueKey: 'finalization-transfers-test',
            deduplicationId: 'finalization-transfers-test-list',
            deduplicationCadenceMs: 60_000,
            removeOnSettle: false,
          });
        const read = async () =>
          (
            await sql`
          SELECT entry_name,snapshot_synced_through_event_id,transfers_synced_through_event_id,
                 transfers_source_checked_at::text AS checked
          FROM competition.entries WHERE season_id=${season.seasonId} AND entry_id=${id}
        `
          )[0];
        const run = async (enqueue: typeof profile) => {
          const requests = await Promise.all(Array.from({ length: 8 }, () => enqueue()));
          const job = requests[0];
          expect(new Set(requests.map((item) => item.id)).size).toBe(1);
          expect(new Set(requests.map((item) => item.data.runId)).size).toBe(1);
          jobs.push(job);
          await job.waitUntilFinished(entrySyncRuntime.queueEvents[0]!, 4000);
          const stored = (await entrySyncQueue.getJob(job.id!))!;
          expect(await stored.getState()).toBe('completed');
          return stored;
        };
        const oldProfile = await run(profile);
        const oldTransfer = await run(transfer);
        const initial = await read();
        expect(initial).toMatchObject({
          entry_name: 'Current profile',
          snapshot_synced_through_event_id: 1,
          transfers_synced_through_event_id: 1,
        });
        expect(initial.checked).toBeString();
        expect((await profile()).id).toBe(oldProfile.id);
        expect((await transfer()).id).toBe(oldTransfer.id);
        for (const job of [oldProfile, oldTransfer]) {
          await job.updateData({
            ...job.data,
            triggeredAt: new Date(Date.now() - 61_000).toISOString(),
          });
        }
        profileName = 'Updated profile';
        const nextProfile = await run(profile);
        const nextTransfer = await run(transfer);
        expect(summary).toHaveBeenCalledTimes(2);
        expect(transfers).toHaveBeenCalledTimes(2);
        expect(nextProfile.id).not.toBe(oldProfile.id);
        expect(nextTransfer.id).not.toBe(oldTransfer.id);
        const current = await read();
        expect(current.entry_name).toBe('Updated profile');
        expect(current.checked).not.toBe(initial.checked);
        expect(await oldProfile.getState()).toBe('completed');
        expect(await oldTransfer.getState()).toBe('completed');

        // A finalizer can enqueue stale observations after the previous Bull
        // record was evicted. Recheck canonical facts before any provider I/O.
        const bounded = {
          eventId: 1,
          entryIds: [id],
          executionIntent: 'reconcile' as const,
          freshAfter: '2026-01-01T00:00:00.000001Z',
          deduplicationCadenceMs: 60000,
        };
        const finalProfile = () =>
          enqueueEntryInfoSyncJob(season, 'reconcile', {
            ...bounded,
            deduplicationId: 'profile-observation',
            queueKey: 'live-final-profile-test',
          });
        const finalTransfers = () =>
          enqueueEntryTransfersSyncJob(season, 'catchup', {
            ...bounded,
            deduplicationId: 'transfer-observation',
            queueKey: 'finalization-transfers-test',
          });
        for (const enqueue of [finalProfile, finalTransfers]) {
          const retained = await run(enqueue);
          await retained.remove();
          const replay = await run(enqueue);
          expect(replay.data.runId).not.toBe(retained.data.runId);
          await replay.remove();
        }
        expect(summary).toHaveBeenCalledTimes(2);
        expect(transfers).toHaveBeenCalledTimes(2);
        expect((await read()).checked).toBe(current.checked);
        await sql`UPDATE competition.entries SET profile_source_checked_at='2026-01-01T00:00:00Z',
          transfers_source_checked_at='2026-01-01T00:00:00Z'
          WHERE season_id=${season.seasonId} AND entry_id=${id}`;
        await run(finalProfile);
        await run(finalTransfers);
        expect(summary).toHaveBeenCalledTimes(3);
        expect(transfers).toHaveBeenCalledTimes(3);
      } finally {
        summary.mockRestore();
        history.mockRestore();
        transfers.mockRestore();
        live.mockRestore();
        await sql.begin(async (tx) => {
          await tx`DELETE FROM ops.sync_runs WHERE season_id=${season.seasonId}`;
          await tx`DELETE FROM competition.entry_event_results WHERE season_id=${season.seasonId} AND entry_id=${id}`;
          await tx`DELETE FROM competition.entries WHERE season_id=${season.seasonId} AND entry_id=${id}`;
          await tx`DELETE FROM fpl.events WHERE season_id=${season.seasonId} AND event_id=1`;
          await tx`DELETE FROM fpl.seasons WHERE season_id=${season.seasonId} AND season_code='8182'`;
          for (const row of previous)
            await tx`UPDATE fpl.seasons SET is_current=true WHERE season_id=${row.season_id}`;
        });
        for (const job of jobs) {
          if (await entrySyncQueue.getJob(job.id!)) await job.remove();
          if (job.data.runId) await clearQueueRunJobs(job.data.runId);
        }
      }
    }, 20_000);
  });
});
