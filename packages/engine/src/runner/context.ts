import {
  formatAstFootnote,
  getSportPlugin,
  type PlayerMeta,
  type QueryAST,
  type SportPlugin,
  type TeamMeta,
} from '@fulcrum/core';
import { UnknownEntityError } from '../errors.js';

/** Immutable id -> entity lookups over the dataset's teams and players. */
export class EntityIndex {
  private readonly playerMap: Map<string, PlayerMeta>;
  private readonly teamMap: Map<string, TeamMeta>;

  constructor(
    readonly players: readonly PlayerMeta[],
    readonly teams: readonly TeamMeta[],
  ) {
    this.playerMap = new Map(players.map((p) => [p.id, p]));
    this.teamMap = new Map(teams.map((t) => [t.id, t]));
  }

  player(id: string): PlayerMeta | undefined {
    return this.playerMap.get(id);
  }

  team(id: string): TeamMeta | undefined {
    return this.teamMap.get(id);
  }

  /** Short display name for cohort labels; unknown ids display as themselves. */
  shortName(id: string): string {
    return this.playerMap.get(id)?.shortName ?? id;
  }

  roster(teamId: string): PlayerMeta[] {
    return this.players.filter((p) => p.teamId === teamId);
  }
}

/** Everything `query`, `chemistry` and `ribbons` resolve identically from a validated AST. */
export interface QueryContext {
  ast: QueryAST;
  plugin: SportPlugin;
  subject: PlayerMeta;
  team: TeamMeta;
  /** Subject's team roster (dataset order). */
  teamPlayers: PlayerMeta[];
  shortName: (id: string) => string;
  /** Human-readable AST footnote, resolved against the full player list. */
  footnote: () => string;
}

/**
 * Single resolution point for sport plugin, subject player and subject team. Throws
 * `UnknownEntityError` (never a bare `Error`) so the API maps it once: unknown subject -> 400,
 * dangling team -> dataset fault.
 */
export function resolveContext(index: EntityIndex, ast: QueryAST, datasetSport?: string): QueryContext {
  const plugin = getSportPlugin(ast.sport);
  if (datasetSport !== undefined && ast.sport !== datasetSport) {
    // Client input fault (400). Typed as an unknown player: no player of that sport exists in this dataset.
    throw new UnknownEntityError(
      'player',
      ast.subjectPlayerId,
      `Query sport does not match this dataset; its sport is "${datasetSport}"`,
    );
  }
  const subject = index.player(ast.subjectPlayerId);
  if (!subject) {
    throw new UnknownEntityError('player', ast.subjectPlayerId, `Unknown subjectPlayerId "${ast.subjectPlayerId}"`);
  }
  const team = index.team(subject.teamId);
  if (!team) {
    throw new UnknownEntityError('team', subject.teamId, `Unknown teamId "${subject.teamId}" for player "${subject.id}"`);
  }
  return {
    ast,
    plugin,
    subject,
    team,
    teamPlayers: index.roster(team.id),
    shortName: (id) => index.shortName(id),
    footnote: () => formatAstFootnote(ast, index.players, plugin),
  };
}

/** Earliest and latest non-empty ISO date among the given values (null when none). */
export function dateExtent(mins: unknown[], maxes: unknown[]): { start: string | null; end: string | null } {
  const valid = (vs: unknown[]) => vs.filter((v): v is string => typeof v === 'string' && v.length > 0).sort();
  return { start: valid(mins)[0] ?? null, end: valid(maxes).pop() ?? null };
}
