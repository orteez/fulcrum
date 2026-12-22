import { classifyReliability, type ReliabilityTier } from '@fulcrum/core';

export interface SampleNotice {
  kind: 'low' | 'empty';
  /** The cohort (or teammate pair) the notice is about, named in plain words. */
  subject: string;
  possessions: number;
  tier: ReliabilityTier;
  text: string;
}

export interface CohortSample {
  label: string;
  possessions: number;
  reliability?: ReliabilityTier;
}

const TIER_COPY: Record<ReliabilityTier, string> = {
  high: 'high reliability',
  moderate: 'moderate reliability',
  noisy: 'noisy (low reliability)',
};

/** Notices for cohorts that are empty, below the user's minimum, or in the noisy tier. */
export function sampleNotices(cohorts: readonly CohortSample[], minPossessions: number): SampleNotice[] {
  const notices: SampleNotice[] = [];
  for (const c of cohorts) {
    const tier = c.reliability ?? classifyReliability(c.possessions);
    if (c.possessions <= 0) {
      notices.push({
        kind: 'empty',
        subject: c.label,
        possessions: 0,
        tier,
        text: `No possessions match "${c.label}" with these filters, so its numbers are not shown. Loosen a filter or choose a different teammate.`,
      });
      continue;
    }
    const belowMin = minPossessions > 0 && c.possessions < minPossessions;
    if (belowMin || tier === 'noisy') {
      const parts = [`"${c.label}" has only ${c.possessions.toLocaleString()} possessions`, TIER_COPY[tier]];
      if (belowMin) parts.push(`below your ${minPossessions}-possession minimum`);
      notices.push({
        kind: 'low',
        subject: c.label,
        possessions: c.possessions,
        tier,
        text: `${parts[0]} (${parts.slice(1).join(', ')}). Treat differences here as noise.`,
      });
    }
  }
  return notices;
}

export interface PairSample {
  label: string;
  possessions: number;
}

/** Chemistry: weakest subject-teammate pairs named with their shared possessions. */
export function pairSampleNotices(pairs: readonly PairSample[], minPossessions: number, max = 3): SampleNotice[] {
  const low = pairs
    .filter((p) => p.possessions <= 0 || (minPossessions > 0 && p.possessions < minPossessions) || classifyReliability(p.possessions) === 'noisy')
    .sort((a, b) => a.possessions - b.possessions)
    .slice(0, max);
  return sampleNotices(low.map((p) => ({ label: p.label, possessions: p.possessions })), minPossessions);
}

interface ResultLike {
  cohortA: { label: string; possessions: number; reliability: ReliabilityTier };
  cohortB: { label: string; possessions: number; reliability: ReliabilityTier };
  ast: { minPossessions: number };
  lowSampleWarning: boolean;
}

/**
 * Notices for a WOWY result. Falls back to naming the smaller cohort when the engine raised
 * `lowSampleWarning` but neither cohort trips the local checks, so the banner is never anonymous.
 */
export function resultSampleNotices(result: ResultLike): SampleNotice[] {
  const notices = sampleNotices(
    [
      { label: result.cohortA.label, possessions: result.cohortA.possessions, reliability: result.cohortA.reliability },
      { label: result.cohortB.label, possessions: result.cohortB.possessions, reliability: result.cohortB.reliability },
    ],
    result.ast.minPossessions,
  );
  if (notices.length === 0 && result.lowSampleWarning) {
    const smaller = result.cohortA.possessions <= result.cohortB.possessions ? result.cohortA : result.cohortB;
    return [
      {
        kind: 'low',
        subject: smaller.label,
        possessions: smaller.possessions,
        tier: smaller.reliability,
        text: `"${smaller.label}" has only ${smaller.possessions.toLocaleString()} possessions (${TIER_COPY[smaller.reliability]}), below your ${result.ast.minPossessions}-possession minimum. Treat differences here as noise.`,
      },
    ];
  }
  return notices;
}
