/**
 * Which games count for a player on a team (ADR-0028), derived from appearances. Pure: the loader feeds it
 * distinct (player, team, game) rows; the reference oracle derives the same thing independently.
 */

export interface TeamGame {
  teamId: string;
  season: string;
  gameId: string;
  gameDate: string;
}

export interface Appearance extends TeamGame {
  playerId: string;
}

interface Rostered {
  id: string;
  teamId: string;
}

const byTime = (a: TeamGame, b: TeamGame) =>
  a.gameDate.localeCompare(b.gameDate) || a.gameId.localeCompare(b.gameId);

export class TenureIndex {
  private readonly appearances = new Map<string, Appearance[]>();
  private readonly schedule = new Map<string, TeamGame[]>();
  private readonly memo = new Map<string, readonly string[] | null>();

  constructor(appearances: readonly Appearance[] = [], teamGames: readonly TeamGame[] = []) {
    for (const a of appearances) {
      const list = this.appearances.get(a.playerId);
      if (list) list.push(a);
      else this.appearances.set(a.playerId, [a]);
    }
    for (const list of this.appearances.values()) list.sort(byTime);
    for (const g of teamGames) {
      const list = this.schedule.get(g.teamId);
      if (list) list.push(g);
      else this.schedule.set(g.teamId, [g]);
    }
    for (const list of this.schedule.values()) list.sort(byTime);
  }

  hasAppeared(playerId: string): boolean {
    return this.appearances.has(playerId);
  }

  /** The roster team, unless the player has only ever been seen elsewhere (then the latest such team). */
  analysedTeamId(player: Rostered): string {
    const apps = this.appearances.get(player.id);
    if (!apps || apps.some((a) => a.teamId === player.teamId)) return player.teamId;
    return apps[apps.length - 1]!.teamId;
  }

  /**
   * The player's tenure games with `teamId`, oldest first; `null` means every game of the team (no
   * restriction needed), which is the case for anyone who never changed teams.
   */
  gameIds(player: Rostered, teamId: string): readonly string[] | null {
    const key = `${player.id}|${teamId}`;
    let cached = this.memo.get(key);
    if (cached === undefined) {
      cached = this.derive(player, teamId);
      this.memo.set(key, cached);
    }
    return cached;
  }

  /** True when the player was in this team's lineup at least once within `gameIds` (`null` = any game). */
  playedFor(playerId: string, teamId: string, gameIds: ReadonlySet<string> | null): boolean {
    return (this.appearances.get(playerId) ?? []).some(
      (a) => a.teamId === teamId && (gameIds === null || gameIds.has(a.gameId)),
    );
  }

  private derive(player: Rostered, teamId: string): readonly string[] | null {
    const apps = this.appearances.get(player.id);
    if (!apps) return null;
    const games = this.schedule.get(teamId) ?? [];

    // Per season, runs of consecutive appearances for one team.
    const seasons = new Map<string, Array<{ teamId: string; first: Appearance; last: Appearance }>>();
    for (const a of apps) {
      const runs = seasons.get(a.season) ?? [];
      const run = runs[runs.length - 1];
      if (run && run.teamId === a.teamId) run.last = a;
      else runs.push({ teamId: a.teamId, first: a, last: a });
      seasons.set(a.season, runs);
    }
    const latest = apps[apps.length - 1]!;

    const tenure = games.filter((g) => {
      const runs = seasons.get(g.season);
      return runs?.some((run, i) => {
        if (run.teamId !== teamId) return false;
        const followed = i < runs.length - 1 || (run.last === latest && player.teamId !== teamId);
        return (i === 0 || byTime(g, run.first) >= 0) && (!followed || byTime(g, run.last) <= 0);
      });
    });
    return tenure.length === games.length ? null : tenure.map((g) => g.gameId);
  }
}
