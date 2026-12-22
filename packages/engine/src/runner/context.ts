import {
  formatAstFootnote,
  getSportPlugin,
  type PlayerMeta,
  type QueryAST,
  type SportPlugin,
  type TeamMeta,
} from '@fulcrum/core';
import { UnknownEntityError } from '../errors.js';
import { coveredAst, coveredPlugin, type DatasetCoverage } from './coverage.js';
import { TenureIndex } from './tenure.js';

/** Immutable id -> entity lookups over the dataset's teams and players. */
export class EntityIndex {
  private readonly playerMap: Map<string, PlayerMeta>;
  private readonly teamMap: Map<string, TeamMeta>;

  constructor(
    readonly players: readonly PlayerMeta[],
    readonly teams: readonly TeamMeta[],
    readonly tenure: TenureIndex = new TenureIndex(),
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

  /**
   * Players who were on `teamId` within `gameIds` (departed ones included), plus its rostered players who
   * have never appeared for anyone. Dataset order.
   */
  teammates(teamId: string, gameIds: readonly string[] | null): PlayerMeta[] {
    const games = gameIds === null ? null : new Set(gameIds);
    return this.players.filter((p) =>
      this.tenure.hasAppeared(p.id) ? this.tenure.playedFor(p.id, teamId, games) : p.teamId === teamId,
    );
  }
}

/** Everything `query`, `chemistry` and `ribbons` resolve identically from a validated AST. */
export interface QueryContext {
  /** The AST SQL is generated from: unrecorded-flag filters already match nothing (ADR-0029). */
  ast: QueryAST;
  plugin: SportPlugin;
  subject: PlayerMeta;
  team: TeamMeta;
  /** The subject's tenure games with `team`; `null` = all of the team's games (ADR-0028). */
  gameIds: readonly string[] | null;
  /** Teammates during that tenure (dataset order). */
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
export function resolveContext(
  index: EntityIndex,
  ast: QueryAST,
  datasetSport?: string,
  coverage: DatasetCoverage = { seasons: [], recordedFlags: new Set() },
): QueryContext {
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
  const teamId = index.tenure.analysedTeamId(subject);
  const team = index.team(teamId);
  if (!team) {
    throw new UnknownEntityError('team', teamId, `Unknown teamId "${teamId}" for player "${subject.id}"`);
  }
  const gameIds = index.tenure.gameIds(subject, team.id);
  return {
    ast: coveredAst(ast, plugin, coverage),
    plugin: coveredPlugin(plugin, coverage),
    subject,
    team,
    gameIds,
    teamPlayers: index.teammates(team.id, gameIds),
    shortName: (id) => index.shortName(id),
    footnote: () => formatAstFootnote(ast, index.players, plugin),
  };
}

/** Earliest and latest non-empty ISO date among the given values (null when none). */
export function dateExtent(mins: unknown[], maxes: unknown[]): { start: string | null; end: string | null } {
  const valid = (vs: unknown[]) => vs.filter((v): v is string => typeof v === 'string' && v.length > 0).sort();
  return { start: valid(mins)[0] ?? null, end: valid(maxes).pop() ?? null };
}
