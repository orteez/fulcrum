# ADR-0028: Player Identity Across Teams (Tenure per Team and Season)

- **Status:** Accepted
- **Date:** 2026-12-21
- **Deciders:** Fulcrum Engineering
- **Areas:** cohort-engine, real-data

## Context

A player carried one `teamId`, used both as "who they play for now" and as "whose games count". "ON" predicates were `list_has(ids, subject)` with no team predicate, while "OFF" and ON/OFF shot predicates were restricted to that one team. For a player traded midseason (simulated: Murray DEN to BOS) ON mixed 3,476 Denver with 4,395 Boston possessions, the card showed 6,142 FGA against 3,436 court shots, and 93% of OFF possessions predated the player's arrival. The reference oracle mirrored the same convention, so parity tests could not see it.

## Decision

1. **`players.teamId` means the player's current roster team.** It chooses the default team to analyse and how the player is listed. It is never evidence of which games they played or could have played.
2. **Tenure is derived from appearances**, per (player, team, season), at load (`engine/src/runner/tenure.ts`). An appearance is a stint with the player in the lineup of that team. Within a season the appearances, ordered by (date, game id), form runs per team. A run for team T covers T's games:
   - from the run's first appearance if another team's run precedes it, else from the start of the season;
   - to the run's last appearance if another team's run follows it, else to the end of the season. The last run also counts as followed when the roster `teamId` is a different team (traded, not yet seen with the new one).
3. **DNP games.** A game missed inside a run, or before the first / after the last appearance on a side with no other team, belongs to the tenure (it is exactly the "OFF" sample). Games between the last appearance for one team and the first for the next belong to neither: the trade date is unknown.
4. **Seasons without an appearance** are not part of any tenure. A player who **never appears at all** falls back to every game of the roster team (ON is empty; unchanged behaviour).
5. **Which team is analysed:** the roster team. If the player has appearances but none for the roster team, the team of their latest appearance. There is no `team` AST field yet. A later one would select another of the player's teams and apply that tenure; the default would stay as above and the AST-derived cache key would separate the results.
6. **Both cohorts, offense, defense and shot events** require the analysed team and its tenure games (`compileQueryAstToSql`, `buildChemistrySql`, ribbons season/segment SQL). When the tenure is the team's whole schedule no game list is emitted.
7. **Teammates** (chemistry nodes, ribbon continuity) are the players who appeared for the team in the tenure games, including departed ones, plus roster players who have never appeared for anyone. A newly acquired player who has not played with the subject is left out.
8. **League baselines stay per player across all teams.** Each is an on-court (never ON-versus-OFF) line whose numerator and denominator cover the same stints, and the subject is excluded from the ranking population.
9. **Validation:** a player in two teams' lineups in one game is a `player_two_teams` error. `lineup_team_mismatch` stays a warning (expected after a trade).
10. The reference oracle derives tenure independently from raw stints, with its own formulation.

## Consequences

### Positive
- ON and OFF describe the same team over the same games; synthetic (no-trade) results and the dataset digest are unchanged.

### Trade-offs
- Without transaction data, games between two teams' appearances are dropped, and a player injured around a trade loses those games. A dated roster-transaction table could replace the inference.
- A player sent down, waived and re-signed by the same team, with no appearance elsewhere, keeps the whole season as tenure.
- The web filter chips still list teammates by roster `teamId`, so departed teammates are reachable by chemistry clicks, natural language and URLs but not from that picker.
- A traded player's previous team cannot be selected until the `team` field exists.

## Measurables & Verification

- `tenure.test.ts`: on a traded-player fixture, independent of SQL and oracle conventions, every cohort stint belongs to the analysed team, A+B possessions equal that team's possessions in the tenure games, and card FGA equals court shots; oracle parity on random ASTs.
- `pnpm eval` gate "Traded Player Identity Audit" repeats those invariants.
- The golden dataset digest and existing oracle parity gates are unchanged.
