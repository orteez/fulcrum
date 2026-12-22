import { collectFilterPlayerIds, type PresetQuery } from '@fulcrum/core';

export const NBA_PRESET_QUERIES: readonly PresetQuery[] = [
  {
    id: 'jokic_murray_no_gordon',
    label: 'Jokic w/ Murray, w/o Gordon',
    description: 'How Jokic’s shot diet & NetRtg shift alongside Murray without AG’s dunker-spot gravity.',
    nlQuery: 'Jokic with Murray without Gordon non-garbage',
    ast: {
      version: 1,
      sport: 'nba',
      subjectPlayerId: 'nikola_jokic',
      wowy: {
        withIds: ['jamal_murray'],
        withoutIds: ['aaron_gordon'],
      },
      filter: { type: 'context', flag: 'garbage_time', value: false },
      minPossessions: 100,
      customMetrics: [
        {
          id: 'luckGap',
          label: 'Off Luck Δ',
          expression: 'offRtg - xOffRtg',
          format: 'signed',
        },
      ],
      meta: {
        title: 'Jokic w/ Murray, w/o Gordon (Non-Garbage)',
        nlQuery: 'Jokic with Murray without Gordon non-garbage',
      },
    },
  },
  {
    id: 'curry_wo_draymond',
    label: 'Curry w/o Draymond',
    description: 'Off-ball relocation shift when Curry plays without Draymond Green orchestrating.',
    nlQuery: 'Curry without Draymond non-garbage',
    ast: {
      version: 1,
      sport: 'nba',
      subjectPlayerId: 'stephen_curry',
      wowy: {
        withIds: [],
        withoutIds: ['draymond_green'],
      },
      filter: { type: 'context', flag: 'garbage_time', value: false },
      minPossessions: 100,
      customMetrics: [],
      meta: {
        title: 'Curry w/o Draymond Green',
        nlQuery: 'Curry without Draymond non-garbage',
      },
    },
  },
  {
    id: 'tatum_white_holiday',
    label: 'Tatum w/ White & Holiday',
    description: 'Boston’s elite two-way perimeter lock unit against non-garbage lineups.',
    nlQuery: 'Tatum with White and Holiday non-garbage',
    ast: {
      version: 1,
      sport: 'nba',
      subjectPlayerId: 'jayson_tatum',
      wowy: {
        withIds: ['derrick_white', 'jrue_holiday'],
        withoutIds: [],
      },
      filter: { type: 'context', flag: 'garbage_time', value: false },
      minPossessions: 100,
      customMetrics: [],
      meta: {
        title: 'Tatum w/ White & Holiday',
        nlQuery: 'Tatum with White and Holiday non-garbage',
      },
    },
  },
  {
    id: 'sga_chet_top10_def',
    label: 'SGA w/ Chet (vs Top-10 Def)',
    description: 'Rim-vs-midrange shot diet shift when Chet stretches elite defenses.',
    nlQuery: 'SGA with Chet vs top-10 defense',
    ast: {
      version: 1,
      sport: 'nba',
      subjectPlayerId: 'shai_gilgeous_alexander',
      wowy: {
        withIds: ['chet_holmgren'],
        withoutIds: [],
      },
      filter: { type: 'context', flag: 'vs_top10_def', value: true },
      minPossessions: 100,
      customMetrics: [],
      meta: {
        title: 'SGA w/ Chet vs Top-10 Defenses',
        nlQuery: 'SGA with Chet vs top-10 defense',
      },
    },
  },
  {
    id: 'jokic_on_off',
    label: 'Jokic On vs Off',
    description: 'Full-season Denver on-court vs off-court offensive engine and luck-adjusted splits.',
    nlQuery: 'Jokic on/off non-garbage',
    ast: {
      version: 1,
      sport: 'nba',
      subjectPlayerId: 'nikola_jokic',
      wowy: {
        withIds: [],
        withoutIds: [],
      },
      filter: { type: 'context', flag: 'garbage_time', value: false },
      minPossessions: 100,
      customMetrics: [],
      meta: {
        title: 'Jokic On vs Off (Non-Garbage)',
        nlQuery: 'Jokic on/off non-garbage',
      },
    },
  },
];

/** Example questions per sport module; a sport without curated presets simply has none. */
const PRESETS_BY_SPORT: Readonly<Record<string, readonly PresetQuery[]>> = {
  nba: NBA_PRESET_QUERIES,
};

export function presetsForSport(sportId: string): readonly PresetQuery[] {
  return PRESETS_BY_SPORT[sportId] ?? [];
}

/**
 * The presets the loaded dataset can actually answer: every player a preset names (subject, WITH/WITHOUT,
 * lineup filters) must be on the roster, so an ingested dataset never lands on an unknown-player 400.
 */
export function presetsForRoster(sportId: string, playerIds: ReadonlySet<string>): PresetQuery[] {
  return presetsForSport(sportId).filter(({ ast }) =>
    [ast.subjectPlayerId, ...ast.wowy.withIds, ...ast.wowy.withoutIds, ...collectFilterPlayerIds(ast.filter)].every((id) =>
      playerIds.has(id),
    ),
  );
}
