import { getContentRuntimeFlags, type ContentRuntimeFlags } from '../config';
import {
  claimDueXIdentityRuns,
  claimDueFormalRuns,
  confirmFormalRunEnqueued,
  deferFormalRunForAdmission,
  failFormalRun,
  type ClaimedFormalRun,
  type RecurringAdapterKind,
} from './formal-run-repository';
import type { HostGrokRunnerClient, GrokAdmission } from './host-grok-runner-client';
import type { XBudgetPolicy } from './x-budget';
import { failXIdentityRun } from './x-identity-repository';
import { logError, logInfo, logWarn } from '../../utils/logger';
import { QueueDrainOnlyError } from '../../services/queue-governance.service';

export type FormalRunEnqueuer = (run: ClaimedFormalRun) => Promise<unknown>;

export type FormalSchedulerResult = Readonly<{
  claimed: number;
  enqueued: number;
  enqueueFailed: number;
  skippedCoverageGate: boolean;
}>;

function xAdapters(flags: ContentRuntimeFlags): readonly RecurringAdapterKind[] {
  return flags.xScanEnabled && flags.realGrokEnabled ? ['X_ACCOUNT', 'X_SEMANTIC'] : [];
}

function httpAdapters(flags: ContentRuntimeFlags): readonly RecurringAdapterKind[] {
  if (!flags.httpAcquisitionEnabled) return [];
  return flags.youtubeDiscoveryEnabled
    ? ['RSS_ATOM', 'PODCAST_FEED', 'YOUTUBE_CHANNEL']
    : ['RSS_ATOM', 'PODCAST_FEED'];
}

let lastAdmission: GrokAdmission | undefined;

async function readGrokAdmission(
  runner: Pick<HostGrokRunnerClient, 'schedulingAdmission'>,
): Promise<GrokAdmission> {
  let admission: GrokAdmission;
  try {
    admission = await runner.schedulingAdmission();
  } catch {
    // Unreachable, untrusted or incompatible runner. Keep independent providers running.
    admission = 'blocked';
  }
  if (admission !== lastAdmission) {
    const log = admission === 'blocked' ? logWarn : logInfo;
    log('Formal Grok scheduling admission changed', { admission });
    lastAdmission = admission;
  }
  return admission;
}

export async function scheduleFormalAcquisition(input: {
  fullRolloutEligible: boolean;
  flags?: ContentRuntimeFlags;
  xBudgetPolicy?: XBudgetPolicy;
  xSchedulingPaused?: boolean;
  grokRunner: Pick<HostGrokRunnerClient, 'schedulingAdmission'> | undefined;
  enqueueX: FormalRunEnqueuer;
  enqueueHttp: FormalRunEnqueuer;
}): Promise<FormalSchedulerResult> {
  const flags = input.flags ?? getContentRuntimeFlags();
  const xSchedulingPaused = input.xSchedulingPaused === true;
  if (!flags.pipelineEnabled) {
    return { claimed: 0, enqueued: 0, enqueueFailed: 0, skippedCoverageGate: false };
  }
  if (!input.fullRolloutEligible && !flags.acquisitionShadowMode) {
    return { claimed: 0, enqueued: 0, enqueueFailed: 0, skippedCoverageGate: true };
  }

  const xCapacity = flags.grokConcurrency * 2;
  const xEnabled = !xSchedulingPaused && flags.xScanEnabled && flags.realGrokEnabled;
  if (xEnabled && !input.xBudgetPolicy) {
    throw new Error('Formal X scheduling requires an explicit budget policy');
  }
  const admission =
    xEnabled && input.grokRunner
      ? readGrokAdmission(input.grokRunner)
      : Promise.resolve('blocked' as const);
  const [identityRuns, httpRuns] = await Promise.all([
    xEnabled
      ? admission.then((grokAdmission) =>
          claimDueXIdentityRuns({
            claimLimit: xCapacity,
            budgetPolicy: input.xBudgetPolicy!,
            grokAdmission,
          }),
        )
      : Promise.resolve([]),
    claimDueFormalRuns({
      enabledAdapters: httpAdapters(flags),
      claimLimit: flags.httpConcurrency * 2,
    }),
  ]);
  // Claim repositories enforce one shared DB admission limit across pending
  // and running X work. Asking both X claimers for the full capacity avoids
  // double-counting identity runs and wasting available slots.
  const xRuns = xSchedulingPaused
    ? []
    : await claimDueFormalRuns({
        enabledAdapters: xAdapters(flags),
        claimLimit: xCapacity,
        xBudgetPolicy: input.xBudgetPolicy,
        xAccountProvider: flags.xAccountProvider,
        grokAdmission: await admission,
      });
  const runs = [...identityRuns, ...xRuns, ...httpRuns];
  let enqueued = 0;
  let enqueueFailed = 0;
  await Promise.all(
    runs.map(async (run) => {
      try {
        if (run.queueKind === 'X') await input.enqueueX(run);
        else await input.enqueueHttp(run);
        enqueued += 1;
      } catch (error) {
        if (error instanceof QueueDrainOnlyError) {
          await deferFormalRunForAdmission({
            runId: run.runId,
            queueName: error.queueName,
            retryAfterSeconds: error.retryAfterSeconds,
          });
          logInfo('Formal acquisition run deferred by queue admission gate', {
            runId: run.runId,
            queue: error.queueName,
            retryAfterSeconds: error.retryAfterSeconds,
          });
          return;
        }
        enqueueFailed += 1;
        const errorSummary = error instanceof Error ? error.message : 'Formal queue enqueue failed';
        if (run.jobKind === 'X_IDENTITY') {
          await failXIdentityRun({
            runId: run.runId,
            failureClass: 'ENQUEUE_FAILED',
            errorSummary,
          });
        } else {
          await failFormalRun({
            runId: run.runId,
            failureClass: 'ENQUEUE_FAILED',
            errorSummary,
            retryDelayMs: 60_000,
          });
        }
        return;
      }

      // Queue insertion is the durable hand-off. Confirmation is an audit
      // marker only; a transient DB failure must not terminalize or release a
      // run that may already be RUNNING in the queue worker.
      try {
        await confirmFormalRunEnqueued({ runId: run.runId });
      } catch (error) {
        logError('Formal queue enqueue confirmation failed; run remains claimable', error, {
          runId: run.runId,
          queueKind: run.queueKind,
        });
      }
    }),
  );
  return {
    claimed: runs.length,
    enqueued,
    enqueueFailed,
    skippedCoverageGate: false,
  };
}
