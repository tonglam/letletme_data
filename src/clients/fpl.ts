import { z } from 'zod';

import { FPLClientError } from '../utils/errors';
import { withTimeout } from '../utils/async';
import {
  beginFplLogicalRequest,
  classifyFplRequestError,
  classifyFplResponseStatus,
} from '../utils/fpl-request-metrics';
import { logDebug } from '../utils/logger';
import { parseStrictIntegerEnvValue } from '../utils/config';
import {
  acquireFplRequest,
  reportFplResponse,
  type FplRequestPriority,
} from '../utils/fpl-admission';
import { getJobLogContext } from '../utils/job-log-context';

const REQUEST_TIMEOUT_MS = 10_000;
/** Wall-clock budget for one logical request including retries/backoff. */
const REQUEST_DEADLINE_MS = 40_000;
const MAX_RETRIES = 3;
const RETRY_BASE_DELAY_MS = 500;
const RETRY_MAX_DELAY_MS = 5_000;
const USER_AGENT = 'letletme-data/1.0.0 (+https://github.com/tonglam/letletme_data)';

// Env overrides are parsed through the same strict configuration rules as the
// long-lived runtimes.  Test-only sub-second values remain available so the
// resilience suite can exercise timeout/retry branches without real waits.
function getEnvMs(name: string, fallback: number): number {
  const isRetry = name.includes('RETRY');
  const isTest = process.env.NODE_ENV === 'test';
  return parseStrictIntegerEnvValue(
    process.env[name],
    fallback,
    isRetry || isTest ? 0 : 1_000,
    isRetry ? 5 * 60_000 : 2 * 60 * 60_000,
    name,
  );
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

function parseRetryAfterMs(header: string | null): number | null {
  if (!header) {
    return null;
  }
  const cap = getEnvMs('FPL_RETRY_MAX_DELAY_MS', RETRY_MAX_DELAY_MS);
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) {
    // Capped so a multi-minute Retry-After cannot park a worker for hours.
    return Math.min(seconds * 1000, cap);
  }
  const dateMs = Date.parse(header);
  if (!Number.isNaN(dateMs)) {
    return Math.min(Math.max(dateMs - Date.now(), 0), cap);
  }
  return null;
}

function computeBackoffMs(attempt: number): number {
  const base = getEnvMs('FPL_RETRY_BASE_DELAY_MS', RETRY_BASE_DELAY_MS);
  const cap = getEnvMs('FPL_RETRY_MAX_DELAY_MS', RETRY_MAX_DELAY_MS);
  // Full jitter on an exponential ceiling: concurrent workers spread across
  // the window instead of stampeding the API in lockstep.
  const ceiling = Math.min(base * 2 ** attempt, cap);
  return Math.floor(Math.random() * (ceiling + 1));
}

function resolveRequestPriority(url: string, requested?: FplRequestPriority): FplRequestPriority {
  const priority =
    requested ??
    (/\/event\/\d+\/live\/?$/.test(url) || /\/fixtures\/?(?:\?event=\d+)?$/.test(url)
      ? 'live'
      : 'bulk');
  if (priority === 'deadline-critical') {
    const context = getJobLogContext();
    if (context?.queueName !== 'fpl-price-watch' || context.jobName !== 'price-change-watch') {
      throw new FPLClientError(
        'deadline-critical FPL admission is restricted to the price-watch worker',
        undefined,
        'FPL_INVALID_PRIORITY',
      );
    }
  }
  return priority;
}

// ---------------------------------------------------------------------------
// Zod schemas — exported as the canonical boundary validation + type source.
// Each schema validates the raw FPL JSON at the API boundary. The inferred
// types (z.infer) replace the hand-maintained RawFPL* interfaces that lived in
// src/types/index.ts before FP-19.
// ---------------------------------------------------------------------------

export const EventSchema = z.object({
  id: z.number(),
  name: z.string(),
  deadline_time: z.string().nullable(),
  release_time: z.string().nullable(),
  average_entry_score: z.number().nullable(),
  finished: z.boolean(),
  data_checked: z.boolean(),
  highest_scoring_entry: z.number().nullable(),
  deadline_time_epoch: z.number().nullable(),
  deadline_time_game_offset: z.number().nullable(),
  highest_score: z.number().nullable(),
  is_previous: z.boolean(),
  is_current: z.boolean(),
  is_next: z.boolean(),
  cup_leagues_created: z.boolean(),
  h2h_ko_matches_created: z.boolean(),
  can_enter: z.boolean(),
  can_manage: z.boolean(),
  released: z.boolean(),
  ranked_count: z.number(),
  overrides: z.object({
    rules: z.unknown(),
    scoring: z.unknown(),
    element_types: z.array(z.unknown()),
    pick_multiplier: z.unknown(),
  }),
  chip_plays: z.array(z.unknown()),
  most_selected: z.number().nullable(),
  most_transferred_in: z.number().nullable(),
  top_element: z.number().nullable(),
  top_element_info: z.unknown().nullable(),
  transfers_made: z.number().nullable(),
  most_captained: z.number().nullable(),
  most_vice_captained: z.number().nullable(),
});

export const TeamSchema = z.object({
  code: z.number(),
  draw: z.number(),
  form: z.string().nullable(),
  id: z.number(),
  loss: z.number(),
  name: z.string(),
  played: z.number(),
  points: z.number(),
  position: z.number().int().min(0),
  short_name: z.string(),
  strength: z.number().int().min(1).max(5).nullable(),
  team_division: z.number().nullable(),
  unavailable: z.boolean(),
  win: z.number(),
  strength_overall_home: z.number(),
  strength_overall_away: z.number(),
  strength_attack_home: z.number(),
  strength_attack_away: z.number(),
  strength_defence_home: z.number(),
  strength_defence_away: z.number(),
  pulse_id: z.number(),
});

export const ElementSchema = z.object({
  id: z.number(),
  code: z.number(),
  element_type: z.number(),
  team: z.number(),
  now_cost: z.number(),
  cost_change_start: z.number(),
  cost_change_event: z.number(),
  cost_change_event_fall: z.number(),
  cost_change_start_fall: z.number(),
  first_name: z.string(),
  second_name: z.string(),
  web_name: z.string(),
  photo: z.string(),
  status: z.string(),
  selected_by_percent: z.string(),
  total_points: z.number(),
  points_per_game: z.string(),
  form: z.string(),
  dreamteam_count: z.number(),
  in_dreamteam: z.boolean(),
  special: z.boolean(),
  squad_number: z.number().nullable(),
  news: z.string(),
  news_added: z.string().nullable(),
  chance_of_playing_this_round: z.number().nullable(),
  chance_of_playing_next_round: z.number().nullable(),
  value_form: z.string(),
  value_season: z.string(),
  transfers_in: z.number(),
  transfers_out: z.number(),
  transfers_in_event: z.number(),
  transfers_out_event: z.number(),
  // Performance stats (many more fields available)
  minutes: z.number(),
  goals_scored: z.number(),
  assists: z.number(),
  clean_sheets: z.number(),
  goals_conceded: z.number(),
  own_goals: z.number(),
  penalties_saved: z.number(),
  penalties_missed: z.number(),
  yellow_cards: z.number(),
  red_cards: z.number(),
  saves: z.number(),
  bonus: z.number(),
  bps: z.number(),
  influence: z.string(),
  creativity: z.string(),
  threat: z.string(),
  ict_index: z.string(),
  expected_goals: z.string(),
  expected_assists: z.string(),
  expected_goal_involvements: z.string(),
  expected_goals_conceded: z.string(),
  // Optional fields — available in some endpoint responses (e.g. element-summary)
  starts: z.number().optional(),
  // FPL returns these fields as null for players without a ranking (for
  // example, during preseason/recalibration). Keep both omitted and null
  // values valid while preserving the numeric type when a rank exists.
  influence_rank: z.number().nullable().optional(),
  influence_rank_type: z.number().nullable().optional(),
  creativity_rank: z.number().nullable().optional(),
  creativity_rank_type: z.number().nullable().optional(),
  threat_rank: z.number().nullable().optional(),
  threat_rank_type: z.number().nullable().optional(),
  ict_index_rank: z.number().nullable().optional(),
  ict_index_rank_type: z.number().nullable().optional(),
  // Official price-change prediction fields. These are optional because the
  // FPL bootstrap has historically changed their presence during preseason
  // and while the upstream is recalibrating.
  price_change_percent: z.union([z.number(), z.string()]).optional(),
  price_change_hourly_rate: z.union([z.number(), z.string()]).optional(),
  price_change_projections: z
    .array(
      z.object({
        offset: z.number(),
        projected_percent: z.union([z.number(), z.string()]),
        likelihood: z.number(),
      }),
    )
    .optional(),
  price_change_locked_until: z.string().nullable().optional(),
  price_change_calibrating: z.boolean().optional(),
});

export const PhaseSchema = z.object({
  id: z.number(),
  name: z.string(),
  start_event: z.number(),
  stop_event: z.number(),
  highest_score: z.number().nullable(),
});

export const ChipSchema = z
  .object({
    id: z.number(),
    name: z.string(),
    number: z.number(),
    start_event: z.number(),
    stop_event: z.number(),
    chip_type: z.string(),
    overrides: z.unknown().optional(),
  })
  .passthrough();

export const FixtureStatSchema = z.object({
  identifier: z.string(),
  a: z.array(
    z.object({
      value: z.number(),
      element: z.number(),
    }),
  ),
  h: z.array(
    z.object({
      value: z.number(),
      element: z.number(),
    }),
  ),
});

export const FixtureSchema = z.object({
  code: z.number(),
  event: z.number().nullable(),
  finished: z.boolean(),
  finished_provisional: z.boolean(),
  id: z.number(),
  kickoff_time: z.string().nullable(),
  minutes: z.number(),
  provisional_start_time: z.boolean(),
  started: z.boolean().nullable(),
  team_a: z.number(),
  team_a_score: z.number().nullable(),
  team_h: z.number(),
  team_h_score: z.number().nullable(),
  stats: z.array(FixtureStatSchema),
  team_h_difficulty: z.number().nullable(),
  team_a_difficulty: z.number().nullable(),
  pulse_id: z.number().int().min(0),
});

export const BootstrapResponseSchema = z.object({
  events: z.array(EventSchema),
  teams: z.array(TeamSchema),
  elements: z.array(ElementSchema),
  game_settings: z.unknown(),
  game_config: z
    .object({
      settings: z
        .object({
          price_change_deadlines: z.array(z.string()).nullable().optional(),
        })
        .passthrough()
        .nullable()
        .optional(),
    })
    .passthrough()
    .optional(),
  phases: z.array(PhaseSchema),
  total_players: z.number(),
  element_stats: z.array(z.unknown()),
  element_types: z.array(z.unknown()),
  // Keep older test fixtures valid while exposing the live chip windows.
  chips: z.array(ChipSchema).default([]),
});

// Event Live schemas
export const EventLiveStatsSchema = z.object({
  minutes: z.number(),
  goals_scored: z.number(),
  assists: z.number(),
  clean_sheets: z.number(),
  goals_conceded: z.number(),
  own_goals: z.number(),
  penalties_saved: z.number(),
  penalties_missed: z.number(),
  yellow_cards: z.number(),
  red_cards: z.number(),
  saves: z.number(),
  bonus: z.number(),
  bps: z.number(),
  influence: z.string(),
  creativity: z.string(),
  threat: z.string(),
  ict_index: z.string(),
  clearances_blocks_interceptions: z.number().optional(),
  recoveries: z.number().optional(),
  tackles: z.number().optional(),
  defensive_contribution: z.number().optional(),
  starts: z.number(),
  expected_goals: z.string(),
  expected_assists: z.string(),
  expected_goal_involvements: z.string(),
  expected_goals_conceded: z.string(),
  total_points: z.number(),
  in_dreamteam: z.boolean(),
});

export const EventLiveElementSchema = z.object({
  id: z.number(),
  stats: EventLiveStatsSchema,
  // FPL returns explain: null for players with no recorded stats yet
  explain: z.array(z.unknown()).nullable(),
});

export const EventLiveResponseSchema = z.object({
  elements: z.array(EventLiveElementSchema),
});

// Entry summary schema (FPL: /api/entry/{entryId}/)
const EntryLeagueItemSchema = z.object({
  id: z.number(),
  name: z.string(),
  short_name: z.string().nullable().optional(),
  created: z.string().optional(),
  league_type: z.string().nullable().optional(),
  entry_rank: z.number().nullable(),
  entry_last_rank: z.number().nullable(),
  start_event: z.number().nullable().optional(),
});

const EntryLeaguesSchema = z
  .object({
    classic: z.array(EntryLeagueItemSchema),
    h2h: z.array(EntryLeagueItemSchema),
  })
  .passthrough()
  .optional();

export const EntrySummarySchema = z.object({
  id: z.number(),
  name: z.string(),
  player_first_name: z.string(),
  player_last_name: z.string(),
  player_region_name: z.string().nullable().optional(),
  started_event: z.number().nullable().optional(),
  summary_event_points: z.number().nullable().optional(),
  summary_event_rank: z.number().nullable().optional(),
  summary_overall_points: z.number().nullable().optional(),
  summary_overall_rank: z.number().nullable().optional(),
  bank: z.number().nullable().optional(),
  value: z.number().nullable().optional(),
  last_deadline_total_transfers: z.number().nullable().optional(),
  last_deadline_bank: z.number().nullable().optional(),
  last_deadline_total_points: z.number().nullable().optional(),
  last_deadline_rank: z.number().nullable().optional(),
  last_deadline_value: z.number().nullable().optional(),
  leagues: EntryLeaguesSchema,
});

// Entry event picks schemas (FPL: /api/entry/{entryId}/event/{eventId}/picks/)
export const PickItemSchema = z.object({
  element: z.number(),
  position: z.number(),
  multiplier: z.number(),
  is_captain: z.boolean(),
  is_vice_captain: z.boolean(),
});

export const PicksEntryHistorySchema = z.object({
  event: z.number(),
  points: z.number(),
  total_points: z.number(),
  rank: z.number().nullable(),
  overall_rank: z.number().nullable(),
  bank: z.number(),
  value: z.number(),
  event_transfers: z.number(),
  event_transfers_cost: z.number(),
  points_on_bench: z.number(),
});

export const AutomaticSubSchema = z
  .object({
    entry: z.number().int().positive(),
    element_in: z.number().int().positive(),
    element_out: z.number().int().positive(),
    event: z.number().int().min(1).max(38),
  })
  .passthrough();

export const PicksResponseSchema = z.object({
  // Accept any chip string at the boundary — FPL adds chip types faster
  // than downstream enums track (e.g. 'manager'). Mapping happens in
  // src/domain/chips.ts.
  active_chip: z.string().nullable(),
  automatic_subs: z.array(AutomaticSubSchema),
  entry_history: PicksEntryHistorySchema,
  picks: z.array(PickItemSchema),
});

// League standings schemas
const StandingsResultSchema = z
  .object({
    // Official H2H leagues expose the synthetic AVERAGE participant with a
    // null entry id. Keep the upstream shape valid at the boundary; consumers
    // must ignore it when they need a real FPL entry.
    entry: z.number().int().positive().nullable(),
    entry_name: z.string().optional(),
    player_name: z.string().optional(),
    player_first_name: z.string().optional(),
    player_last_name: z.string().optional(),
    event_total: z.number().nullable().optional(),
    rank: z.number().nullable().optional(),
    rank_sort: z.number().nullable().optional(),
    total: z.number().nullable().optional(),
    points_total: z.number().int().min(0).optional(),
    division: z.number().nullable().optional(),
    matches_drawn: z.number().int().min(0).optional(),
    matches_lost: z.number().int().min(0).optional(),
    matches_played: z.number().int().min(0).optional(),
    matches_won: z.number().int().min(0).optional(),
    points_for: z.number().int().optional(),
  })
  .passthrough();
const StandingsSchema = z
  .object({
    has_next: z.boolean(),
    results: z.array(StandingsResultSchema),
  })
  .passthrough();
const StandingsLeagueSchema = z
  .object({
    id: z.number(),
    name: z.string(),
    start_event: z.number().int().min(1).max(38).optional(),
    scoring: z.string().optional(),
    admin_entry: z.number().int().positive().optional(),
    ko_rounds: z.number().int().min(0).max(5).nullable().optional(),
  })
  .passthrough();
export const LeagueStandingsSchema = z
  .object({
    last_updated_data: z.string().nullable().optional(),
    standings: StandingsSchema,
    new_entries: StandingsSchema.optional(),
    league: StandingsLeagueSchema.optional(),
  })
  .passthrough();

export const LeagueH2HMatchSchema = z
  .object({
    id: z.number().int().positive(),
    event: z.number().int().min(1).max(38),
    entry_1_entry: z.number().int().positive().nullable(),
    entry_1_name: z.string().nullable().optional(),
    entry_1_player_name: z.string().nullable().optional(),
    entry_1_points: z.number().int().nullable(),
    entry_1_win: z.number().int().min(0).max(1).optional(),
    entry_1_draw: z.number().int().min(0).max(1).optional(),
    entry_1_loss: z.number().int().min(0).max(1).optional(),
    entry_1_total: z.number().int().min(0).optional(),
    entry_2_entry: z.number().int().positive().nullable(),
    entry_2_name: z.string().nullable().optional(),
    entry_2_player_name: z.string().nullable().optional(),
    entry_2_points: z.number().int().nullable(),
    entry_2_win: z.number().int().min(0).max(1).optional(),
    entry_2_draw: z.number().int().min(0).max(1).optional(),
    entry_2_loss: z.number().int().min(0).max(1).optional(),
    entry_2_total: z.number().int().min(0).optional(),
    winner: z.number().int().positive().nullable(),
    is_knockout: z.boolean().optional(),
    is_bye: z.boolean().optional(),
    knockout_name: z.string().nullable().optional(),
    tiebreak: z.unknown().nullable().optional(),
  })
  .passthrough();

export const LeagueH2HMatchesPageSchema = z
  .object({
    has_next: z.boolean(),
    page: z.number().int().positive().optional(),
    results: z.array(LeagueH2HMatchSchema),
  })
  .passthrough();

// Entry history schemas (FPL: /api/entry/{entryId}/history/)
export const EntryHistoryPastSeasonSchema = z.object({
  season_name: z.string(),
  total_points: z.number(),
  rank: z.number(),
});

export const EntryHistoryCurrentItemSchema = z.object({
  event: z.number(),
  points: z.number(),
  total_points: z.number(),
  rank: z.number().nullable().optional(),
  overall_rank: z.number().nullable().optional(),
  bank: z.number().nullable().optional(),
  value: z.number().nullable().optional(),
  event_transfers: z.number().nullable().optional(),
  event_transfers_cost: z.number().nullable().optional(),
  points_on_bench: z.number().nullable().optional(),
});

export const EntryHistoryResponseSchema = z.object({
  current: z.array(EntryHistoryCurrentItemSchema),
  chips: z.array(z.unknown()),
  past: z.array(EntryHistoryPastSeasonSchema),
});

// Entry transfers schema (FPL: /api/entry/{entryId}/transfers/)
export const TransferSchema = z.object({
  element_in: z.number(),
  element_in_cost: z.number(),
  element_in_points: z.number().nullable().optional(),
  element_out: z.number(),
  element_out_cost: z.number(),
  element_out_points: z.number().nullable().optional(),
  entry: z.number(),
  event: z.number(),
  time: z.string(),
});

export const TransfersSchema = z.array(TransferSchema);

// Entry cup schemas (FPL: /api/entry/{entryId}/cup/)
export const CupMatchSchema = z.object({
  event: z.number(),
  entry_1_entry: z.number(),
  entry_1_name: z.string(),
  entry_1_player_name: z.string(),
  entry_1_points: z.number().nullable(),
  entry_2_entry: z.number(),
  entry_2_name: z.string(),
  entry_2_player_name: z.string(),
  entry_2_points: z.number().nullable(),
  winner: z.number().nullable(),
});

export const CupResponseSchema = z
  .object({
    cup_matches: z.array(CupMatchSchema),
    cup_status: z.unknown().optional(),
  })
  .passthrough();

// ---------------------------------------------------------------------------
// Inferred types — replaces hand-maintained RawFPL* interfaces.
// ---------------------------------------------------------------------------

export type RawFPLEvent = z.infer<typeof EventSchema>;
export type RawFPLTeam = z.infer<typeof TeamSchema>;
export type RawFPLElement = z.infer<typeof ElementSchema>;
export type RawFPLPhase = z.infer<typeof PhaseSchema>;
export type RawFPLFixtureStat = z.infer<typeof FixtureStatSchema>;
export type RawFPLFixture = z.infer<typeof FixtureSchema>;
export type FPLBootstrapResponse = z.infer<typeof BootstrapResponseSchema>;
export type FPLBootstrapRequestOptions = Readonly<{
  /**
   * Optional caller-owned edge-cache bucket. FPL's bootstrap CDN can serve a
   * stale-while-revalidate response after max-age; authoritative producers may
   * rotate this key at their own cadence while retries reuse the same key.
   */
  edgeCacheKey?: string;
  /** Admission class for deadline-sensitive bootstrap probes. */
  priority?: FplRequestPriority;
  /** Backward-compatible alias for the overall logical-request deadline. */
  deadlineMs?: number;
  /** Admission wait budget for each real HTTP attempt. */
  admissionTimeoutMs?: number;
  /** Timeout for the real HTTP attempt after admission. */
  attemptTimeoutMs?: number;
  /** Overall logical-request wall-clock budget, including retry backoff. */
  overallDeadlineMs?: number;
  /** Maximum retry count after the first HTTP attempt. */
  maxRetries?: number;
  /** Non-blocking observer for the completed real HTTP attempts. */
  onAttempt?: (result: FPLRequestAttemptResult) => void;
}>;
export type FPLBootstrapProbeResult = Readonly<{
  status: number;
  checkedAt: Date;
}>;
export type FPLBootstrapArtifactResponse = Readonly<{
  bytes: Uint8Array;
  payload: FPLBootstrapResponse;
  sourceUrl: string;
  contentType: 'application/json';
  retrievedAt: Date;
}>;
export type RawFPLEventLiveStats = z.infer<typeof EventLiveStatsSchema>;
export type RawFPLEventLiveElement = z.infer<typeof EventLiveElementSchema>;
export type RawFPLEventLiveResponse = z.infer<typeof EventLiveResponseSchema>;
export type RawFPLEntrySummary = z.infer<typeof EntrySummarySchema>;
export type RawFPLLeagueItem = z.infer<typeof EntryLeagueItemSchema>;
export type RawFPLEntryLeagues = z.infer<typeof EntryLeaguesSchema>;
export type RawFPLEntryEventPickItem = z.infer<typeof PickItemSchema>;
export type RawFPLEntryEventPicksEntryHistory = z.infer<typeof PicksEntryHistorySchema>;
export type RawFPLEntryEventPicksResponse = z.infer<typeof PicksResponseSchema>;
export type RawFPLLeagueStandingsResult = z.infer<typeof StandingsResultSchema>;
export type RawFPLLeagueStandings = z.infer<typeof StandingsSchema>;
export type RawFPLLeagueInfo = z.infer<typeof StandingsLeagueSchema>;
export type RawFPLLeagueStandingsResponse = z.infer<typeof LeagueStandingsSchema>;
export type RawFPLLeagueH2HMatch = z.infer<typeof LeagueH2HMatchSchema>;
export type RawFPLLeagueH2HMatchesPage = z.infer<typeof LeagueH2HMatchesPageSchema>;
export type RawFPLEntryHistoryPastSeason = z.infer<typeof EntryHistoryPastSeasonSchema>;
export type RawFPLEntryHistoryCurrentItem = z.infer<typeof EntryHistoryCurrentItemSchema>;
export type RawFPLEntryHistoryResponse = z.infer<typeof EntryHistoryResponseSchema>;
export type RawFPLEntryTransfer = z.infer<typeof TransferSchema>;
export type RawFPLEntryTransfersResponse = z.infer<typeof TransfersSchema>;
export type RawFPLEntryCupMatch = z.infer<typeof CupMatchSchema>;
export type RawFPLEntryCupResponse = z.infer<typeof CupResponseSchema>;

// Explain schemas (for event-live-explains transformer)
export const EventExplainStatSchema = z.object({
  identifier: z.string(),
  points: z.number(),
  value: z.number(),
  points_modification: z.number().nullable().optional(),
});

export const EventExplainFixtureSchema = z.object({
  fixture: z.number(),
  stats: z.array(EventExplainStatSchema),
});

export type RawFPLEventExplainStat = z.infer<typeof EventExplainStatSchema>;
export type RawFPLEventExplainFixture = z.infer<typeof EventExplainFixtureSchema>;

type FPLRequestAttemptContext = Readonly<{
  deadlineAt: number;
  remainingMs: number;
  signal: AbortSignal;
}>;

export type FPLRequestAttemptResult = Readonly<{
  attempt: number;
  status: number | null;
  admissionWaitMs: number;
  providerDurationMs: number;
  completedAt: Date;
}>;

export type FPLRequestOptions = Readonly<{
  /** Backward-compatible alias for the overall logical-request deadline. */
  deadlineMs?: number;
  /** Admission wait budget for each real HTTP attempt. */
  admissionTimeoutMs?: number;
  /** Timeout for the real HTTP attempt after admission. */
  attemptTimeoutMs?: number;
  /** Overall logical-request wall-clock budget, including retry backoff. */
  overallDeadlineMs?: number;
  /** Maximum retry count after the first HTTP attempt. */
  maxRetries?: number;
  /** Optional admission class override for the endpoint. */
  priority?: FplRequestPriority;
  /** Return after the HTTP status is received without buffering the body. */
  responseMode?: 'buffer' | 'status';
  beforeAttempt?: (attempt: number, context: FPLRequestAttemptContext) => void | Promise<void>;
  /** Non-blocking observer for the completed real HTTP attempts. */
  onAttempt?: (result: FPLRequestAttemptResult) => void;
}>;

class FPLClient {
  private readonly baseUrl = 'https://fantasy.premierleague.com/api';

  /**
   * Single fetch entry point for every FPL call: per-attempt timeout, wall-clock
   * deadline across retries (fits under tournament 45s withTimeout guards),
   * retries with jitter on 429/5xx/network failures (Retry-After honored, capped),
   * and a descriptive User-Agent.
   *
   * Body handling inside the retry loop:
   * - 2xx: buffer fully so hung/truncated bodies after a 200 header are retried,
   *   unless the caller explicitly requests status-only mode
   * - 429/5xx: retain status first, then buffer (status preserved if body stalls)
   * - other non-ok (e.g. 404): return immediately without buffering so hung 404
   *   bodies do not flip cup lookups to UNKNOWN_ERROR
   */
  private async request(url: string, options: FPLRequestOptions = {}): Promise<Response> {
    const priority = resolveRequestPriority(url, options.priority);
    const overallDeadlineMs = Math.max(
      1,
      options.overallDeadlineMs ??
        options.deadlineMs ??
        getEnvMs('FPL_REQUEST_DEADLINE_MS', REQUEST_DEADLINE_MS),
    );
    const started = Date.now();
    const requestMetric = beginFplLogicalRequest(url);
    const overallDeadlineAt = started + overallDeadlineMs;
    const admissionTimeoutMs = Math.max(
      1,
      options.admissionTimeoutMs ??
        (priority === 'deadline-critical' ? 750 : priority === 'live' ? 3_000 : 10_000),
    );
    const maxRetries = Math.max(0, Math.min(MAX_RETRIES, options.maxRetries ?? MAX_RETRIES));
    try {
      let lastError: unknown = null;
      /** Last 429/5xx (status-only or buffered) — preferred over UNKNOWN_ERROR. */
      let lastRetryableResponse: Response | null = null;
      /**
       * Backoff captured from a retryable response's Retry-After (or jitter) before
       * body buffering. Used if the body stalls so the catch path still honors it.
       */
      let pendingBackoffMs: number | null = null;
      const remainingMs = (): number => Math.max(overallDeadlineAt - Date.now(), 0);

      const statusOnlyResponse = (response: Response): Response =>
        new Response(null, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        });

      const discardResponseBody = (response: Response): void => {
        try {
          void response.body?.cancel().catch(() => undefined);
        } catch {
          // A status-only probe must not become a failed request because the
          // runtime cannot cancel an already-detached response body.
        }
      };

      const bufferResponse = async (response: Response): Promise<Response> => {
        const body = await response.arrayBuffer();
        return new Response(body, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        });
      };

      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        let remaining = remainingMs();
        if (remaining <= 0) {
          break;
        }

        const admissionDeadlineAt = Math.min(overallDeadlineAt, Date.now() + admissionTimeoutMs);
        const admissionLease = await acquireFplRequest(priority, {
          deadlineAt: admissionDeadlineAt,
        });
        let retryDelayMs: number | null = null;
        let attemptStatus: number | null = null;
        let providerStartedAt: number | null = null;
        try {
          // Endpoint-specific ordering hooks run after admission and directly
          // before the actual attempt. They therefore share the lease with
          // the HTTP request and cannot make an admitted slot look idle.
          remaining = remainingMs();
          if (remaining <= 0) break;
          if (options.beforeAttempt) {
            const controller = new AbortController();
            try {
              await withTimeout(
                Promise.resolve(
                  options.beforeAttempt(attempt, {
                    deadlineAt: overallDeadlineAt,
                    remainingMs: remaining,
                    signal: controller.signal,
                  }),
                ),
                remaining,
                'FPL pre-attempt hook exceeded the logical request deadline',
              );
            } catch (error) {
              // Abort first so endpoint-specific work can cancel a queued DB lock
              // before this request releases its distributed admission lease.
              controller.abort(error);
              throw error;
            }
          }
          // The ordering hook may spend the remainder of the logical-request
          // budget (for example while waiting for a publication lock). Do not
          // turn an admitted lease into a late provider attempt.
          remaining = remainingMs();
          if (remaining <= 0) {
            lastError = new Error('FPL logical request deadline exceeded before provider attempt');
            break;
          }
          let attemptRecorded = false;
          const attemptController = new AbortController();
          const attemptTimeout = Math.max(
            1,
            Math.floor(
              Math.min(
                options.attemptTimeoutMs ?? getEnvMs('FPL_REQUEST_TIMEOUT_MS', REQUEST_TIMEOUT_MS),
                remainingMs(),
              ),
            ),
          );
          const attemptTimeoutHandle = setTimeout(() => {
            attemptController.abort(new DOMException('The operation timed out.', 'TimeoutError'));
          }, attemptTimeout);
          const clearAttemptTimeout = (): void => clearTimeout(attemptTimeoutHandle);
          try {
            providerStartedAt = Date.now();
            const response = await fetch(url, {
              signal: attemptController.signal,
              headers: { 'User-Agent': USER_AGENT },
            });
            attemptStatus = response.status;

            if (options.responseMode === 'status') {
              requestMetric.recordAttempt(classifyFplResponseStatus(response.status));
              attemptRecorded = true;
              const statusResponse = statusOnlyResponse(response);
              discardResponseBody(response);

              if (!isRetryableStatus(response.status)) {
                lastRetryableResponse = null;
                pendingBackoffMs = null;
                return statusResponse;
              }

              // Retain status + Retry-After before consuming the body so a hung
              // 429/5xx body still preserves status and honors the rate-limit delay.
              lastRetryableResponse = statusResponse;
              const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
              pendingBackoffMs = retryAfterMs ?? computeBackoffMs(attempt);

              if (attempt === maxRetries) {
                pendingBackoffMs = null;
                return statusResponse;
              }

              retryDelayMs = Math.min(pendingBackoffMs, remainingMs());
              pendingBackoffMs = null;
            } else if (isRetryableStatus(response.status)) {
              // Retain status + Retry-After before consuming the body so a hung
              // 429/5xx body still preserves status and honors the rate-limit delay.
              requestMetric.recordAttempt(classifyFplResponseStatus(response.status));
              attemptRecorded = true;
              lastRetryableResponse = statusOnlyResponse(response);
              const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
              pendingBackoffMs = retryAfterMs ?? computeBackoffMs(attempt);

              const buffered = await bufferResponse(response);
              lastRetryableResponse = buffered;

              if (attempt === maxRetries) {
                pendingBackoffMs = null;
                return buffered;
              }

              const delayMs = Math.min(pendingBackoffMs, remainingMs());
              pendingBackoffMs = null;
              logDebug('Retryable FPL response; backing off', {
                url,
                status: response.status,
                attempt,
                delayMs,
              });
              retryDelayMs = delayMs;
            } else {
              // Non-retryable error (404, 400, …): return without buffering — hung 404
              // bodies must not flip cup lookups to UNKNOWN_ERROR.
              if (!response.ok) {
                requestMetric.recordAttempt(classifyFplResponseStatus(response.status));
                pendingBackoffMs = null;
                return response;
              }

              // A later 2xx supersedes any earlier 429/5xx: if the body stalls we should
              // surface a body-read failure, not a stale HTTP_ERROR from a prior attempt.
              lastRetryableResponse = null;
              pendingBackoffMs = null;
              const buffered = await bufferResponse(response);
              requestMetric.recordAttempt(classifyFplResponseStatus(response.status));
              return buffered;
            }
          } catch (error) {
            if (!attemptRecorded) {
              // A 2xx header followed by a failed body read is a transport
              // failure, not a successful provider sample. Retryable statuses
              // keep their status so a stalled 429/5xx remains visible.
              attemptStatus = null;
              requestMetric.recordAttempt(classifyFplRequestError(error));
            }
            lastError = error;
            if (attempt === maxRetries || remainingMs() <= 0) {
              pendingBackoffMs = null;
              break;
            }
            const delayMs = Math.min(pendingBackoffMs ?? computeBackoffMs(attempt), remainingMs());
            pendingBackoffMs = null;
            logDebug('FPL request failed; backing off', { url, attempt, delayMs });
            retryDelayMs = delayMs;
          } finally {
            clearAttemptTimeout();
          }
        } finally {
          const attemptCompletedAt = providerStartedAt === null ? null : new Date();
          await admissionLease.release();
          if (attemptCompletedAt) {
            const providerDurationMs = Math.max(
              0,
              attemptCompletedAt.getTime() - providerStartedAt!,
            );
            reportFplResponse(priority, attemptStatus, providerDurationMs);
            try {
              options.onAttempt?.({
                attempt,
                status: attemptStatus,
                admissionWaitMs: admissionLease.waitMs,
                providerDurationMs,
                completedAt: attemptCompletedAt,
              });
            } catch {
              // Observability hooks must never turn a completed provider attempt
              // into a failed FPL request.
            }
          }
        }
        if (retryDelayMs !== null) {
          if (retryDelayMs > 0) await sleep(retryDelayMs);
          continue;
        }
      }

      // Prefer the last retryable HTTP status over a synthetic UNKNOWN_ERROR when
      // the wall-clock deadline was spent during backoff after a 429/5xx.
      if (lastRetryableResponse) {
        return lastRetryableResponse;
      }

      // Re-throw the raw failure so each caller wraps it with its own endpoint
      // context (message + UNKNOWN_ERROR code), as before retries existed.
      throw lastError instanceof Error ? lastError : new Error(String(lastError));
    } finally {
      requestMetric.finish();
    }
  }

  async getBootstrap(options: FPLBootstrapRequestOptions = {}): Promise<FPLBootstrapResponse> {
    const requestUrl = new URL(`${this.baseUrl}/bootstrap-static/`);
    const edgeCacheKey = options.edgeCacheKey?.trim();
    if (edgeCacheKey) requestUrl.searchParams.set('letletme_cache_bucket', edgeCacheKey);
    const url = requestUrl.toString();

    try {
      logDebug('Fetching FPL bootstrap data', { url });

      const response = await this.request(url, {
        priority: options.priority,
        deadlineMs: options.deadlineMs,
        admissionTimeoutMs: options.admissionTimeoutMs,
        attemptTimeoutMs: options.attemptTimeoutMs,
        overallDeadlineMs: options.overallDeadlineMs,
        maxRetries: options.maxRetries,
        onAttempt: options.onAttempt,
      });

      if (!response.ok) {
        throw new FPLClientError(
          `HTTP ${response.status}: ${response.statusText}`,
          response.status,
          'HTTP_ERROR',
        );
      }

      const data: unknown = await response.json();

      // Validate with Zod
      const validated = BootstrapResponseSchema.parse(data);

      logDebug('Successfully fetched and validated FPL bootstrap data', {
        eventCount: validated.events.length,
        teamCount: validated.teams.length,
        playerCount: validated.elements.length,
        phaseCount: validated.phases.length,
      });

      return validated;
    } catch (error) {
      if (error instanceof z.ZodError) {
        throw new FPLClientError(
          'Invalid response format from FPL API',
          undefined,
          'VALIDATION_ERROR',
          error,
        );
      }

      if (error instanceof FPLClientError) {
        throw error;
      }

      throw new FPLClientError(
        'Failed to fetch bootstrap data',
        undefined,
        'UNKNOWN_ERROR',
        error instanceof Error ? error : new Error(String(error)),
      );
    }
  }

  /**
   * Check whether the bootstrap endpoint is serving an HTTP 200 response.
   *
   * This is intentionally a status-only boundary for the post-deadline
   * admission gate. It must not parse `is_current` or any other bootstrap
   * field: the scheduler only needs to know whether the source is available
   * before it starts the one-shot picks/transfers fan-out.
   */
  async probeBootstrap(options: FPLBootstrapRequestOptions = {}): Promise<FPLBootstrapProbeResult> {
    const requestUrl = new URL(`${this.baseUrl}/bootstrap-static/`);
    const edgeCacheKey = options.edgeCacheKey?.trim();
    if (edgeCacheKey) requestUrl.searchParams.set('letletme_cache_bucket', edgeCacheKey);

    const response = await this.request(requestUrl.toString(), {
      priority: options.priority ?? 'live',
      responseMode: 'status',
      deadlineMs: options.deadlineMs,
      admissionTimeoutMs: options.admissionTimeoutMs,
      attemptTimeoutMs: options.attemptTimeoutMs,
      overallDeadlineMs: options.overallDeadlineMs,
      // A cadence-driven gate must not turn a single 503 into an internal
      // retry storm. The next scheduler/coordinator pass owns the retry.
      maxRetries: options.maxRetries ?? 0,
      onAttempt: options.onAttempt,
    });
    return { status: response.status, checkedAt: new Date() };
  }

  /**
   * Fetch the exact bootstrap response bytes for durable source evidence.
   * Unlike getBootstrap(), this boundary also requires the provider's actual
   * HTTP media type so an HTML/CDN error page can never be archived as JSON.
   */
  async getBootstrapArtifact(
    options: FPLBootstrapRequestOptions = {},
  ): Promise<FPLBootstrapArtifactResponse> {
    const requestUrl = new URL(`${this.baseUrl}/bootstrap-static/`);
    const edgeCacheKey = options.edgeCacheKey?.trim();
    if (edgeCacheKey) requestUrl.searchParams.set('letletme_cache_bucket', edgeCacheKey);
    const url = requestUrl.toString();

    try {
      logDebug('Fetching exact FPL bootstrap artifact', { url });
      let responseCompletedAt: Date | null = null;
      const response = await this.request(url, {
        priority: options.priority,
        deadlineMs: options.deadlineMs,
        admissionTimeoutMs: options.admissionTimeoutMs,
        attemptTimeoutMs: options.attemptTimeoutMs,
        overallDeadlineMs: options.overallDeadlineMs,
        maxRetries: options.maxRetries,
        onAttempt: (result) => {
          responseCompletedAt = result.completedAt;
          options.onAttempt?.(result);
        },
      });
      if (!response.ok) {
        throw new FPLClientError(
          `HTTP ${response.status}: ${response.statusText}`,
          response.status,
          'HTTP_ERROR',
        );
      }

      const contentType = response.headers
        .get('content-type')
        ?.split(';', 1)[0]
        ?.trim()
        .toLowerCase();
      if (contentType !== 'application/json') {
        throw new FPLClientError(
          'FPL bootstrap response content type is not application/json',
          undefined,
          'VALIDATION_ERROR',
        );
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength === 0 || bytes.byteLength > 8 * 1_024 * 1_024) {
        throw new FPLClientError(
          'FPL bootstrap response byte size is invalid',
          undefined,
          'VALIDATION_ERROR',
        );
      }
      const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      const data: unknown = JSON.parse(decoded);
      const payload = BootstrapResponseSchema.parse(data);
      const retrievedAt = responseCompletedAt ?? new Date();

      logDebug('Successfully fetched exact FPL bootstrap artifact', {
        url,
        byteSize: bytes.byteLength,
        eventCount: payload.events.length,
        teamCount: payload.teams.length,
        playerCount: payload.elements.length,
        phaseCount: payload.phases.length,
      });
      return { bytes, payload, sourceUrl: url, contentType, retrievedAt };
    } catch (error) {
      if (error instanceof z.ZodError || error instanceof SyntaxError) {
        throw new FPLClientError(
          'Invalid response format from FPL API',
          undefined,
          'VALIDATION_ERROR',
          error,
        );
      }
      if (error instanceof FPLClientError) throw error;
      throw new FPLClientError(
        'Failed to fetch bootstrap artifact',
        undefined,
        'UNKNOWN_ERROR',
        error instanceof Error ? error : new Error(String(error)),
      );
    }
  }

  async getFixtures(eventId?: number): Promise<RawFPLFixture[]> {
    const url = eventId
      ? `${this.baseUrl}/fixtures/?event=${eventId}`
      : `${this.baseUrl}/fixtures/`;

    try {
      logDebug('Fetching fixtures', { eventId, url });

      const response = await this.request(url);

      if (!response.ok) {
        throw new FPLClientError(
          `HTTP ${response.status}: ${response.statusText}`,
          response.status,
          'HTTP_ERROR',
        );
      }

      const data: unknown = await response.json();

      // Validate with Zod
      const validated = z.array(FixtureSchema).parse(data);

      logDebug('Successfully fetched and validated fixtures', {
        eventId,
        fixtureCount: validated.length,
      });

      return validated;
    } catch (error) {
      if (error instanceof z.ZodError) {
        throw new FPLClientError(
          'Invalid response format from FPL API',
          undefined,
          'VALIDATION_ERROR',
          error,
        );
      }

      if (error instanceof FPLClientError) {
        throw error;
      }

      throw new FPLClientError(
        'Failed to fetch fixtures',
        undefined,
        'UNKNOWN_ERROR',
        error instanceof Error ? error : new Error(String(error)),
      );
    }
  }

  async getEventLive(eventId: number): Promise<RawFPLEventLiveResponse> {
    const url = `${this.baseUrl}/event/${eventId}/live/`;

    try {
      logDebug('Fetching event live data', { eventId, url });

      const response = await this.request(url);

      if (!response.ok) {
        throw new FPLClientError(
          `HTTP ${response.status}: ${response.statusText}`,
          response.status,
          'HTTP_ERROR',
        );
      }

      const data: unknown = await response.json();

      // Validate with Zod (schemas at module level)
      const validated = EventLiveResponseSchema.parse(data);

      logDebug('Successfully fetched and validated event live data', {
        eventId,
        elementCount: validated.elements.length,
      });

      return validated;
    } catch (error) {
      if (error instanceof z.ZodError) {
        throw new FPLClientError(
          'Invalid response format from FPL API',
          undefined,
          'VALIDATION_ERROR',
          error,
        );
      }

      if (error instanceof FPLClientError) {
        throw error;
      }

      throw new FPLClientError(
        'Failed to fetch event live data',
        undefined,
        'UNKNOWN_ERROR',
        error instanceof Error ? error : new Error(String(error)),
      );
    }
  }

  async getEntrySummary(entryId: number, options: FPLRequestOptions = {}) {
    const url = `${this.baseUrl}/entry/${entryId}/`;
    try {
      logDebug('Fetching entry summary', { entryId, url });

      const response = await this.request(url, options);
      if (!response.ok) {
        throw new FPLClientError(
          `HTTP ${response.status}: ${response.statusText}`,
          response.status,
          'HTTP_ERROR',
        );
      }

      const data: unknown = await response.json();

      const validated = EntrySummarySchema.parse(data);
      logDebug('Successfully fetched and validated entry summary', { entryId });
      return validated;
    } catch (error) {
      if (error instanceof z.ZodError) {
        throw new FPLClientError(
          'Invalid entry summary format from FPL API',
          undefined,
          'VALIDATION_ERROR',
          error,
        );
      }
      if (error instanceof FPLClientError) {
        throw error;
      }
      throw new FPLClientError(
        'Failed to fetch entry summary',
        undefined,
        'UNKNOWN_ERROR',
        error instanceof Error ? error : new Error(String(error)),
      );
    }
  }

  async getEntryEventPicks(entryId: number, eventId: number) {
    const url = `${this.baseUrl}/entry/${entryId}/event/${eventId}/picks/`;
    try {
      logDebug('Fetching entry event picks', { entryId, eventId, url });

      const response = await this.request(url);
      if (!response.ok) {
        throw new FPLClientError(
          `HTTP ${response.status}: ${response.statusText}`,
          response.status,
          'HTTP_ERROR',
        );
      }

      const data: unknown = await response.json();

      const validated = PicksResponseSchema.parse(data);
      logDebug('Successfully fetched and validated entry event picks', {
        entryId,
        eventId,
        pickCount: validated.picks.length,
        activeChip: validated.active_chip ?? 'n/a',
      });
      return validated;
    } catch (error) {
      if (error instanceof z.ZodError) {
        throw new FPLClientError(
          'Invalid entry event picks format from FPL API',
          undefined,
          'VALIDATION_ERROR',
          error,
        );
      }
      if (error instanceof FPLClientError) {
        throw error;
      }
      throw new FPLClientError(
        'Failed to fetch entry event picks',
        undefined,
        'UNKNOWN_ERROR',
        error instanceof Error ? error : new Error(String(error)),
      );
    }
  }

  private async getLeagueStandings(
    url: string,
    leagueId: number,
    page: number,
    leagueType: 'classic' | 'h2h',
    requestOptions: FPLRequestOptions = {},
  ): Promise<RawFPLLeagueStandingsResponse> {
    try {
      logDebug('Fetching league standings', { leagueId, page, leagueType, url });

      const response = await this.request(url, requestOptions);
      if (!response.ok) {
        throw new FPLClientError(
          `HTTP ${response.status}: ${response.statusText}`,
          response.status,
          'HTTP_ERROR',
        );
      }

      const data: unknown = await response.json();

      const validated = LeagueStandingsSchema.parse(data);
      logDebug('Successfully fetched league standings', {
        leagueId,
        page,
        leagueType,
        entryCount: validated.standings.results.length,
      });
      return validated;
    } catch (error) {
      if (error instanceof z.ZodError) {
        throw new FPLClientError(
          'Invalid league standings format from FPL API',
          undefined,
          'VALIDATION_ERROR',
          error,
        );
      }

      if (error instanceof FPLClientError) {
        throw error;
      }

      throw new FPLClientError(
        'Failed to fetch league standings',
        undefined,
        'UNKNOWN_ERROR',
        error instanceof Error ? error : new Error(String(error)),
      );
    }
  }

  async getLeagueClassicStandings(
    leagueId: number,
    standingsPage: number,
    newEntriesPage = 1,
    requestOptions: FPLRequestOptions = {},
  ): Promise<RawFPLLeagueStandingsResponse> {
    const url = `${this.baseUrl}/leagues-classic/${leagueId}/standings/?page_standings=${standingsPage}&page_new_entries=${newEntriesPage}`;
    return this.getLeagueStandings(url, leagueId, standingsPage, 'classic', requestOptions);
  }

  async getLeagueH2HStandings(
    leagueId: number,
    standingsPage: number,
    newEntriesPage = 1,
  ): Promise<RawFPLLeagueStandingsResponse> {
    const url = `${this.baseUrl}/leagues-h2h/${leagueId}/standings/?page_standings=${standingsPage}&page_new_entries=${newEntriesPage}`;
    return this.getLeagueStandings(url, leagueId, standingsPage, 'h2h');
  }

  async getLeagueH2HMatches(leagueId: number, page: number): Promise<RawFPLLeagueH2HMatchesPage> {
    const url = `${this.baseUrl}/leagues-h2h-matches/league/${leagueId}/?page=${page}`;
    try {
      logDebug('Fetching league H2H matches', { leagueId, page, url });
      const response = await this.request(url);
      if (!response.ok) {
        throw new FPLClientError(
          `HTTP ${response.status}: ${response.statusText}`,
          response.status,
          'HTTP_ERROR',
        );
      }
      return LeagueH2HMatchesPageSchema.parse(await response.json());
    } catch (error) {
      if (error instanceof z.ZodError) {
        throw new FPLClientError(
          'Invalid league H2H matches format from FPL API',
          undefined,
          'VALIDATION_ERROR',
          error,
        );
      }
      if (error instanceof FPLClientError) throw error;
      throw new FPLClientError(
        'Failed to fetch league H2H matches',
        undefined,
        'UNKNOWN_ERROR',
        error instanceof Error ? error : new Error(String(error)),
      );
    }
  }

  async getEntryTransfers(entryId: number): Promise<RawFPLEntryTransfersResponse> {
    const url = `${this.baseUrl}/entry/${entryId}/transfers/`;
    try {
      logDebug('Fetching entry transfers', { entryId, url });

      const response = await this.request(url);
      if (!response.ok) {
        throw new FPLClientError(
          `HTTP ${response.status}: ${response.statusText}`,
          response.status,
          'HTTP_ERROR',
        );
      }

      const data: unknown = await response.json();

      const validated = TransfersSchema.parse(data);
      // This response replaces the entire history for the requested entry.
      if (validated.some((transfer) => transfer.entry !== entryId)) {
        throw new FPLClientError(
          'Transfer history does not belong to the requested entry',
          undefined,
          'VALIDATION_ERROR',
        );
      }

      logDebug('Successfully fetched and validated entry transfers', {
        entryId,
        count: validated.length,
      });
      return validated;
    } catch (error) {
      if (error instanceof z.ZodError) {
        throw new FPLClientError(
          'Invalid entry transfers format from FPL API',
          undefined,
          'VALIDATION_ERROR',
          error,
        );
      }
      if (error instanceof FPLClientError) {
        throw error;
      }
      throw new FPLClientError(
        'Failed to fetch entry transfers',
        undefined,
        'UNKNOWN_ERROR',
        error instanceof Error ? error : new Error(String(error)),
      );
    }
  }

  async getEntryHistory(entryId: number): Promise<RawFPLEntryHistoryResponse> {
    const url = `${this.baseUrl}/entry/${entryId}/history/`;
    try {
      logDebug('Fetching entry history', { entryId, url });

      const response = await this.request(url);
      if (!response.ok) {
        throw new FPLClientError(
          `HTTP ${response.status}: ${response.statusText}`,
          response.status,
          'HTTP_ERROR',
        );
      }

      const data: unknown = await response.json();

      const validated = EntryHistoryResponseSchema.parse(data);
      logDebug('Successfully fetched and validated entry history', {
        entryId,
        pastSeasons: validated.past.length,
        currentSnapshots: validated.current.length,
      });
      return validated;
    } catch (error) {
      if (error instanceof z.ZodError) {
        throw new FPLClientError(
          'Invalid entry history format from FPL API',
          undefined,
          'VALIDATION_ERROR',
          error,
        );
      }
      if (error instanceof FPLClientError) {
        throw error;
      }
      throw new FPLClientError(
        'Failed to fetch entry history',
        undefined,
        'UNKNOWN_ERROR',
        error instanceof Error ? error : new Error(String(error)),
      );
    }
  }

  async getEntryCup(entryId: number): Promise<RawFPLEntryCupResponse | null> {
    const url = `${this.baseUrl}/entry/${entryId}/cup/`;
    try {
      logDebug('Fetching entry cup', { entryId, url });

      const response = await this.request(url);
      if (response.status === 404) {
        logDebug('Entry cup data unavailable', { entryId });
        return null;
      }
      if (!response.ok) {
        throw new FPLClientError(
          `HTTP ${response.status}: ${response.statusText}`,
          response.status,
          'HTTP_ERROR',
        );
      }

      const data: unknown = await response.json();

      const validated = CupResponseSchema.parse(data);
      logDebug('Successfully fetched and validated entry cup', {
        entryId,
        matchCount: validated.cup_matches.length,
      });
      return validated;
    } catch (error) {
      if (error instanceof z.ZodError) {
        throw new FPLClientError(
          'Invalid entry cup format from FPL API',
          undefined,
          'VALIDATION_ERROR',
          error,
        );
      }
      if (error instanceof FPLClientError) {
        throw error;
      }
      throw new FPLClientError(
        'Failed to fetch entry cup',
        undefined,
        'UNKNOWN_ERROR',
        error instanceof Error ? error : new Error(String(error)),
      );
    }
  }
}

// Export singleton instance
export const fplClient = new FPLClient();
