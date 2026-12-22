/**
 * What a result's inference and "luck" numbers rest on (ADR-0019 Amendment B, ADR-0024 Amendment A).
 * Results carry it so screen, export and warnings word themselves from one fact.
 */

/**
 * - `built_in`: the sport's constants, on the synthetic data they were measured on;
 * - `measured`: constants measured on this dataset (`pnpm calibrate`);
 * - `uncalibrated`: neither. Constant-sigma numbers are shown but never tested or flagged.
 */
export type CalibrationStatus = 'built_in' | 'measured' | 'uncalibrated';

/**
 * What the expected points behind "actual minus expected" know about the shooter:
 * only `shooter_adjusted` may be called luck.
 */
export type ShotModelBasis = 'shooter_adjusted' | 'league_average' | 'unknown';

export interface InferenceBasis {
  calibration: CalibrationStatus;
  /** Plain-text reason, shown next to muted numbers. */
  calibrationNote: string;
  shotModel: { name: string | null; basis: ShotModelBasis };
}

export const SYNTHETIC_BASIS: InferenceBasis = {
  calibration: 'built_in',
  calibrationNote: 'Uncertainty constants were measured on this synthetic generator.',
  shotModel: { name: null, basis: 'shooter_adjusted' },
};

/** Short reason used wherever an untested constant-sigma number is muted. */
export const UNCALIBRATED_REASON = 'uncalibrated, not tested';

export interface LuckWording {
  /** Lower-case noun phrase for actual minus expected. */
  noun: string;
  /** Compact label for tiles and table headers. */
  short: string;
  /** Title-case metric name (fingerprint, card title). */
  metric: string;
  metricShort: string;
  /** Result-level caveat; null when the number can be read as luck. */
  warning: string | null;
}

export function luckWording(shotModel: InferenceBasis['shotModel']): LuckWording {
  switch (shotModel.basis) {
    case 'shooter_adjusted':
      return { noun: 'shooting luck', short: 'luck', metric: 'Shooting Luck Δ', metricShort: 'LuckΔ', warning: null };
    case 'league_average':
      return {
        noun: 'shooting above league expectation',
        short: 'vs league exp',
        metric: 'Shooting vs League Exp Δ',
        metricShort: 'vsLgΔ',
        warning: `Expected points come from a league-average shot model${shotModel.name ? ` (${shotModel.name})` : ''} with no shooter talent: actual minus expected includes shooting skill, so read it as "shooting above league expectation", not luck.`,
      };
    case 'unknown':
      return {
        noun: 'shooting above expectation',
        short: 'vs expected',
        metric: 'Shooting vs Expected Δ',
        metricShort: 'vsExpΔ',
        warning:
          'The shot model behind expected points is unknown: actual minus expected may include shooting skill, so read it as "shooting above expectation", not luck.',
      };
  }
}
