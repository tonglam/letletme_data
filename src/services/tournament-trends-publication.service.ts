import { createHash } from 'node:crypto';
import { withDatabaseTransaction } from '../db/singleton';
import type { FplSeasonRef } from '../domain/fpl-season';
import { logError, logInfo } from '../utils/logger';

type ScopeSnapshot = {
  entry_ids: number[];
  source_watermark: string;
  trend_rows: TrendRow[];
  expected_entries: number;
  complete_pick_entries: number;
  transfer_checkpoint_entries: number;
};

type TrendRow = {
  element_id: number;
  selected_count: number;
  effective_selection_count: number;
  captain_count: number;
  vice_captain_count: number;
  transfer_in_count: number | null;
  transfer_out_count: number | null;
  player_name: string;
  player_position: number;
  team_short_name: string;
};

const SCOPE_REVISION_CONSTRAINT = 'tournament_selection_stat_publications_scope_revision_unique';
const MAX_PUBLICATION_ATTEMPTS = 3;

export type TournamentTrendScopePublication = {
  tournamentId: number;
  eventId: number;
  publicationId: number | null;
  revision: number | null;
  state: 'READY' | 'COLLECTING' | 'FAILED' | 'REUSED';
  publicationState: 'READY' | 'COLLECTING';
  isActive: boolean;
  /** Database clock observed after this pass validated the source snapshot. */
  validatedAt: Date;
  ownershipState: string;
  transfersState: string;
  rows: number;
};

export function isRetryableTournamentTrendPublicationConflict(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current = error;
  for (let depth = 0; depth < 4 && current !== null && typeof current === 'object'; depth += 1) {
    if (seen.has(current)) break;
    seen.add(current);
    const record = current as {
      code?: unknown;
      constraint?: unknown;
      constraint_name?: unknown;
      cause?: unknown;
    };
    if (record.code === '40001') {
      return true;
    }
    if (
      record.code === '23505' &&
      String(record.constraint_name ?? record.constraint ?? '') === SCOPE_REVISION_CONSTRAINT
    ) {
      return true;
    }
    current = record.cause;
  }
  return false;
}

/**
 * Publish one exact tournament/event scope.  The publication is immutable;
 * only the small active pointer changes.  This keeps reads bounded and makes
 * retries idempotent without refreshing the legacy global materialized view.
 */
export async function publishTournamentTrendScope(
  season: FplSeasonRef,
  tournamentId: number,
  eventId: number,
): Promise<TournamentTrendScopePublication> {
  if (!Number.isInteger(tournamentId) || tournamentId <= 0) {
    throw new Error('tournamentId must be a positive integer');
  }
  if (!Number.isInteger(eventId) || eventId < 1 || eventId > 38) {
    throw new Error('eventId must be between 1 and 38');
  }

  // Audit, checksum and row aggregation must observe one source snapshot. The
  // advisory lock only serializes publishers; source writers do not take it.
  const publishOnce = (): Promise<TournamentTrendScopePublication> =>
    withDatabaseTransaction(
      async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`trends:${season.seasonId}:${tournamentId}:${eventId}`}, 0))`;

        const [scope] = await tx<ScopeSnapshot[]>`
          WITH eligible AS (
            SELECT roster.entry_id, entry.transfers_synced_through_event_id, entry.updated_at
            FROM competition.tournament_entries roster
            JOIN competition.entries entry
              ON entry.season_id = roster.season_id AND entry.entry_id = roster.entry_id
            WHERE roster.season_id = ${season.seasonId} AND roster.tournament_id = ${tournamentId}
              AND (entry.started_event IS NULL OR entry.started_event <= ${eventId})
          ), picks AS (
            SELECT pick.entry_id, pick.position, pick.element_id, pick.multiplier,
              pick.is_captain, pick.is_vice_captain, pick.source_updated_at
            FROM competition.entry_event_picks pick
            JOIN eligible USING (entry_id)
            WHERE pick.season_id = ${season.seasonId} AND pick.event_id = ${eventId}
          ), transfers AS (
            SELECT transfer.element_in_id, transfer.element_out_id, transfer.updated_at
            FROM competition.entry_event_transfers transfer
            JOIN eligible USING (entry_id)
            WHERE transfer.season_id = ${season.seasonId} AND transfer.event_id = ${eventId}
          ), complete AS (
            SELECT entry_id FROM picks GROUP BY entry_id
            HAVING count(*) = 15 AND min(position) = 1 AND max(position) = 15
              AND count(*) FILTER (WHERE is_captain) = 1
              AND count(*) FILTER (WHERE is_vice_captain) = 1
          ), audit AS (
            SELECT coalesce(array_agg(entry_id ORDER BY entry_id), '{}'::int[]) AS entry_ids,
              count(*)::int AS expected_entries,
              (SELECT count(*)::int FROM complete) AS complete_pick_entries,
              count(*) FILTER (WHERE transfers_synced_through_event_id >= ${eventId})::int AS transfer_checkpoint_entries,
              coalesce(greatest(max(updated_at), (SELECT max(source_updated_at) FROM picks),
                (SELECT max(updated_at) FROM transfers)), 'epoch'::timestamptz)::text AS source_watermark
            FROM eligible
          ), pick_totals AS (
            SELECT element_id, count(*)::int AS selected_count,
              sum(multiplier)::int AS effective_selection_count,
              count(*) FILTER (WHERE is_captain)::int AS captain_count,
              count(*) FILTER (WHERE is_vice_captain)::int AS vice_captain_count
            FROM picks GROUP BY element_id
          ), transfer_totals AS (
            SELECT element_id,
              count(*) FILTER (WHERE incoming)::int AS transfer_in_count,
              count(*) FILTER (WHERE NOT incoming)::int AS transfer_out_count
            FROM transfers
            CROSS JOIN LATERAL (VALUES (element_in_id, true), (element_out_id, false)) AS moves(element_id, incoming)
            WHERE element_id IS NOT NULL
            GROUP BY element_id
          ), trend_rows AS (
            SELECT totals.element_id,
              coalesce(selected_count, 0) AS selected_count,
              coalesce(effective_selection_count, 0) AS effective_selection_count,
              coalesce(captain_count, 0) AS captain_count,
              coalesce(vice_captain_count, 0) AS vice_captain_count,
              CASE WHEN transfer_checkpoint_entries = expected_entries THEN coalesce(transfer_in_count, 0) END AS transfer_in_count,
              CASE WHEN transfer_checkpoint_entries = expected_entries THEN coalesce(transfer_out_count, 0) END AS transfer_out_count,
              coalesce(nullif(concat_ws(' ', player.first_name, player.second_name), ''), player.web_name) AS player_name,
              player.element_type AS player_position, team.short_name AS team_short_name
            FROM (pick_totals FULL JOIN transfer_totals USING (element_id)) totals
            JOIN fpl.players player ON player.season_id = ${season.seasonId} AND player.element_id = totals.element_id
            JOIN fpl.teams team ON team.season_id = player.season_id AND team.team_id = player.team_id
            CROSS JOIN audit
            WHERE expected_entries > 0 AND complete_pick_entries = expected_entries
          )
          SELECT audit.*, coalesce((SELECT json_agg(r ORDER BY element_id) FROM trend_rows r), '[]'::json) AS trend_rows
          FROM audit
        `;
        const {
          expected_entries: expectedEntries,
          complete_pick_entries: completePickEntries,
          transfer_checkpoint_entries: transferCheckpointEntries,
          trend_rows: trendRows,
        } = scope;
        if (!Number.isFinite(Date.parse(scope.source_watermark))) {
          throw new Error('Tournament Trends source watermark is invalid');
        }
        const picksReady = expectedEntries > 0 && completePickEntries === expectedEntries;
        const transfersReady = expectedEntries > 0 && transferCheckpointEntries === expectedEntries;
        const publicationState = picksReady ? 'READY' : 'COLLECTING';
        const ownershipState = picksReady ? 'READY' : 'NOT_READY';
        const transfersState = transfersReady ? 'READY' : 'NOT_READY';

        // The sorted roster and the exact rows written below define this revision.
        // Observation times can advance without changing any published value.
        const checksum = createHash('sha256')
          .update(
            JSON.stringify({
              seasonId: season.seasonId,
              tournamentId,
              eventId,
              entryIds: scope.entry_ids,
              expectedEntries,
              completePickEntries,
              transferCheckpointEntries,
              publicationState,
              ownershipState,
              transfersState,
              trendRows,
            }),
          )
          .digest('hex');
        const validationRows = await tx<Array<{ validated_at: Date | string }>>`
      SELECT clock_timestamp() AS validated_at
    `;
        const validatedAt = new Date(validationRows[0].validated_at);
        if (!Number.isFinite(validatedAt.getTime())) {
          throw new Error('Tournament Trends validation clock is invalid');
        }

        const existing = await tx<
          Array<{
            publication_id: number;
            revision: number;
            publication_state: string;
            is_active: boolean;
          }>
        >`
      SELECT publication_id, revision, publication_state, is_active
      FROM reporting.tournament_selection_stat_publications
      WHERE season_id = ${season.seasonId}
        AND tournament_id = ${tournamentId}
        AND event_id = ${eventId}
        AND source_checksum = ${checksum}
        AND publication_state IN ('READY', 'COLLECTING')
      ORDER BY (publication_state = 'READY' AND is_active) DESC, revision DESC
      LIMIT 1
    `;
        if (
          (existing[0]?.publication_state === 'READY' && existing[0].is_active) ||
          existing[0]?.publication_state === 'COLLECTING'
        ) {
          return {
            tournamentId,
            eventId,
            publicationId: Number(existing[0].publication_id),
            revision: Number(existing[0].revision),
            state: 'REUSED',
            publicationState: existing[0].publication_state,
            isActive: existing[0].is_active,
            validatedAt,
            ownershipState,
            transfersState,
            rows: 0,
          };
        }

        const revisionRows = await tx<Array<{ revision: number }>>`
      SELECT COALESCE(max(revision), 0)::bigint + 1 AS revision
      FROM reporting.tournament_selection_stat_publications
      WHERE season_id = ${season.seasonId} AND tournament_id = ${tournamentId} AND event_id = ${eventId}
    `;
        const revision = Number(revisionRows[0]?.revision ?? 1);
        const publishedAt = picksReady ? validatedAt.toISOString() : null;
        const inserted = await tx<Array<{ publication_id: number }>>`
      INSERT INTO reporting.tournament_selection_stat_publications (
        season_id, tournament_id, event_id, revision, publication_state, is_active,
        source_watermark, source_checksum, expected_entries, complete_pick_entries,
        transfer_checkpoint_entries, ownership_state, captaincy_state,
        vice_captaincy_state, transfers_state, published_at
      ) VALUES (
        ${season.seasonId}, ${tournamentId}, ${eventId}, ${revision}, ${publicationState}, false,
        ${scope.source_watermark}::text::timestamptz, ${checksum}, ${expectedEntries}, ${completePickEntries},
        ${transferCheckpointEntries}, ${ownershipState}, ${ownershipState},
        ${ownershipState}, ${transfersState}, ${publishedAt}::timestamptz
      ) RETURNING publication_id
    `;
        const publicationId = Number(inserted[0].publication_id);
        let rows = 0;
        if (picksReady) {
          const insertedRows = await tx`
          INSERT INTO reporting.tournament_selection_stat_rows (
            publication_id, element_id, selected_count, effective_selection_count,
            captain_count, vice_captain_count, transfer_in_count, transfer_out_count,
            player_name, player_position, team_short_name
          )
          SELECT ${publicationId}, element_id, selected_count, effective_selection_count,
            captain_count, vice_captain_count, transfer_in_count, transfer_out_count,
            player_name, player_position, team_short_name
          FROM jsonb_to_recordset(${JSON.stringify(trendRows)}::text::jsonb) AS details (
            element_id integer, selected_count integer, effective_selection_count integer,
            captain_count integer, vice_captain_count integer,
            transfer_in_count integer, transfer_out_count integer,
            player_name text, player_position integer, team_short_name text
          )
        `;
          rows = insertedRows.count;
          if (rows !== trendRows.length) {
            throw new Error('Tournament Trends detail row count mismatch');
          }
          await tx`
        UPDATE reporting.tournament_selection_stat_publications
        SET is_active = false
        WHERE season_id = ${season.seasonId} AND tournament_id = ${tournamentId} AND event_id = ${eventId}
          AND is_active
      `;
          await tx`
        UPDATE reporting.tournament_selection_stat_publications
        SET is_active = true
        WHERE publication_id = ${publicationId}
      `;
        }

        logInfo('Published tournament trends scope', {
          season: season.seasonCode,
          tournamentId,
          eventId,
          publicationId,
          revision,
          publicationState,
          rows,
          transfersState,
        });
        return {
          tournamentId,
          eventId,
          publicationId,
          revision,
          state: publicationState,
          publicationState,
          isActive: picksReady,
          validatedAt,
          ownershipState,
          transfersState,
          rows,
        };
      },
      { isolationLevel: 'repeatable read' },
    );

  let lastError: unknown;
  for (let attempt = 1; attempt <= MAX_PUBLICATION_ATTEMPTS; attempt += 1) {
    try {
      return await publishOnce();
    } catch (error) {
      lastError = error;
      if (
        !isRetryableTournamentTrendPublicationConflict(error) ||
        attempt === MAX_PUBLICATION_ATTEMPTS
      ) {
        throw error;
      }
      // A waiter can acquire the advisory lock with a snapshot fixed before the
      // previous publisher committed. Retry the whole transaction so the next
      // lock acquisition and publication read use a fresh snapshot.
      logInfo('Retrying tournament trends publication after concurrent write', {
        season: season.seasonCode,
        tournamentId,
        eventId,
        attempt,
      });
    }
  }
  throw lastError;
}

export async function publishTournamentTrendScopes(
  season: FplSeasonRef,
  eventId: number,
  tournamentIds: readonly number[],
): Promise<{
  succeeded: number;
  failed: number;
  results: Awaited<ReturnType<typeof publishTournamentTrendScope>>[];
}> {
  const results: Awaited<ReturnType<typeof publishTournamentTrendScope>>[] = [];
  let failed = 0;
  for (const tournamentId of [...new Set(tournamentIds)].filter(
    (id) => Number.isInteger(id) && id > 0,
  )) {
    try {
      results.push(await publishTournamentTrendScope(season, tournamentId, eventId));
    } catch (error) {
      failed += 1;
      logError('Tournament trends scope publication failed', error, {
        season: season.seasonCode,
        tournamentId,
        eventId,
      });
    }
  }
  return { succeeded: results.length, failed, results };
}
