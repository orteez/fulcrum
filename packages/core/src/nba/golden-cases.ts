import type { GoldenNlCase } from '../nl/golden.js';
import type { PlayerMeta } from '../schema/player.js';
import type { NlNeedsReason, NlParseState } from '../nl/compiler.js';

export type { GoldenNlCase };

/**
 * 31 golden natural-language evaluation cases verifying semantic compiler accuracy against the NBA
 * plugin and the default synthetic roster. They live in the NBA module, not the generic compiler.
 */
export const NBA_GOLDEN_NL_CASES: readonly GoldenNlCase[] = [
  {
    id: 'jokic_with_murray',
    query: 'Jokic with Murray',
    expected: {
      subjectPlayerId: 'nikola_jokic',
      withIds: ['jamal_murray'],
      withoutIds: [],
      minPossessions: 100,
    },
  },
  {
    id: 'jokic_with_murray_wo_gordon_non_garbage',
    query: 'Jokic with Murray without Gordon non-garbage',
    expected: {
      subjectPlayerId: 'nikola_jokic',
      withIds: ['jamal_murray'],
      withoutIds: ['aaron_gordon'],
      minPossessions: 100,
      filter: { type: 'context', flag: 'garbage_time', value: false },
    },
  },
  {
    id: 'jokic_shorthand_w_wo',
    query: 'Joker w/ Murray w/o MPJ',
    expected: {
      subjectPlayerId: 'nikola_jokic',
      withIds: ['jamal_murray'],
      withoutIds: ['michael_porter_jr'],
      minPossessions: 100,
    },
  },
  {
    id: 'jokic_clutch_no_garbage',
    query: 'Nikola Jokic clutch no garbage time',
    expected: {
      subjectPlayerId: 'nikola_jokic',
      withIds: [],
      withoutIds: [],
      minPossessions: 100,
      filter: {
        type: 'group',
        op: 'AND',
        children: [
          { type: 'context', flag: 'garbage_time', value: false },
          { type: 'context', flag: 'clutch', value: true },
        ],
      },
    },
  },
  {
    id: 'jokic_on_off_playoffs',
    query: 'Jokic on/off in the playoffs',
    expected: {
      subjectPlayerId: 'nikola_jokic',
      withIds: [],
      withoutIds: [],
      minPossessions: 100,
      filter: { type: 'context', flag: 'playoffs', value: true },
    },
  },
  {
    id: 'curry_wo_draymond_clutch',
    query: 'Curry without Draymond in clutch',
    expected: {
      subjectPlayerId: 'stephen_curry',
      withIds: [],
      withoutIds: ['draymond_green'],
      minPossessions: 100,
      filter: { type: 'context', flag: 'clutch', value: true },
    },
  },
  {
    id: 'steph_w_draymond_and_wiggins',
    query: 'Steph with Draymond and Wiggins',
    expected: {
      subjectPlayerId: 'stephen_curry',
      withIds: ['draymond_green', 'andrew_wiggins'],
      withoutIds: [],
      minPossessions: 100,
    },
  },
  {
    id: 'curry_wo_draymond_min_200',
    query: 'Curry w/o Draymond min 200 poss',
    expected: {
      subjectPlayerId: 'stephen_curry',
      withIds: [],
      withoutIds: ['draymond_green'],
      minPossessions: 200,
    },
  },
  {
    id: 'tatum_with_white_and_holiday_playoffs',
    query: 'Tatum with White and Holiday playoffs',
    expected: {
      subjectPlayerId: 'jayson_tatum',
      withIds: ['derrick_white', 'jrue_holiday'],
      withoutIds: [],
      minPossessions: 100,
      filter: { type: 'context', flag: 'playoffs', value: true },
    },
  },
  {
    id: 'tatum_wo_brown_vs_top10_def',
    query: 'Jayson Tatum without Jaylen Brown vs top-10 defense',
    expected: {
      subjectPlayerId: 'jayson_tatum',
      withIds: [],
      withoutIds: ['jaylen_brown'],
      minPossessions: 100,
      filter: { type: 'context', flag: 'vs_top10_def', value: true },
    },
  },
  {
    id: 'brown_w_porzingis_reg_season',
    query: 'Jaylen Brown with Porzingis regular season',
    expected: {
      subjectPlayerId: 'jaylen_brown',
      withIds: ['kristaps_porzingis'],
      withoutIds: [],
      minPossessions: 100,
      filter: { type: 'context', flag: 'playoffs', value: false },
    },
  },
  {
    id: 'sga_with_chet_top10_def',
    query: 'SGA with Chet vs top 10 defense',
    expected: {
      subjectPlayerId: 'shai_gilgeous_alexander',
      withIds: ['chet_holmgren'],
      withoutIds: [],
      minPossessions: 100,
      filter: { type: 'context', flag: 'vs_top10_def', value: true },
    },
  },
  {
    id: 'sga_wo_jdub_b2b',
    query: 'Shai without JDub b2b',
    expected: {
      subjectPlayerId: 'shai_gilgeous_alexander',
      withIds: [],
      withoutIds: ['jalen_williams'],
      minPossessions: 100,
      filter: { type: 'context', flag: 'b2b', value: true },
    },
  },
  {
    id: 'murray_wo_jokic_min_150',
    query: 'Murray without Jokic at least 150 possessions',
    expected: {
      subjectPlayerId: 'jamal_murray',
      withIds: [],
      withoutIds: ['nikola_jokic'],
      minPossessions: 150,
    },
  },
  {
    id: 'jokic_trailing_q4',
    query: 'Jokic trailing 4th quarter',
    expected: {
      subjectPlayerId: 'nikola_jokic',
      withIds: [],
      withoutIds: [],
      minPossessions: 100,
      filter: {
        type: 'group',
        op: 'AND',
        children: [
          { type: 'range', field: 'score_diff', max: -1 },
          { type: 'range', field: 'period', min: 4, max: 4 },
        ],
      },
    },
  },
  {
    id: 'curry_down_5_q4',
    query: 'Curry down 5+ in Q4',
    expected: {
      subjectPlayerId: 'stephen_curry',
      withIds: [],
      withoutIds: [],
      minPossessions: 100,
      filter: {
        type: 'group',
        op: 'AND',
        children: [
          { type: 'range', field: 'score_diff', max: -5 },
          { type: 'range', field: 'period', min: 4, max: 4 },
        ],
      },
    },
  },
  {
    id: 'tatum_within_5_non_garbage',
    query: 'Tatum within 5 non-garbage',
    expected: {
      subjectPlayerId: 'jayson_tatum',
      withIds: [],
      withoutIds: [],
      minPossessions: 100,
      filter: {
        type: 'group',
        op: 'AND',
        children: [
          { type: 'context', flag: 'garbage_time', value: false },
          { type: 'range', field: 'score_diff', min: -5, max: 5 },
        ],
      },
    },
  },
  {
    id: 'sga_up_10_rest_adv',
    query: 'SGA up 10+ rest advantage',
    expected: {
      subjectPlayerId: 'shai_gilgeous_alexander',
      withIds: [],
      withoutIds: [],
      minPossessions: 100,
      filter: {
        type: 'group',
        op: 'AND',
        children: [
          { type: 'context', flag: 'rest_adv', value: true },
          { type: 'range', field: 'score_diff', min: 10 },
        ],
      },
    },
  },
  {
    id: 'jokic_since_jan_2026',
    query: 'Jokic with Gordon since Jan 2026',
    expected: {
      subjectPlayerId: 'nikola_jokic',
      withIds: ['aaron_gordon'],
      withoutIds: [],
      minPossessions: 100,
      filter: { type: 'date_range', start: '2026-01-01' },
    },
  },
  {
    id: 'jokic_home_games',
    query: 'Jokic with Murray at home',
    expected: {
      subjectPlayerId: 'nikola_jokic',
      withIds: ['jamal_murray'],
      withoutIds: [],
      minPossessions: 100,
      filter: { type: 'context', flag: 'home', value: true },
    },
  },
  {
    id: 'jokic_road_games',
    query: 'Jokic on the road',
    expected: {
      subjectPlayerId: 'nikola_jokic',
      withIds: [],
      withoutIds: [],
      minPossessions: 100,
      filter: { type: 'context', flag: 'home', value: false },
    },
  },
  {
    id: 'jokic_season',
    query: 'Jokic with Murray 2025-26 season',
    expected: {
      subjectPlayerId: 'nikola_jokic',
      withIds: ['jamal_murray'],
      withoutIds: [],
      minPossessions: 100,
      filter: { type: 'season', seasons: ['2025-26'] },
    },
  },
  {
    id: 'jokic_two_seasons',
    query: 'Jokic in 2024-25 and 2025-26',
    expected: {
      subjectPlayerId: 'nikola_jokic',
      withIds: [],
      withoutIds: [],
      minPossessions: 100,
      filter: { type: 'season', seasons: ['2024-25', '2025-26'] },
    },
  },
  {
    id: 'jokic_excluding_season',
    query: 'Jokic excluding the 2024-25 season',
    expected: {
      subjectPlayerId: 'nikola_jokic',
      withIds: [],
      withoutIds: [],
      minPossessions: 100,
      filter: { type: 'not', child: { type: 'season', seasons: ['2024-25'] } },
    },
  },
  {
    id: 'curry_after_iso_date',
    query: 'Curry with Kuminga after 2026-02-01',
    expected: {
      subjectPlayerId: 'stephen_curry',
      withIds: ['jonathan_kuminga'],
      withoutIds: [],
      minPossessions: 100,
      filter: { type: 'date_range', start: '2026-02-01' },
    },
  },
  {
    id: 'tatum_with_kp_vs_top10_off',
    query: 'Tatum with KP vs top-10 offense',
    expected: {
      subjectPlayerId: 'jayson_tatum',
      withIds: ['kristaps_porzingis'],
      withoutIds: [],
      minPossessions: 100,
      filter: { type: 'context', flag: 'vs_top10_off', value: true },
    },
  },
  {
    id: 'chet_with_caruso_no_garbage',
    query: 'Chet with Caruso exclude garbage time',
    expected: {
      subjectPlayerId: 'chet_holmgren',
      withIds: ['alex_caruso'],
      withoutIds: [],
      minPossessions: 100,
      filter: { type: 'context', flag: 'garbage_time', value: false },
    },
  },
  {
    id: 'draymond_wo_curry_min_120',
    query: 'Draymond minus Curry 120+ poss',
    expected: {
      subjectPlayerId: 'draymond_green',
      withIds: [],
      withoutIds: ['stephen_curry'],
      minPossessions: 120,
    },
  },
  {
    id: 'jokic_second_half_postseason',
    query: 'Jokic postseason 2nd half',
    expected: {
      subjectPlayerId: 'nikola_jokic',
      withIds: [],
      withoutIds: [],
      minPossessions: 100,
      filter: {
        type: 'group',
        op: 'AND',
        children: [
          { type: 'context', flag: 'playoffs', value: true },
          { type: 'range', field: 'period', min: 3 },
        ],
      },
    },
  },
  {
    id: 'white_with_holiday_non_garbage_top10_off',
    query: 'Derrick White with Jrue no garbage elite offense',
    expected: {
      subjectPlayerId: 'derrick_white',
      withIds: ['jrue_holiday'],
      withoutIds: [],
      minPossessions: 100,
      filter: {
        type: 'group',
        op: 'AND',
        children: [
          { type: 'context', flag: 'garbage_time', value: false },
          { type: 'context', flag: 'vs_top10_off', value: true },
        ],
      },
    },
  },
  {
    id: 'sga_with_dort_without_chet_playoffs',
    query: 'SGA w/ Dort w/o Chet playoffs',
    expected: {
      subjectPlayerId: 'shai_gilgeous_alexander',
      withIds: ['luguentz_dort'],
      withoutIds: ['chet_holmgren'],
      minPossessions: 100,
      filter: { type: 'context', flag: 'playoffs', value: true },
    },
  },
] as const;

/**
 * Roster additions used only by transparency cases to create genuinely ambiguous bare aliases
 * ("Murray" = Jamal or Keegan, "Brown" = Jaylen or Bruce).
 */
export const NL_AMBIGUITY_FIXTURE_PLAYERS: readonly PlayerMeta[] = [
  { id: 'keegan_murray', sport: 'nba', name: 'Keegan Murray', shortName: 'K. Murray', teamId: 'sac', position: 'PF', jersey: 13, aliases: [], archetype: 'Wing' },
  { id: 'bruce_brown', sport: 'nba', name: 'Bruce Brown', shortName: 'B. Brown', teamId: 'tor', position: 'SG', jersey: 11, aliases: [], archetype: 'Guard' },
];

export interface NlTransparencyCase {
  id: string;
  query: string;
  /** Append `NL_AMBIGUITY_FIXTURE_PLAYERS` to the roster for this case. */
  withAmbiguityFixture?: boolean;
  expected: {
    state: NlParseState;
    needs?: NlNeedsReason;
    /** Whether an executable AST must be produced. */
    hasAst: boolean;
    unmatched?: string[];
    /** Substring that must appear in at least one warning. */
    warningIncludes?: string;
    suggestion?: { kind: 'ambiguous_alias' | 'possible_typo'; text: string; candidateIds: string[] };
    withIds?: string[];
    withoutIds?: string[];
    defaultsUsed?: string[];
  };
}

/**
 * Cases that pin the NL transparency contract: never silently default a subject, report unrecognized
 * words, ask on ambiguous aliases, and warn when a connector hides the WITH/W/O decision.
 */
export const NL_TRANSPARENCY_CASES: readonly NlTransparencyCase[] = [
  {
    id: 'clear_full_query',
    query: 'Jokic with Murray without Gordon non-garbage min 120 poss',
    expected: { state: 'clear', hasAst: true, unmatched: [], withIds: ['jamal_murray'], withoutIds: ['aaron_gordon'], defaultsUsed: [] },
  },
  {
    id: 'clear_defaults_min_possessions',
    query: 'Jokic on/off',
    expected: { state: 'clear', hasAst: true, unmatched: [], defaultsUsed: ['minPossessions'] },
  },
  {
    id: 'no_player_needs_subject',
    query: 'clutch non-garbage splits',
    expected: { state: 'needs_input', needs: 'needs_subject', hasAst: false, warningIncludes: 'No player name recognized' },
  },
  {
    id: 'typo_subject_needs_subject_with_suggestion',
    query: 'Gordn with Murray',
    expected: {
      state: 'needs_input',
      needs: 'needs_subject',
      hasAst: false,
      suggestion: { kind: 'possible_typo', text: 'gordn', candidateIds: ['aaron_gordon'] },
    },
  },
  {
    id: 'typo_teammate_is_reported',
    query: 'Jokic with Murray without Gordn',
    expected: {
      state: 'check_parse',
      hasAst: true,
      unmatched: ['gordn'],
      warningIncludes: 'Did you mean Gordon',
      suggestion: { kind: 'possible_typo', text: 'gordn', candidateIds: ['aaron_gordon'] },
      withIds: ['jamal_murray'],
      withoutIds: [],
    },
  },
  {
    id: 'unknown_word_is_reported',
    query: 'Jokic with Murray banana',
    expected: { state: 'check_parse', hasAst: true, unmatched: ['banana'], warningIncludes: 'Ignored "banana"' },
  },
  {
    id: 'ambiguous_bare_murray',
    query: 'Jokic with Murray',
    withAmbiguityFixture: true,
    expected: {
      state: 'needs_input',
      needs: 'ambiguous_player',
      hasAst: false,
      suggestion: { kind: 'ambiguous_alias', text: 'murray', candidateIds: ['jamal_murray', 'keegan_murray'] },
    },
  },
  {
    id: 'ambiguous_bare_brown_subject',
    query: 'Brown without Tatum',
    withAmbiguityFixture: true,
    expected: {
      state: 'needs_input',
      needs: 'ambiguous_player',
      hasAst: false,
      suggestion: { kind: 'ambiguous_alias', text: 'brown', candidateIds: ['jaylen_brown', 'bruce_brown'] },
    },
  },
  {
    id: 'full_name_disambiguates',
    query: 'Jokic with Jamal Murray',
    withAmbiguityFixture: true,
    expected: { state: 'clear', hasAst: true, withIds: ['jamal_murray'], withoutIds: [] },
  },
  {
    id: 'neutral_connector_vs_warns',
    query: 'Jokic vs Murray',
    expected: { state: 'check_parse', hasAst: true, warningIncludes: 'does not say with or without', withIds: ['jamal_murray'] },
  },
  {
    id: 'bare_adjacency_warns',
    query: 'Jokic Murray',
    expected: { state: 'check_parse', hasAst: true, warningIncludes: 'No with/without cue', withIds: ['jamal_murray'] },
  },
];

/** @deprecated Sport-specific; use `NBA_GOLDEN_NL_CASES`. Kept so apps/web tests keep compiling during migration. */
export const GOLDEN_NL_CASES = NBA_GOLDEN_NL_CASES;
