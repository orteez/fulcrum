import type { DuckDBInstance } from '@duckdb/node-api';
import {
  paceFromTotals,
  ratingPer100,
  regulationDurationSec,
  type FingerprintMetricId,
  type PlayerLeagueBaseline,
  type PlayerMeta,
  type SportPlugin,
} from '@fulcrum/core';
import { runQueryAll } from '../governor.js';
import { RIBBON_GAME_WINDOW } from './constants.js';
import { num, str } from './util.js';

const SHOT_DIET_SQL = `
  SUM(CASE WHEN shot_zone = 'rim' THEN 1 ELSE 0 END) AS rim,
  SUM(CASE WHEN shot_zone = 'paint' THEN 1 ELSE 0 END) AS paint,
  SUM(CASE WHEN shot_zone IN ('mid_left', 'mid_right') THEN 1 ELSE 0 END) AS mid,
  SUM(CASE WHEN shot_zone IN ('corner_3_left', 'corner_3_right') THEN 1 ELSE 0 END) AS c3,
  SUM(CASE WHEN shot_zone = 'atb_3' THEN 1 ELSE 0 END) AS atb3`;

/**
 * Boot-time league baselines: the population the Outlier Fingerprint percentiles are measured
 * against, plus the per-team ribbon game windows used to canonicalise cache keys. Every scan runs
 * on its own isolated connection (`runQueryAll`, ADR-0007).
 */
export class BaselineLoader {
  constructor(
    private readonly instance: DuckDBInstance,
    private readonly plugin: SportPlugin,
  ) {}

  /** League-wide per-player metric baselines (4 isolated scans, run concurrently). */
  async loadPlayerBaselines(players: readonly PlayerMeta[]): Promise<PlayerLeagueBaseline[]> {
    const [offBaseRes, defBaseRes, shotBaseRes, teamDietRes] = await Promise.all([
      runQueryAll(
        this.instance,
        `
        SELECT pid AS player_id,
          SUM(possessions) AS poss,
          SUM(duration_sec) AS dur,
          SUM(points) AS pts,
          SUM(expected_points) AS xpts,
          SUM(fga) AS fga,
          SUM(fgm) AS fgm,
          SUM(fg3m) AS fg3m,
          SUM(fta) AS fta
        FROM (SELECT UNNEST(offense_ids) AS pid, possessions, duration_sec, points, expected_points, fga, fgm, fg3m, fta FROM stints)
        GROUP BY pid
      `,
      ),
      runQueryAll(
        this.instance,
        `
        SELECT pid AS player_id,
          SUM(possessions) AS poss,
          SUM(duration_sec) AS dur,
          SUM(points) AS pts,
          SUM(expected_points) AS xpts
        FROM (SELECT UNNEST(defense_ids) AS pid, possessions, duration_sec, points, expected_points FROM stints)
        GROUP BY pid
      `,
      ),
      runQueryAll(
        this.instance,
        `
        SELECT actor_id AS player_id,
          COUNT(*) AS shots,${SHOT_DIET_SQL}
        FROM events
        WHERE event_type IN ('shot_2', 'shot_3')
        GROUP BY actor_id
      `,
      ),
      // Team on-court shot diet per player: the comparable baseline for ON/OFF (team-scope) splits.
      runQueryAll(
        this.instance,
        `
        SELECT pid AS player_id,
          COUNT(*) AS shots,${SHOT_DIET_SQL}
        FROM (
          SELECT UNNEST(offense_ids) AS pid, shot_zone FROM events WHERE event_type IN ('shot_2', 'shot_3')
        )
        GROUP BY pid
      `,
      ),
    ]);

    const byPlayer = (res: typeof offBaseRes) =>
      new Map(res.getRowObjects().map((r) => [str(r['player_id']), r]));
    const offMap = byPlayer(offBaseRes);
    const defMap = byPlayer(defBaseRes);
    const shotMap = byPlayer(shotBaseRes);
    const teamDietMap = byPlayer(teamDietRes);
    const regulationSec = regulationDurationSec(this.plugin);

    return players.map((p) => {
      const o = offMap.get(p.id);
      const d = defMap.get(p.id);
      const s = shotMap.get(p.id);

      const offPoss = num(o?.['poss']);
      const defPoss = num(d?.['poss']);
      const offPts = num(o?.['pts']);
      const offXPts = num(o?.['xpts']);
      const defPts = num(d?.['pts']);
      const defXPts = num(d?.['xpts']);
      const fga = num(o?.['fga']);
      const fgm = num(o?.['fgm']);
      const fg3m = num(o?.['fg3m']);
      const fta = num(o?.['fta']);
      const dur = num(o?.['dur']) + num(d?.['dur']);

      const offRtg = ratingPer100(offPts, offPoss);
      const xOffRtg = ratingPer100(offXPts, offPoss);
      const defRtg = ratingPer100(defPts, defPoss);
      const xDefRtg = ratingPer100(defXPts, defPoss);
      const tsa = fga + 0.44 * fta;
      const shots = num(s?.['shots']);
      const t = teamDietMap.get(p.id);
      const teamShots = num(t?.['shots']);
      const teamShare = (k: string) => (teamShots > 0 ? num(t?.[k]) / teamShots : 0);

      const metrics: Record<FingerprintMetricId, number> = {
        netRtg: offRtg - defRtg,
        offRtg,
        defRtg,
        xNetRtg: xOffRtg - xDefRtg,
        xOffRtg,
        xDefRtg,
        pace: paceFromTotals(offPoss, defPoss, dur, regulationSec),
        tsPct: tsa > 0 ? offPts / (2 * tsa) : 0,
        efgPct: fga > 0 ? (fgm + 0.5 * fg3m) / fga : 0,
        luckOffDelta: offRtg - xOffRtg,
        shotShare: fga > 0 ? shots / fga : 0,
        rimFreq: shots > 0 ? num(s?.['rim']) / shots : 0,
        paintFreq: shots > 0 ? num(s?.['paint']) / shots : 0,
        midFreq: shots > 0 ? num(s?.['mid']) / shots : 0,
        corner3Freq: shots > 0 ? num(s?.['c3']) / shots : 0,
        atb3Freq: shots > 0 ? num(s?.['atb3']) / shots : 0,
      };
      return {
        playerId: p.id,
        metrics,
        teamShotDiet: {
          rimFreq: teamShare('rim'),
          paintFreq: teamShare('paint'),
          midFreq: teamShare('mid'),
          corner3Freq: teamShare('c3'),
          atb3Freq: teamShare('atb3'),
        },
        sample: { possessions: offPoss, fga, shots },
      };
    });
  }

  /**
   * Games a team's ribbon can ever select (its latest `RIBBON_GAME_WINDOW`). Used to canonicalise
   * the ribbon cache key: any requested gameId outside this set resolves to the same default
   * selection, so it must not mint a distinct cache entry.
   */
  async loadRibbonGameIds(): Promise<Map<string, Set<string>>> {
    const res = await runQueryAll(
      this.instance,
      `
      SELECT team_id, game_id FROM (
        SELECT team_id, game_id,
          ROW_NUMBER() OVER (PARTITION BY team_id ORDER BY game_date DESC, game_id DESC) AS rn
        FROM (SELECT DISTINCT offense_team_id AS team_id, game_id, game_date FROM stints)
      ) WHERE rn <= ${RIBBON_GAME_WINDOW}
    `,
    );
    const teamRibbonGameIds = new Map<string, Set<string>>();
    for (const r of res.getRowObjects()) {
      const team = str(r['team_id']);
      const set = teamRibbonGameIds.get(team) ?? new Set<string>();
      set.add(str(r['game_id']));
      teamRibbonGameIds.set(team, set);
    }
    return teamRibbonGameIds;
  }
}
