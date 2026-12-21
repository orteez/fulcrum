/**
 * The ONE rating and ONE pace definition shared by the metric layer (core) and the SQL runner
 * (engine). Keep the arithmetic order stable: results are asserted against the oracle at 1e-6.
 */

/** Points per 100 possessions; `0` (never NaN/Infinity) when there were no possessions. */
export function ratingPer100(points: number, possessions: number): number {
  return possessions > 0 ? (points / possessions) * 100 : 0;
}

/**
 * Possessions per regulation game: mean of the two sides' possessions, scaled from the observed
 * `totalDurationSec` (offense + defense seconds, i.e. two team-clocks) to `regulationSec`.
 * `regulationSec` comes from the sport plugin (`regulationDurationSec`), never a literal.
 */
export function paceFromTotals(
  offPossessions: number,
  defPossessions: number,
  totalDurationSec: number,
  regulationSec: number,
): number {
  return totalDurationSec > 0
    ? ((offPossessions + defPossessions) / 2) * (regulationSec / (totalDurationSec / 2))
    : 0;
}
