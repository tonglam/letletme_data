import { and, asc, eq, gt, inArray, sql } from 'drizzle-orm';

import {
  entryEventPickHeadsInCompetition,
  entryEventPicksInCompetition,
  playersInFpl,
} from '../db/schemas/index.schema';
import { getDb, type DbOrTransaction } from '../db/singleton';
import { toNullableDbChip } from '../domain/chips';
import { isCompleteEntryPicks, isEntryPicksPayloadForEvent } from '../domain/entry-picks';
import type { FplSeasonRef } from '../domain/fpl-season';
import { withEntrySeasonSyncTransaction } from './entry-event-transfers';
import type { RawFPLEntryEventPicksResponse } from '../types';
import { DatabaseError } from '../utils/errors';
import { logError, logInfo } from '../utils/logger';
import { contentHash } from '../utils/content-hash';

export type EventLiveManagerPickRow = {
  entryId: number;
  position: number;
  elementId: number;
  multiplier: number;
  isCaptain: boolean;
  isViceCaptain: boolean;
  transfers: number | null;
  transfersCost: number | null;
  sourceUpdatedAt: Date;
  elementType: number;
  /** Event-scoped team identity; null means the scorer must fail closed. */
  teamId: number | null;
  activeChip: string | null;
};

export type EntryLiveInputPickRow = {
  /** Set only when checking for orphan rows at a specific source boundary. */
  sourceAfterFence?: boolean;
  entryId: number;
  position: number;
  elementId: number;
  multiplier: number;
  isCaptain: boolean;
  isViceCaptain: boolean;
  activeChip: string | null;
  transfers: number | null;
  transfersCost: number | null;
};

export type EntryEventPicksPublicationMetadata = {
  readonly publicationId?: string;
  readonly generation?: number;
  readonly picksBaseRevision?: string;
  /** Complete V2 semantic input retained for lossless final recovery. */
  readonly inputPayload?: unknown;
  readonly contentUpdatedAt?: Date | string;
  /** Durable completion time for a Redis-first V2 checkpoint. */
  readonly checkpointedAt?: Date | string;
};

export type EntryEventPicksUpsertOptions = {
  /** Keep the deadline-time V2 input rows immutable during final result sync. */
  readonly preserveCheckpointedInput?: boolean;
};

export type EntryEventPickHeadMetadata = {
  readonly entryId: number;
  readonly publicationId: string;
  readonly generation: number;
  readonly picksBaseRevision: string;
  readonly contentSha256: string;
  /** Complete V2 semantic input retained for lossless final recovery. */
  readonly inputPayload: unknown | null;
  readonly rowCount: number;
  readonly sourceCheckedAt: Date;
  /** PostgreSQL source watermark with microsecond precision for final fences. */
  readonly sourceCheckedAtExact?: string;
  readonly contentUpdatedAt: Date;
  readonly checkpointedAt: Date;
  readonly state: string;
};

/**
 * The small durable identity projection used to reconcile Redis input
 * pointers without loading every retained JSON input payload.
 */
export type EntryEventPicksPublicationHeadMetadata = Readonly<{
  readonly entryId: number;
  readonly publicationId: string;
  readonly generation: number;
  readonly picksBaseRevision: string;
  readonly contentSha256: string;
  readonly sourceCheckedAt: Date;
  readonly checkpointedAt: Date;
  readonly rowCount: number;
  readonly state: string;
}>;

function normalizedPickContent(picks: RawFPLEntryEventPicksResponse) {
  return {
    picks: picks.picks
      .map((pick) => ({
        element: pick.element,
        position: pick.position,
        multiplier: pick.multiplier,
        isCaptain: pick.is_captain,
        isViceCaptain: pick.is_vice_captain,
      }))
      .sort((left, right) => left.position - right.position),
    chip: picks.active_chip ?? null,
    transferCount: picks.entry_history.event_transfers,
    transferCost: picks.entry_history.event_transfers_cost,
  };
}

function pickContentHash(picks: RawFPLEntryEventPicksResponse): string {
  return contentHash(normalizedPickContent(picks));
}

async function upsertEntryEventPickHead(
  db: DbOrTransaction,
  season: FplSeasonRef,
  entryId: number,
  eventId: number,
  picks: RawFPLEntryEventPicksResponse,
  syncedAt: Date,
  sourceCheckedAtExact: string | undefined,
  publication: EntryEventPicksPublicationMetadata | undefined,
  contentUpdatedAt: Date,
  existingHead:
    | Pick<
        EntryEventPickHeadMetadata,
        'publicationId' | 'generation' | 'picksBaseRevision' | 'contentSha256' | 'inputPayload'
      >
    | undefined,
): Promise<void> {
  const contentSha256 = pickContentHash(picks);
  const checkpointedAt = publication?.checkpointedAt
    ? publication.checkpointedAt instanceof Date
      ? publication.checkpointedAt
      : new Date(publication.checkpointedAt)
    : syncedAt;
  if (!Number.isFinite(checkpointedAt.getTime())) {
    throw new Error('A valid picks checkpoint timestamp is required');
  }
  const sourceCheckedAt = sourceCheckedAtExact
    ? sql`${sourceCheckedAtExact}::text::timestamptz`
    : syncedAt;
  const checkpointedAtValue = sourceCheckedAtExact
    ? sql`GREATEST(${checkpointedAt.toISOString()}::timestamptz, ${sourceCheckedAt})`
    : checkpointedAt;
  if (
    existingHead &&
    publication?.generation !== undefined &&
    publication.generation < existingHead.generation
  ) {
    throw new Error('A stale V2 entry picks publication cannot replace the durable head');
  }
  if (
    existingHead &&
    publication?.generation === existingHead.generation &&
    publication.publicationId !== undefined &&
    publication.publicationId !== existingHead.publicationId
  ) {
    throw new Error('A conflicting V2 entry picks publication cannot replace the durable head');
  }
  const fallbackPublicationId = contentHash({
    season: season.seasonCode,
    entryId,
    eventId,
    contentSha256,
  });
  const effectivePublicationId =
    publication?.publicationId ?? existingHead?.publicationId ?? fallbackPublicationId;
  const effectiveGeneration = publication?.generation ?? existingHead?.generation ?? 1;
  const effectivePicksBaseRevision =
    publication?.picksBaseRevision ?? existingHead?.picksBaseRevision ?? contentSha256;
  const contentChanged = existingHead !== undefined && existingHead.contentSha256 !== contentSha256;
  const effectiveInputPayload =
    publication?.inputPayload !== undefined
      ? publication.inputPayload
      : contentChanged
        ? null
        : (existingHead?.inputPayload ?? null);
  await db
    .insert(entryEventPickHeadsInCompetition)
    .values({
      seasonId: season.seasonId,
      entryId,
      eventId,
      publicationId: effectivePublicationId,
      generation: effectiveGeneration,
      picksBaseRevision: effectivePicksBaseRevision,
      contentSha256,
      inputPayload: effectiveInputPayload,
      rowCount: 15,
      sourceCheckedAt,
      contentUpdatedAt,
      checkpointedAt: checkpointedAtValue,
      state: 'COMPLETE',
    })
    .onConflictDoUpdate({
      target: [
        entryEventPickHeadsInCompetition.seasonId,
        entryEventPickHeadsInCompetition.entryId,
        entryEventPickHeadsInCompetition.eventId,
      ],
      set: {
        publicationId: effectivePublicationId,
        generation: effectiveGeneration,
        picksBaseRevision: effectivePicksBaseRevision,
        contentSha256,
        inputPayload: effectiveInputPayload,
        rowCount: 15,
        sourceCheckedAt,
        contentUpdatedAt,
        checkpointedAt: checkpointedAtValue,
        state: 'COMPLETE',
      },
    });
}

function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }
  return chunks;
}

export const createEntryEventPicksRepository = (dbInstance?: DbOrTransaction) => {
  const getDbInstance = async () => dbInstance ?? (await getDb());

  const findCompleteEntryIds = async (
    db: DbOrTransaction,
    season: FplSeasonRef,
    eventId: number,
    entryIds?: number[],
  ): Promise<number[]> => {
    const predicate = and(
      eq(entryEventPicksInCompetition.seasonId, season.seasonId),
      eq(entryEventPicksInCompetition.eventId, eventId),
      entryIds && entryIds.length > 0
        ? inArray(entryEventPicksInCompetition.entryId, entryIds)
        : undefined,
    );
    const rows = await db
      .select({ entryId: entryEventPicksInCompetition.entryId })
      .from(entryEventPicksInCompetition)
      .where(predicate)
      .groupBy(entryEventPicksInCompetition.entryId).having(sql`
        count(*) = 15
        AND min(${entryEventPicksInCompetition.position}) = 1
        AND max(${entryEventPicksInCompetition.position}) = 15
        AND count(*) FILTER (WHERE ${entryEventPicksInCompetition.isCaptain}) = 1
        AND count(*) FILTER (WHERE ${entryEventPicksInCompetition.isViceCaptain}) = 1
      `);
    return rows.map((row) => row.entryId);
  };

  const replaceScope = async (
    db: DbOrTransaction,
    season: FplSeasonRef,
    entryId: number,
    eventId: number,
    picks: RawFPLEntryEventPicksResponse,
    syncedAt: Date,
    sourceCheckedAtExact: string | undefined,
    publication?: EntryEventPicksPublicationMetadata,
    options?: EntryEventPicksUpsertOptions,
  ): Promise<boolean> => {
    const syncedAtDate = syncedAt;
    const sourceFence = sql`${sourceCheckedAtExact ?? syncedAtDate.toISOString()}::text::timestamptz`;
    const syncedAtValue = sourceCheckedAtExact ? sourceFence : syncedAtDate;
    // Every write caller holds the season/entry advisory and parent-row fence
    // from withEntrySeasonSyncTransaction. Child-row FOR UPDATE locks would
    // add one WAL record per pick/head row without improving serialization.
    const existing = await db
      .select({
        position: entryEventPicksInCompetition.position,
        elementId: entryEventPicksInCompetition.elementId,
        eventTeamId: entryEventPicksInCompetition.eventTeamId,
        multiplier: entryEventPicksInCompetition.multiplier,
        isCaptain: entryEventPicksInCompetition.isCaptain,
        isViceCaptain: entryEventPicksInCompetition.isViceCaptain,
        transfers: entryEventPicksInCompetition.transfers,
        activeChip: entryEventPicksInCompetition.activeChip,
        transfersCost: entryEventPicksInCompetition.transfersCost,
        sourceCreatedAt: entryEventPicksInCompetition.sourceCreatedAt,
        newer: sql<boolean>`${entryEventPicksInCompetition.sourceUpdatedAt} > ${sourceFence}`,
        equal: sql<boolean>`${entryEventPicksInCompetition.sourceUpdatedAt} = ${sourceFence}`,
      })
      .from(entryEventPicksInCompetition)
      .where(
        and(
          eq(entryEventPicksInCompetition.seasonId, season.seasonId),
          eq(entryEventPicksInCompetition.entryId, entryId),
          eq(entryEventPicksInCompetition.eventId, eventId),
        ),
      );

    const [existingHead] = await db
      .select({
        publicationId: entryEventPickHeadsInCompetition.publicationId,
        generation: entryEventPickHeadsInCompetition.generation,
        picksBaseRevision: entryEventPickHeadsInCompetition.picksBaseRevision,
        contentSha256: entryEventPickHeadsInCompetition.contentSha256,
        newer: sql<boolean>`${entryEventPickHeadsInCompetition.sourceCheckedAt} > ${sourceFence}`,
        equal: sql<boolean>`${entryEventPickHeadsInCompetition.sourceCheckedAt} = ${sourceFence}`,
        rowCount: entryEventPickHeadsInCompetition.rowCount,
        state: entryEventPickHeadsInCompetition.state,
        inputPayload: entryEventPickHeadsInCompetition.inputPayload,
      })
      .from(entryEventPickHeadsInCompetition)
      .where(
        and(
          eq(entryEventPickHeadsInCompetition.seasonId, season.seasonId),
          eq(entryEventPickHeadsInCompetition.entryId, entryId),
          eq(entryEventPickHeadsInCompetition.eventId, eventId),
        ),
      )
      .limit(1);

    const candidateContent = normalizedPickContent(picks);
    const candidateByPosition = new Map(
      candidateContent.picks.map((pick) => [pick.position, pick] as const),
    );
    const existingContentIsComplete =
      existing.length === 15 &&
      existing.every((row) => {
        const candidate = candidateByPosition.get(row.position);
        return (
          candidate !== undefined &&
          candidate.element === row.elementId &&
          candidate.multiplier === row.multiplier &&
          candidate.isCaptain === row.isCaptain &&
          candidate.isViceCaptain === row.isViceCaptain
        );
      });
    const existingChip = existing.find((row) => row.position === 1)?.activeChip ?? null;
    const existingTransfers = existing.find((row) => row.position === 1)?.transfers ?? null;
    const existingTransferCost = existing.find((row) => row.position === 1)?.transfersCost ?? null;
    const sameContent =
      existingContentIsComplete &&
      existingChip === candidateContent.chip &&
      existingTransfers === candidateContent.transferCount &&
      existingTransferCost === candidateContent.transferCost;

    // Compare at PostgreSQL precision under the existing season/entry lock.
    // Heartbeats advance the head independently of the fifteen content rows.
    if (existingHead?.newer || existing.some((row) => row.newer)) return false;
    if (!sameContent && (existingHead?.equal || existing.some((row) => row.equal))) return false;
    if (existingHead?.equal && existingHead.contentSha256 !== pickContentHash(picks)) return false;
    const storedInput = existingHead?.inputPayload;
    const candidateInput = publication?.inputPayload;
    const finalCandidate =
      candidateInput &&
      typeof candidateInput === 'object' &&
      'finalResult' in candidateInput &&
      candidateInput.finalResult != null;
    if (!finalCandidate && storedInput && typeof storedInput === 'object') {
      if ('finalResult' in storedInput && storedInput.finalResult != null) return false;
      if (
        existingHead?.equal &&
        candidateInput &&
        contentHash(storedInput) !== contentHash(candidateInput)
      )
        return false;
    }

    const storedRowsAreComplete =
      existing.length === 15 &&
      new Set(existing.map((row) => row.position)).size === 15 &&
      existing.every((row) => row.position >= 1 && row.position <= 15);
    const preserveCheckpointedInput =
      !sameContent &&
      publication === undefined &&
      options?.preserveCheckpointedInput === true &&
      existingHead?.state === 'COMPLETE' &&
      existingHead.rowCount === 15 &&
      storedRowsAreComplete;

    if (preserveCheckpointedInput) {
      // The finalized endpoint can legitimately change multipliers after
      // automatic substitutions.  Keep the deadline-time rows and head
      // together; entry_event_results stores the final adjusted picks.
      return false;
    }

    // A source heartbeat must not rewrite the 15 rows or move their content
    // timestamp.  It may still repair a missing V2 head left by an interrupted
    // Redis-first publication, so the head is checkpointed below without a
    // delete/insert cycle.
    if (sameContent) {
      // Tournament result refreshes carry no publication metadata. Once the
      // complete V2 head exists, the source snapshot is already durable and
      // immutable; rewriting its heartbeat on every five-minute replay only
      // produces WAL and hides the real publication cadence. A publication
      // supplied by the Redis checkpoint lane is different: it may be
      // repairing checkpointedAt or a missing head and must still be fenced.
      if (
        existingHead?.state === 'COMPLETE' &&
        existingHead.rowCount === 15 &&
        publication === undefined
      ) {
        return false;
      }
      const requestedContentUpdatedAt = publication?.contentUpdatedAt
        ? publication.contentUpdatedAt instanceof Date
          ? publication.contentUpdatedAt
          : new Date(publication.contentUpdatedAt)
        : syncedAt;
      if (!Number.isFinite(requestedContentUpdatedAt.getTime())) {
        throw new Error('A valid picks content timestamp is required');
      }
      await upsertEntryEventPickHead(
        db,
        season,
        entryId,
        eventId,
        picks,
        syncedAt,
        sourceCheckedAtExact,
        publication,
        requestedContentUpdatedAt,
        existingHead,
      );
      return false;
    }

    const sourceCreatedAt = existing.reduce<Date>(
      (earliest, row) => (row.sourceCreatedAt < earliest ? row.sourceCreatedAt : earliest),
      syncedAt,
    );
    // Preserve a null event-scoped team as an explicit unknown. Falling back
    // to the mutable current players.team_id on a retry could silently move a
    // historical pick to a post-deadline club after a transfer.
    const previouslyCapturedTeamByElement = new Map(
      existing.map((row) => [row.elementId, row.eventTeamId] as const),
    );
    const activeChip = toNullableDbChip(picks.active_chip);
    const playerTeams = await db
      .select({
        elementId: playersInFpl.elementId,
        teamId: playersInFpl.teamId,
      })
      .from(playersInFpl)
      .where(
        and(
          eq(playersInFpl.seasonId, season.seasonId),
          inArray(
            playersInFpl.elementId,
            picks.picks.map((pick) => pick.element),
          ),
        ),
      );
    const teamByElement = new Map(playerTeams.map((row) => [row.elementId, row.teamId]));
    const candidatePositions = new Set(picks.picks.map((pick) => pick.position));
    const candidateElementByPosition = new Map(
      picks.picks.map((pick) => [pick.position, pick.element] as const),
    );
    const stalePositions = existing
      .filter(
        (row) =>
          !candidatePositions.has(row.position) ||
          candidateElementByPosition.get(row.position) !== row.elementId,
      )
      .map((row) => row.position);
    if (stalePositions.length > 0) {
      await db
        .delete(entryEventPicksInCompetition)
        .where(
          and(
            eq(entryEventPicksInCompetition.seasonId, season.seasonId),
            eq(entryEventPicksInCompetition.entryId, entryId),
            eq(entryEventPicksInCompetition.eventId, eventId),
            inArray(entryEventPicksInCompetition.position, stalePositions),
          ),
        );
    }

    const rows = picks.picks.map((pick) => ({
      seasonId: season.seasonId,
      entryId,
      eventId,
      position: pick.position,
      elementId: pick.element,
      // Capture the deadline-time observation. A missing player row stays
      // NULL and is never replaced with a later mutable players.team_id.
      eventTeamId: previouslyCapturedTeamByElement.has(pick.element)
        ? (previouslyCapturedTeamByElement.get(pick.element) ?? null)
        : (teamByElement.get(pick.element) ?? null),
      multiplier: pick.multiplier,
      isCaptain: pick.is_captain,
      isViceCaptain: pick.is_vice_captain,
      activeChip: pick.position === 1 ? activeChip : null,
      transfers: pick.position === 1 ? picks.entry_history.event_transfers : null,
      transfersCost: pick.position === 1 ? picks.entry_history.event_transfers_cost : null,
      sourceCreatedAt,
      sourceUpdatedAt: syncedAtValue,
    }));
    await db
      .insert(entryEventPicksInCompetition)
      .values(rows)
      .onConflictDoUpdate({
        target: [
          entryEventPicksInCompetition.seasonId,
          entryEventPicksInCompetition.entryId,
          entryEventPicksInCompetition.eventId,
          entryEventPicksInCompetition.position,
        ],
        set: {
          elementId: sql`excluded.element_id`,
          eventTeamId: sql`excluded.event_team_id`,
          multiplier: sql`excluded.multiplier`,
          isCaptain: sql`excluded.is_captain`,
          isViceCaptain: sql`excluded.is_vice_captain`,
          activeChip: sql`excluded.active_chip`,
          transfers: sql`excluded.transfers`,
          transfersCost: sql`excluded.transfers_cost`,
          sourceCreatedAt: sql`excluded.source_created_at`,
          sourceUpdatedAt: sql`excluded.source_updated_at`,
        },
      });

    const contentUpdatedAt = publication?.contentUpdatedAt
      ? publication.contentUpdatedAt instanceof Date
        ? publication.contentUpdatedAt
        : new Date(publication.contentUpdatedAt)
      : syncedAt;
    if (!Number.isFinite(contentUpdatedAt.getTime())) {
      throw new Error('A valid picks content timestamp is required');
    }
    await upsertEntryEventPickHead(
      db,
      season,
      entryId,
      eventId,
      picks,
      syncedAt,
      sourceCheckedAtExact,
      publication,
      contentUpdatedAt,
      existingHead,
    );
    return true;
  };

  return {
    findScoringPicksByEventAndEntryIds: async (
      season: FplSeasonRef,
      eventId: number,
      entryIds: readonly number[],
    ): Promise<EventLiveManagerPickRow[]> => {
      if (entryIds.length === 0) return [];
      try {
        const db = await getDbInstance();
        const rows: EventLiveManagerPickRow[] = [];
        for (const chunk of chunkArray(Array.from(new Set(entryIds)), 1000)) {
          rows.push(
            ...(await db
              .select({
                entryId: entryEventPicksInCompetition.entryId,
                position: entryEventPicksInCompetition.position,
                elementId: entryEventPicksInCompetition.elementId,
                multiplier: entryEventPicksInCompetition.multiplier,
                isCaptain: entryEventPicksInCompetition.isCaptain,
                isViceCaptain: entryEventPicksInCompetition.isViceCaptain,
                transfers: entryEventPicksInCompetition.transfers,
                transfersCost: entryEventPicksInCompetition.transfersCost,
                sourceUpdatedAt: entryEventPicksInCompetition.sourceUpdatedAt,
                elementType: playersInFpl.elementType,
                teamId: sql<number | null>`COALESCE(
                  (
                    SELECT min(fixture_stat.team_id)
                    FROM fpl.player_fixture_stats fixture_stat
                    WHERE fixture_stat.season_id = ${entryEventPicksInCompetition.seasonId}
                      AND fixture_stat.event_id = ${entryEventPicksInCompetition.eventId}
                      AND fixture_stat.element_id = ${entryEventPicksInCompetition.elementId}
                    HAVING count(DISTINCT fixture_stat.team_id) = 1
                  ),
                  ${entryEventPicksInCompetition.eventTeamId}
                )`,
                activeChip: entryEventPicksInCompetition.activeChip,
              })
              .from(entryEventPicksInCompetition)
              .innerJoin(
                playersInFpl,
                and(
                  eq(playersInFpl.seasonId, entryEventPicksInCompetition.seasonId),
                  eq(playersInFpl.elementId, entryEventPicksInCompetition.elementId),
                ),
              )
              .where(
                and(
                  eq(entryEventPicksInCompetition.seasonId, season.seasonId),
                  eq(entryEventPicksInCompetition.eventId, eventId),
                  inArray(entryEventPicksInCompetition.entryId, chunk),
                ),
              )
              .orderBy(
                asc(entryEventPicksInCompetition.entryId),
                asc(entryEventPicksInCompetition.position),
              )),
          );
        }
        return rows;
      } catch (error) {
        logError('Failed to retrieve scoring picks by event and entries', error, {
          season: season.seasonCode,
          eventId,
          entries: entryIds.length,
        });
        throw new DatabaseError(
          'Failed to retrieve scoring picks by event and entries',
          'ENTRY_EVENT_PICKS_SCORING_FIND_ERROR',
          error instanceof Error ? error : undefined,
        );
      }
    },

    findLiveInputPickRowsByEventAndEntryIds: async (
      season: FplSeasonRef,
      eventId: number,
      entryIds: readonly number[],
      atOrAfter?: string,
    ): Promise<EntryLiveInputPickRow[]> => {
      if (entryIds.length === 0) return [];
      try {
        const db = await getDbInstance();
        const rows: EntryLiveInputPickRow[] = [];
        for (const chunk of chunkArray(Array.from(new Set(entryIds)), 1000)) {
          rows.push(
            ...(await db
              .select({
                entryId: entryEventPicksInCompetition.entryId,
                ...(atOrAfter
                  ? {
                      sourceAfterFence: sql<boolean>`${entryEventPicksInCompetition.sourceUpdatedAt} > ${atOrAfter}::text::timestamptz`,
                    }
                  : {}),
                position: entryEventPicksInCompetition.position,
                elementId: entryEventPicksInCompetition.elementId,
                multiplier: entryEventPicksInCompetition.multiplier,
                isCaptain: entryEventPicksInCompetition.isCaptain,
                isViceCaptain: entryEventPicksInCompetition.isViceCaptain,
                activeChip: entryEventPicksInCompetition.activeChip,
                transfers: entryEventPicksInCompetition.transfers,
                transfersCost: entryEventPicksInCompetition.transfersCost,
              })
              .from(entryEventPicksInCompetition)
              .where(
                and(
                  eq(entryEventPicksInCompetition.seasonId, season.seasonId),
                  eq(entryEventPicksInCompetition.eventId, eventId),
                  inArray(entryEventPicksInCompetition.entryId, chunk),
                  atOrAfter
                    ? sql`${entryEventPicksInCompetition.sourceUpdatedAt} >= ${atOrAfter}::text::timestamptz`
                    : undefined,
                ),
              )
              .orderBy(
                asc(entryEventPicksInCompetition.entryId),
                asc(entryEventPicksInCompetition.position),
              )),
          );
        }
        return rows;
      } catch (error) {
        logError('Failed to retrieve durable live input pick rows', error, {
          season: season.seasonCode,
          eventId,
          entries: entryIds.length,
        });
        throw new DatabaseError(
          'Failed to retrieve durable live input pick rows',
          'ENTRY_EVENT_PICKS_LIVE_INPUT_FIND_ERROR',
          error instanceof Error ? error : undefined,
        );
      }
    },

    findEntryIdsByEvent: async (
      season: FplSeasonRef,
      eventId: number,
      entryIds?: number[],
    ): Promise<number[]> => {
      try {
        const db = await getDbInstance();
        if (!entryIds || entryIds.length === 0) {
          return await findCompleteEntryIds(db, season, eventId);
        }

        const uniqueEntryIds = Array.from(new Set(entryIds));
        const results: number[] = [];
        for (const chunk of chunkArray(uniqueEntryIds, 1000)) {
          results.push(...(await findCompleteEntryIds(db, season, eventId, chunk)));
        }
        return results;
      } catch (error) {
        logError('Failed to retrieve entry ids by event', error, {
          season: season.seasonCode,
          eventId,
        });
        throw new DatabaseError(
          'Failed to retrieve entry ids by event',
          'ENTRY_EVENT_PICKS_FIND_ERROR',
          error instanceof Error ? error : undefined,
        );
      }
    },

    findHead: async (
      season: FplSeasonRef,
      entryId: number,
      eventId: number,
    ): Promise<EntryEventPickHeadMetadata | null> => {
      try {
        const db = await getDbInstance();
        const [row] = await db
          .select({
            publicationId: entryEventPickHeadsInCompetition.publicationId,
            generation: entryEventPickHeadsInCompetition.generation,
            picksBaseRevision: entryEventPickHeadsInCompetition.picksBaseRevision,
            contentSha256: entryEventPickHeadsInCompetition.contentSha256,
            inputPayload: entryEventPickHeadsInCompetition.inputPayload,
            rowCount: entryEventPickHeadsInCompetition.rowCount,
            sourceCheckedAt: entryEventPickHeadsInCompetition.sourceCheckedAt,
            sourceCheckedAtExact: sql<string>`to_char(
              ${entryEventPickHeadsInCompetition.sourceCheckedAt} AT TIME ZONE 'UTC',
              'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
            )`,
            contentUpdatedAt: entryEventPickHeadsInCompetition.contentUpdatedAt,
            checkpointedAt: entryEventPickHeadsInCompetition.checkpointedAt,
            state: entryEventPickHeadsInCompetition.state,
            entryId: entryEventPickHeadsInCompetition.entryId,
          })
          .from(entryEventPickHeadsInCompetition)
          .where(
            and(
              eq(entryEventPickHeadsInCompetition.seasonId, season.seasonId),
              eq(entryEventPickHeadsInCompetition.entryId, entryId),
              eq(entryEventPickHeadsInCompetition.eventId, eventId),
            ),
          )
          .limit(1);
        return row ?? null;
      } catch (error) {
        logError('Failed to retrieve entry event picks head', error, {
          season: season.seasonCode,
          entryId,
          eventId,
        });
        throw new DatabaseError(
          'Failed to retrieve entry event picks head',
          'ENTRY_EVENT_PICKS_HEAD_FIND_ERROR',
          error instanceof Error ? error : undefined,
        );
      }
    },

    findPublicationHeadsByEventAndEntryIds: async (
      season: FplSeasonRef,
      eventId: number,
      entryIds: readonly number[],
    ): Promise<EntryEventPicksPublicationHeadMetadata[]> => {
      if (entryIds.length === 0) return [];
      try {
        const db = await getDbInstance();
        const rows: EntryEventPicksPublicationHeadMetadata[] = [];
        for (const chunk of chunkArray(Array.from(new Set(entryIds)), 1000)) {
          rows.push(
            ...(await db
              .select({
                entryId: entryEventPickHeadsInCompetition.entryId,
                publicationId: entryEventPickHeadsInCompetition.publicationId,
                generation: entryEventPickHeadsInCompetition.generation,
                picksBaseRevision: entryEventPickHeadsInCompetition.picksBaseRevision,
                contentSha256: entryEventPickHeadsInCompetition.contentSha256,
                sourceCheckedAt: entryEventPickHeadsInCompetition.sourceCheckedAt,
                checkpointedAt: entryEventPickHeadsInCompetition.checkpointedAt,
                rowCount: entryEventPickHeadsInCompetition.rowCount,
                state: entryEventPickHeadsInCompetition.state,
              })
              .from(entryEventPickHeadsInCompetition)
              .where(
                and(
                  eq(entryEventPickHeadsInCompetition.seasonId, season.seasonId),
                  eq(entryEventPickHeadsInCompetition.eventId, eventId),
                  inArray(entryEventPickHeadsInCompetition.entryId, chunk),
                ),
              )),
          );
        }
        return rows;
      } catch (error) {
        logError('Failed to retrieve durable live input publication heads', error, {
          season: season.seasonCode,
          eventId,
          entries: entryIds.length,
        });
        throw new DatabaseError(
          'Failed to retrieve durable live input publication heads',
          'ENTRY_EVENT_PICKS_PUBLICATION_HEAD_FIND_ERROR',
          error instanceof Error ? error : undefined,
        );
      }
    },

    findHeadsByEventAndEntryIds: async (
      season: FplSeasonRef,
      eventId: number,
      entryIds: readonly number[],
    ): Promise<EntryEventPickHeadMetadata[]> => {
      if (entryIds.length === 0) return [];
      try {
        const db = await getDbInstance();
        const rows: EntryEventPickHeadMetadata[] = [];
        for (const chunk of chunkArray(Array.from(new Set(entryIds)), 1000)) {
          rows.push(
            ...(await db
              .select({
                publicationId: entryEventPickHeadsInCompetition.publicationId,
                generation: entryEventPickHeadsInCompetition.generation,
                picksBaseRevision: entryEventPickHeadsInCompetition.picksBaseRevision,
                contentSha256: entryEventPickHeadsInCompetition.contentSha256,
                inputPayload: entryEventPickHeadsInCompetition.inputPayload,
                rowCount: entryEventPickHeadsInCompetition.rowCount,
                sourceCheckedAt: entryEventPickHeadsInCompetition.sourceCheckedAt,
                sourceCheckedAtExact: sql<string>`to_char(
                  ${entryEventPickHeadsInCompetition.sourceCheckedAt} AT TIME ZONE 'UTC',
                  'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
                )`,
                contentUpdatedAt: entryEventPickHeadsInCompetition.contentUpdatedAt,
                checkpointedAt: entryEventPickHeadsInCompetition.checkpointedAt,
                state: entryEventPickHeadsInCompetition.state,
                entryId: entryEventPickHeadsInCompetition.entryId,
              })
              .from(entryEventPickHeadsInCompetition)
              .where(
                and(
                  eq(entryEventPickHeadsInCompetition.seasonId, season.seasonId),
                  eq(entryEventPickHeadsInCompetition.eventId, eventId),
                  inArray(entryEventPickHeadsInCompetition.entryId, chunk),
                ),
              )),
          );
        }
        return rows;
      } catch (error) {
        logError('Failed to retrieve durable live input heads', error, {
          season: season.seasonCode,
          eventId,
          entries: entryIds.length,
        });
        throw new DatabaseError(
          'Failed to retrieve durable live input heads',
          'ENTRY_EVENT_PICKS_LIVE_INPUT_HEAD_FIND_ERROR',
          error instanceof Error ? error : undefined,
        );
      }
    },

    /** Keyset page of all durable V2 heads for final retention validation. */
    listHeadsByEvent: async (
      season: FplSeasonRef,
      eventId: number,
      afterEntryId = 0,
      limit = 250,
    ): Promise<EntryEventPickHeadMetadata[]> => {
      if (
        !Number.isSafeInteger(eventId) ||
        eventId <= 0 ||
        !Number.isSafeInteger(afterEntryId) ||
        afterEntryId < 0 ||
        !Number.isSafeInteger(limit) ||
        limit <= 0 ||
        limit > 250
      ) {
        throw new DatabaseError(
          'Invalid durable live input head page',
          'ENTRY_EVENT_PICKS_HEAD_PAGE_INVALID',
        );
      }
      try {
        const db = await getDbInstance();
        return await db
          .select({
            publicationId: entryEventPickHeadsInCompetition.publicationId,
            generation: entryEventPickHeadsInCompetition.generation,
            picksBaseRevision: entryEventPickHeadsInCompetition.picksBaseRevision,
            contentSha256: entryEventPickHeadsInCompetition.contentSha256,
            inputPayload: entryEventPickHeadsInCompetition.inputPayload,
            rowCount: entryEventPickHeadsInCompetition.rowCount,
            sourceCheckedAt: entryEventPickHeadsInCompetition.sourceCheckedAt,
            sourceCheckedAtExact: sql<string>`to_char(
              ${entryEventPickHeadsInCompetition.sourceCheckedAt} AT TIME ZONE 'UTC',
              'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
            )`,
            contentUpdatedAt: entryEventPickHeadsInCompetition.contentUpdatedAt,
            checkpointedAt: entryEventPickHeadsInCompetition.checkpointedAt,
            state: entryEventPickHeadsInCompetition.state,
            entryId: entryEventPickHeadsInCompetition.entryId,
          })
          .from(entryEventPickHeadsInCompetition)
          .where(
            and(
              eq(entryEventPickHeadsInCompetition.seasonId, season.seasonId),
              eq(entryEventPickHeadsInCompetition.eventId, eventId),
              gt(entryEventPickHeadsInCompetition.entryId, afterEntryId),
            ),
          )
          .orderBy(asc(entryEventPickHeadsInCompetition.entryId))
          .limit(limit);
      } catch (error) {
        logError('Failed to page durable live input heads', error, {
          season: season.seasonCode,
          eventId,
          afterEntryId,
          limit,
        });
        throw new DatabaseError(
          'Failed to page durable live input heads',
          'ENTRY_EVENT_PICKS_HEAD_PAGE_ERROR',
          error instanceof Error ? error : undefined,
        );
      }
    },

    upsertFromPicks: async (
      season: FplSeasonRef,
      entryId: number,
      eventId: number,
      picks: RawFPLEntryEventPicksResponse,
      syncedAt: Date | string = new Date(),
      publication?: EntryEventPicksPublicationMetadata,
      options?: EntryEventPicksUpsertOptions,
    ): Promise<void> => {
      try {
        if (!isEntryPicksPayloadForEvent(picks, eventId)) {
          throw new Error(
            `Refusing entry picks for an unexpected event for entry ${entryId}, event ${eventId}`,
          );
        }
        if (!isCompleteEntryPicks(picks.picks)) {
          throw new Error(`Refusing incomplete entry picks for entry ${entryId}, event ${eventId}`);
        }

        const syncedAtDate = syncedAt instanceof Date ? syncedAt : new Date(syncedAt);
        if (!Number.isFinite(syncedAtDate.getTime())) {
          throw new Error('A valid picks source timestamp is required');
        }
        const sourceCheckedAtExact = typeof syncedAt === 'string' ? syncedAt : undefined;

        const changed = dbInstance
          ? await replaceScope(
              dbInstance,
              season,
              entryId,
              eventId,
              picks,
              syncedAtDate,
              sourceCheckedAtExact,
              publication,
              options,
            )
          : await withEntrySeasonSyncTransaction(season, entryId, (tx) =>
              replaceScope(
                tx,
                season,
                entryId,
                eventId,
                picks,
                syncedAtDate,
                sourceCheckedAtExact,
                publication,
                options,
              ),
            );
        logInfo(changed ? 'Replaced entry event picks' : 'Ignored stale entry event picks', {
          season: season.seasonCode,
          entryId,
          eventId,
        });
      } catch (error) {
        logError('Failed to upsert entry event picks', error, {
          season: season.seasonCode,
          entryId,
          eventId,
        });
        throw new DatabaseError(
          'Failed to upsert entry event picks',
          'ENTRY_EVENT_PICKS_UPSERT_ERROR',
          error instanceof Error ? error : undefined,
        );
      }
    },
  };
};

export const entryEventPicksRepository = createEntryEventPicksRepository();
