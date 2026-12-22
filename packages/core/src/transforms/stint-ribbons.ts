import type { PlayerMeta, TeamMeta } from '../schema/player.js';

export interface StintRibbonSegment {
  stintId: string;
  gameId: string;
  gameDate: string;
  period: number;
  /** Seconds elapsed in the game (0..regulation length for regulation, see `regulationDurationSec`) */
  startSec: number;
  endSec: number;
  durationSec: number;
  possessions: number;
  /** Real defensive possessions of the paired opposing stint (can differ from `possessions`). */
  defPossessions: number;
  pace: number;
  offRtg: number;
  /** Null when the paired defensive stint has zero possessions (no rating, not an invented one). */
  defRtg: number | null;
  netRtg: number | null;
  scoreDiff: number;
  lineupIds: string[];
  matchesCohortA: boolean;
  contextFlags: string[];
}

export interface ContinuitySpan {
  startSec: number;
  endSec: number;
  matchesCohortA: boolean;
}

export interface LineupContinuityBand {
  playerId: string;
  shortName: string;
  position: string;
  spans: ContinuitySpan[];
  totalSec: number;
}

export interface SeasonRibbonGame {
  gameId: string;
  gameDate: string;
  opponentAbbr: string;
  isPlayoffs: boolean;
  possessions: number;
  pace: number;
  netRtg: number;
  cohortAPoss: number;
  cohortANetRtg: number | null;
}

export interface StintRibbonData {
  team: TeamMeta;
  subjectPlayerId: string;
  selectedGameId: string | null;
  availableGames: SeasonRibbonGame[];
  gameSegments: StintRibbonSegment[];
  continuityBands: LineupContinuityBand[];
  seasonGames: SeasonRibbonGame[];
  queryTimeMs: number;
  footnote: string;
}

/**
 * Merges contiguous stint segments where each rotation player remains on court
 * into horizontal continuity bands for the stacked Stint Ribbons timeline.
 */
export function computeLineupContinuityBands(
  segments: readonly StintRibbonSegment[],
  teamPlayers: readonly PlayerMeta[],
): LineupContinuityBand[] {
  const sorted = [...segments].sort((a, b) => a.startSec - b.startSec);

  return teamPlayers.map((player) => {
    const spans: ContinuitySpan[] = [];
    let totalSec = 0;

    for (const seg of sorted) {
      if (!seg.lineupIds.includes(player.id)) continue;
      totalSec += seg.durationSec;

      const last = spans[spans.length - 1];
      // Merge adjacent spans if gap <= 12s and same Cohort A match flag
      if (last && seg.startSec - last.endSec <= 12 && last.matchesCohortA === seg.matchesCohortA) {
        last.endSec = Math.max(last.endSec, seg.endSec);
      } else {
        spans.push({
          startSec: seg.startSec,
          endSec: seg.endSec,
          matchesCohortA: seg.matchesCohortA,
        });
      }
    }

    return {
      playerId: player.id,
      shortName: player.shortName,
      position: player.position,
      spans,
      totalSec,
    };
  });
}
