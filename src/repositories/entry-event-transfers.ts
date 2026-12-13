import type postgres from 'postgres';
import { withPostgresQueryTimeout } from '../db/postgres-query-timeout';
import { TimeoutError, withTimeout } from '../utils/async';
import { and, eq, inArray, sql } from 'drizzle-orm';

import {
  entriesInCompetition,
  entryEventTransfersInCompetition,
  type DbEntryEventTransfer,
  type DbEntryEventTransferInsert,
} from '../db/schemas/index.schema';
import { getDb, type DbOrTransaction, type TransactionHandle } from '../db/singleton';
import type { FplSeasonRef } from '../domain/fpl-season';
import type { RawFPLEntryTransfersResponse } from '../types';
import { DatabaseError } from '../utils/errors';
import { logError, logInfo } from '../utils/logger';

export const ENTRY_SEASON_SYNC_LOCK_NAMESPACE = 1_102_204_716;

function transferSignature(transfer: {
  eventId: number;
  elementInId: number | null;
  elementOutId: number | null;
  transferTime: Date;
}): string {
  return [
    transfer.eventId,
    transfer.elementInId ?? '',
    transfer.elementOutId ?? '',
    transfer.transferTime.toISOString(),
  ].join(':');
}

function mapTransfer(
  row: typeof entryEventTransfersInCompetition.$inferSelect,
): DbEntryEventTransfer {
  return { ...row, id: row.transferId };
}

/**
 * Compare the canonical transfer payload while ignoring identity/audit
 * columns. A complete provider history can be replayed many times; deleting
 * and reinserting an identical set only burns WAL and index pages.
 */
export function transferRowsMatch(
  existing: readonly DbEntryEventTransfer[],
  candidate: readonly DbEntryEventTransferInsert[],
): boolean {
  if (existing.length !== candidate.length) return false;
  const existingBySignature = new Map<string, DbEntryEventTransfer[]>();
  for (const row of existing) {
    const signature = transferSignature(row);
    const rows = existingBySignature.get(signature);
    if (rows) {
      rows.push(row);
    } else {
      existingBySignature.set(signature, [row]);
    }
  }
  return candidate.every((row) => {
    const signature = transferSignature({
      eventId: row.eventId,
      elementInId: row.elementInId ?? null,
      elementOutId: row.elementOutId ?? null,
      transferTime: row.transferTime as Date,
    });
    const matchingRows = existingBySignature.get(signature);
    const matchingIndex = matchingRows?.findIndex(
      (previous) =>
        previous.elementInCost === row.elementInCost &&
        previous.elementInPoints === row.elementInPoints &&
        previous.elementInPlayed === row.elementInPlayed &&
        previous.elementOutCost === row.elementOutCost &&
        previous.elementOutPoints === row.elementOutPoints,
    );
    if (matchingRows === undefined || matchingIndex === undefined || matchingIndex < 0) {
      return false;
    }
    matchingRows.splice(matchingIndex, 1);
    return true;
  });
}

export async function acquireEntrySeasonWriteFence(
  tx: TransactionHandle,
  season: FplSeasonRef,
  entryIds: readonly number[],
): Promise<void> {
  const uniqueEntryIds = [...new Set(entryIds)].sort((left, right) => left - right);
  for (const entryId of uniqueEntryIds) {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(
        ${ENTRY_SEASON_SYNC_LOCK_NAMESPACE},
        hashint8((${season.seasonId}::bigint << 32) + ${entryId}::bigint)
      )`,
    );
  }
}

async function lockEntry(
  tx: TransactionHandle,
  season: FplSeasonRef,
  entryId: number,
): Promise<void> {
  await acquireEntrySeasonWriteFence(tx, season, [entryId]);
  const rows = await tx
    .select({ entryId: entriesInCompetition.entryId })
    .from(entriesInCompetition)
    .where(
      and(
        eq(entriesInCompetition.seasonId, season.seasonId),
        eq(entriesInCompetition.entryId, entryId),
      ),
    )
    .for('update');
  if (rows.length !== 1) {
    throw new Error(`Entry ${entryId} is not persisted for explicit season ${season.seasonCode}`);
  }
}

// Reuse the acquisition gate for a client/policy so repeated deadlines cannot
// accumulate abandoned BEGIN requests behind an occupied single-connection pool.
const persistenceClients = new WeakMap<
  object,
  Map<number, postgres.Sql | postgres.TransactionSql>
>();

export async function withEntrySeasonSyncTransaction<T>(
  season: FplSeasonRef,
  entryId: number,
  operation: (tx: TransactionHandle) => Promise<T>,
  options?: { timeoutMs: number },
): Promise<T> {
  const deadlineAt = options ? Date.now() + options.timeoutMs : undefined;
  const assertDeadline = () => {
    if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
      throw new TimeoutError('Entry persistence deadline exceeded');
    }
  };
  // Initialization is shared and read-only. A timed-out caller must not proceed
  // to transaction acquisition when that initialization eventually completes.
  let db = options
    ? await withTimeout(
        getDb(),
        options.timeoutMs,
        'Entry database initialization exceeded its persistence deadline',
      )
    : await getDb();
  assertDeadline();
  if (options) {
    const session = (
      db as unknown as { session: { client: postgres.Sql | postgres.TransactionSql } }
    ).session;
    let policies = persistenceClients.get(session.client);
    if (!policies) {
      policies = new Map();
      persistenceClients.set(session.client, policies);
    }
    let boundedClient = policies.get(options.timeoutMs);
    if (!boundedClient) {
      const rootClient = session.client as postgres.Sql;
      const capacity = typeof rootClient.begin === 'function' ? rootClient.options.max : 1;
      boundedClient = withPostgresQueryTimeout(
        session.client,
        options.timeoutMs,
        undefined,
        capacity,
      );
      policies.set(options.timeoutMs, boundedClient);
    }
    // Clone only the handle/session shell; never replace the shared database
    // client's policy. Drizzle's root transaction and nested savepoint methods
    // both acquire through this session client, before invoking our callback.
    const boundedSession = Object.create(session) as typeof session;
    boundedSession.client = withPostgresQueryTimeout(boundedClient, options.timeoutMs, deadlineAt);
    const boundedDb = Object.create(db) as typeof db & { session: typeof session };
    boundedDb.session = boundedSession;
    db = boundedDb;
  }
  return db.transaction(async (tx) => {
    // The session belongs only to this transaction/savepoint. Its children
    // inherit the bounded client; the enclosing transaction keeps its policy.
    assertDeadline();
    await lockEntry(tx, season, entryId);
    const result = await operation(tx);
    assertDeadline();
    return result;
  });
}

export function buildTransferReplacementRows({
  season,
  entryId,
  eventId,
  transfers,
  existing,
  pointsByElement,
  elementInPlayed,
  defaultPoints = null,
}: {
  season: FplSeasonRef;
  entryId: number;
  eventId: number;
  transfers: RawFPLEntryTransfersResponse;
  existing: readonly DbEntryEventTransfer[];
  pointsByElement?: Map<number, number>;
  elementInPlayed?: boolean | null;
  defaultPoints?: number | null;
}): DbEntryEventTransferInsert[] {
  const existingBySignature = new Map(existing.map((row) => [transferSignature(row), row]));

  return transfers
    .map((transfer): DbEntryEventTransferInsert => {
      const transferTime = new Date(transfer.time);
      if (!Number.isFinite(transferTime.getTime())) {
        throw new Error(`Invalid transfer timestamp for entry ${entryId}`);
      }
      const previous = existingBySignature.get(
        transferSignature({
          eventId: transfer.event,
          elementInId: transfer.element_in,
          elementOutId: transfer.element_out,
          transferTime,
        }),
      );
      const isTargetEvent = transfer.event === eventId;

      return {
        seasonId: season.seasonId,
        entryId,
        eventId: transfer.event,
        elementInId: transfer.element_in,
        elementInCost: transfer.element_in_cost ?? null,
        elementInPoints:
          (isTargetEvent ? pointsByElement?.get(transfer.element_in) : undefined) ??
          transfer.element_in_points ??
          previous?.elementInPoints ??
          defaultPoints,
        elementInPlayed:
          (isTargetEvent ? elementInPlayed : undefined) ?? previous?.elementInPlayed ?? null,
        elementOutId: transfer.element_out,
        elementOutCost: transfer.element_out_cost ?? null,
        elementOutPoints:
          (isTargetEvent ? pointsByElement?.get(transfer.element_out) : undefined) ??
          transfer.element_out_points ??
          previous?.elementOutPoints ??
          defaultPoints,
        transferTime,
      };
    })
    .sort((left, right) => {
      const timeDifference =
        (left.transferTime as Date).getTime() - (right.transferTime as Date).getTime();
      if (timeDifference !== 0) return timeDifference;
      return left.eventId - right.eventId;
    });
}

export const createEntryEventTransfersRepository = (dbInstance?: DbOrTransaction) => {
  const getDbInstance = async () => dbInstance ?? (await getDb());

  return {
    findEntryIdsNeedingSync: async (
      season: FplSeasonRef,
      entryIds: number[],
      targetEventId: number,
    ): Promise<number[]> => {
      if (entryIds.length === 0) return [];

      try {
        const db = await getDbInstance();
        const uniqueEntryIds = Array.from(new Set(entryIds));
        const results: number[] = [];
        for (let index = 0; index < uniqueEntryIds.length; index += 1000) {
          const chunk = uniqueEntryIds.slice(index, index + 1000);
          const rows = await db
            .select({
              entryId: entriesInCompetition.entryId,
              syncedThroughEventId: entriesInCompetition.transfersSyncedThroughEventId,
            })
            .from(entriesInCompetition)
            .where(
              and(
                eq(entriesInCompetition.seasonId, season.seasonId),
                inArray(entriesInCompetition.entryId, chunk),
              ),
            );
          const checkpoints = new Map(
            rows.map((row) => [row.entryId, row.syncedThroughEventId] as const),
          );
          results.push(
            ...chunk.filter((entryId) => {
              const checkpoint = checkpoints.get(entryId);
              return checkpoint === undefined || checkpoint === null || checkpoint < targetEventId;
            }),
          );
        }
        return results;
      } catch (error) {
        logError('Failed to find entry transfer sync gaps', error, {
          season: season.seasonCode,
          count: entryIds.length,
          targetEventId,
        });
        throw new DatabaseError(
          'Failed to find entry transfer sync gaps',
          'ENTRY_EVENT_TRANSFERS_SYNC_GAPS_ERROR',
          error instanceof Error ? error : undefined,
        );
      }
    },

    findEntryIdsNeedingSourceRefresh: async (
      season: FplSeasonRef,
      entryIds: number[],
      freshAfter: string | Date,
    ): Promise<number[]> => {
      if (entryIds.length === 0) return [];

      const exactFreshAfter = freshAfter instanceof Date ? freshAfter.toISOString() : freshAfter;
      const freshnessCutoff = freshAfter instanceof Date ? freshAfter : new Date(freshAfter);
      if (!Number.isFinite(freshnessCutoff.getTime())) {
        throw new Error('A valid entry transfer freshness cutoff is required');
      }

      try {
        const db = await getDbInstance();
        const uniqueEntryIds = Array.from(new Set(entryIds));
        const results: number[] = [];
        for (let index = 0; index < uniqueEntryIds.length; index += 1000) {
          const chunk = uniqueEntryIds.slice(index, index + 1000);
          const rows = await db
            .select({
              entryId: entriesInCompetition.entryId,
              sourceIsFresh: sql<boolean>`${entriesInCompetition.transfersSourceCheckedAt} >=
                ${exactFreshAfter}::text::timestamptz`,
            })
            .from(entriesInCompetition)
            .where(
              and(
                eq(entriesInCompetition.seasonId, season.seasonId),
                inArray(entriesInCompetition.entryId, chunk),
              ),
            );
          const sourceCheckpoints = new Map(rows.map((row) => [row.entryId, row.sourceIsFresh]));
          results.push(...chunk.filter((entryId) => sourceCheckpoints.get(entryId) !== true));
        }
        return results;
      } catch (error) {
        logError('Failed to find stale entry transfer sources', error, {
          season: season.seasonCode,
          count: entryIds.length,
          freshAfter: freshnessCutoff.toISOString(),
        });
        throw new DatabaseError(
          'Failed to find stale entry transfer sources',
          'ENTRY_EVENT_TRANSFERS_SOURCE_FRESHNESS_ERROR',
          error instanceof Error ? error : undefined,
        );
      }
    },

    replaceForEvent: async (
      season: FplSeasonRef,
      entryId: number,
      eventId: number,
      transfers: RawFPLEntryTransfersResponse,
      pointsByElement?: Map<number, number>,
      options?: {
        elementInPlayed?: boolean | null;
        defaultPoints?: number | null;
        checkpointThroughEventId?: number;
        sourceCheckedAt: string | Date;
        persistEventData?: (tx: TransactionHandle) => Promise<void>;
      },
    ): Promise<boolean> => {
      try {
        const db = await getDbInstance();
        const checkpointThroughEventId = options?.checkpointThroughEventId ?? eventId;
        if (
          !Number.isInteger(checkpointThroughEventId) ||
          checkpointThroughEventId < 0 ||
          checkpointThroughEventId > eventId
        ) {
          throw new Error('Transfer checkpoint event must be between zero and the synced event');
        }
        const source = options?.sourceCheckedAt;
        if (!source || !Number.isFinite(new Date(source).getTime())) {
          throw new Error('A valid transfer source checkpoint is required');
        }
        // Bind text so postgres.js cannot round timestamptz parameters through JS Date.
        const sourceCheckedAt = source instanceof Date ? source.toISOString() : source;
        const checkpoint = sql`${sourceCheckedAt}::text::timestamptz`;

        const accepted = await db.transaction(async (tx) => {
          await lockEntry(tx, season, entryId);
          const [sourceOrder] = await tx
            .select({
              alreadyChecked: sql<
                boolean | null
              >`${entriesInCompetition.transfersSourceCheckedAt} >= ${checkpoint}`,
            })
            .from(entriesInCompetition)
            .where(
              and(
                eq(entriesInCompetition.seasonId, season.seasonId),
                eq(entriesInCompetition.entryId, entryId),
              ),
            );
          if (sourceOrder?.alreadyChecked) {
            logInfo('Rejected stale entry transfer history replacement', {
              season: season.seasonCode,
              entryId,
              eventId,
              sourceCheckedAt,
            });
            return false;
          }

          await options?.persistEventData?.(tx);
          const transferScope = and(
            eq(entryEventTransfersInCompetition.seasonId, season.seasonId),
            eq(entryEventTransfersInCompetition.entryId, entryId),
          );
          const existingRows = await tx
            .select()
            .from(entryEventTransfersInCompetition)
            .where(transferScope);
          const existing = existingRows.map(mapTransfer);
          const rows = buildTransferReplacementRows({
            season,
            entryId,
            eventId,
            transfers,
            existing,
            pointsByElement,
            elementInPlayed: options?.elementInPlayed,
            defaultPoints: options?.defaultPoints ?? null,
          });
          // The provider supplies the full history. A correction or removal may
          // affect any gameweek, but keep untouched weeks and their row IDs.
          const previous = Map.groupBy(existing, (row) => row.eventId);
          const incoming = Map.groupBy(rows, (row) => row.eventId);
          const changed = new Set([...previous.keys(), ...incoming.keys()]);
          for (const week of changed) {
            if (transferRowsMatch(previous.get(week) ?? [], incoming.get(week) ?? [])) {
              changed.delete(week);
            }
          }
          if (changed.size > 0) {
            const changedScope = and(
              transferScope,
              inArray(entryEventTransfersInCompetition.eventId, [...changed]),
            );
            if ([...changed].some((week) => previous.has(week))) {
              await tx.delete(entryEventTransfersInCompetition).where(changedScope);
            }
            const replacement = rows.filter((row) => changed.has(row.eventId));
            if (replacement.length > 0) {
              await tx.insert(entryEventTransfersInCompetition).values(replacement);
            }

            const persisted = await tx
              .select()
              .from(entryEventTransfersInCompetition)
              .where(changedScope);
            if (!transferRowsMatch(persisted.map(mapTransfer), replacement)) {
              throw new Error('Transfer history failed canonical replacement verification');
            }
          }

          await tx
            .update(entriesInCompetition)
            .set({
              transfersSyncedThroughEventId: sql`GREATEST(
                  COALESCE(${entriesInCompetition.transfersSyncedThroughEventId}, 0),
                  ${checkpointThroughEventId}
                )`,
              transfersSourceCheckedAt: checkpoint,
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(entriesInCompetition.seasonId, season.seasonId),
                eq(entriesInCompetition.entryId, entryId),
              ),
            );
          return true;
        });

        logInfo('Replaced entry event transfers', {
          season: season.seasonCode,
          entryId,
          eventId,
          accepted,
        });
        return accepted;
      } catch (error) {
        logError('Failed to upsert entry event transfers', error, {
          season: season.seasonCode,
          entryId,
          eventId,
        });
        throw new DatabaseError(
          'Failed to upsert entry event transfers',
          'ENTRY_EVENT_TRANSFERS_UPSERT_ERROR',
          error instanceof Error ? error : undefined,
        );
      }
    },

    findByEventAndEntryIds: async (
      season: FplSeasonRef,
      eventId: number,
      entryIds: number[],
    ): Promise<DbEntryEventTransfer[]> => {
      if (entryIds.length === 0) return [];

      try {
        const db = await getDbInstance();
        const uniqueEntryIds = Array.from(new Set(entryIds));
        const results: DbEntryEventTransfer[] = [];
        for (let index = 0; index < uniqueEntryIds.length; index += 1000) {
          const chunk = uniqueEntryIds.slice(index, index + 1000);
          const rows = await db
            .select()
            .from(entryEventTransfersInCompetition)
            .where(
              and(
                eq(entryEventTransfersInCompetition.seasonId, season.seasonId),
                eq(entryEventTransfersInCompetition.eventId, eventId),
                inArray(entryEventTransfersInCompetition.entryId, chunk),
              ),
            );
          results.push(...rows.map(mapTransfer));
        }
        return results;
      } catch (error) {
        logError('Failed to retrieve entry event transfers', error, {
          season: season.seasonCode,
          eventId,
        });
        throw new DatabaseError(
          'Failed to retrieve entry event transfers',
          'ENTRY_EVENT_TRANSFERS_FIND_ERROR',
          error instanceof Error ? error : undefined,
        );
      }
    },

    updateBatchById: async (
      season: FplSeasonRef,
      updates: Array<{
        id: number;
        entryId?: number;
        elementInPoints: number | null;
        elementOutPoints: number | null;
        elementInPlayed: boolean | null;
      }>,
    ): Promise<number> => {
      if (updates.length === 0) return 0;

      try {
        const db = await getDbInstance();
        const payload = JSON.stringify(
          updates.map((update) => ({
            id: update.id,
            in_points: update.elementInPoints,
            out_points: update.elementOutPoints,
            in_played_flag: update.elementInPlayed === null ? null : update.elementInPlayed ? 1 : 0,
          })),
        );

        const updatedCount = await db.transaction(async (tx) => {
          const entryIds = updates
            .map((update) => update.entryId)
            .filter((entryId): entryId is number => entryId !== undefined);
          if (entryIds.length > 0) {
            await acquireEntrySeasonWriteFence(tx, season, entryIds);
          }
          const expectedIds = [...new Set(updates.map((update) => update.id))];
          const lockedRows = await tx
            .select({ transferId: entryEventTransfersInCompetition.transferId })
            .from(entryEventTransfersInCompetition)
            .where(
              and(
                eq(entryEventTransfersInCompetition.seasonId, season.seasonId),
                inArray(entryEventTransfersInCompetition.transferId, expectedIds),
              ),
            )
            .for('update');
          if (lockedRows.length !== expectedIds.length) {
            throw new Error('Entry event transfer rows changed while waiting for the write fence');
          }

          const updatedRows = (await tx.execute(sql`
            UPDATE ${entryEventTransfersInCompetition} AS transfer
            SET element_in_points = data.in_points,
                element_out_points = data.out_points,
                element_in_played = CASE
                  WHEN data.in_played_flag IS NULL THEN NULL
                  ELSE data.in_played_flag = 1
                END,
                updated_at = clock_timestamp()
            FROM (
              SELECT data.id, data.in_points, data.out_points, data.in_played_flag
              FROM jsonb_to_recordset(${payload}::jsonb) AS data(
                id int,
                in_points int,
                out_points int,
                in_played_flag int
              )
            ) AS data
            WHERE transfer.season_id = ${season.seasonId}
              AND transfer.transfer_id = data.id
            RETURNING transfer.transfer_id
          `)) as unknown as Array<{ transferId: number }>;
          if (updatedRows.length !== expectedIds.length) {
            throw new Error('Entry event transfer update lost canonical rows');
          }
          return updatedRows.length;
        });

        logInfo('Updated entry event transfers', {
          season: season.seasonCode,
          count: updates.length,
        });
        return updatedCount;
      } catch (error) {
        logError('Failed to update entry event transfers', error, {
          season: season.seasonCode,
          count: updates.length,
        });
        throw new DatabaseError(
          'Failed to update entry event transfers',
          'ENTRY_EVENT_TRANSFERS_UPDATE_ERROR',
          error instanceof Error ? error : undefined,
        );
      }
    },
  };
};

export const entryEventTransfersRepository = createEntryEventTransfersRepository();
