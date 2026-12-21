import { describe, expect, it } from 'vitest';
import {
  datasetContentDigest,
  generateNbaDataset,
  GENERATOR_VERSION,
  GOLDEN_DATASET,
  GOLDEN_DATASET_DIGEST,
  GOLDEN_DATASET_GENERATOR_VERSION,
} from '../index.js';
import { PACE_SIGMA_PER_SQRT_POSS, simulateXRatingSeCalibration, X_NET_RATING_SIGMA, X_RATING_SIGMA } from '@fulcrum/core';

describe('dataset content golden (ADR-0010)', () => {
  const data = generateNbaDataset(GOLDEN_DATASET);

  it('the canonical seeded dataset has the pinned content digest', () => {
    expect(
      datasetContentDigest(data),
      'Generator output changed. If intentional: bump GENERATOR_VERSION, then update GOLDEN_DATASET_DIGEST + GOLDEN_DATASET_GENERATOR_VERSION in content-digest.ts (ADR-0010).',
    ).toBe(GOLDEN_DATASET_DIGEST);
  });

  it('the golden is tied to GENERATOR_VERSION (a content change must come with a version bump)', () => {
    expect(GENERATOR_VERSION).toBe(GOLDEN_DATASET_GENERATOR_VERSION);
  });

  it('the digest is sensitive to a 1e-6 change in one expected_value and to row identity', () => {
    const base = datasetContentDigest(data);
    const events = data.events.map((e, i) => (i === 100 ? { ...e, expected_value: e.expected_value + 1e-6 } : e));
    expect(datasetContentDigest({ stints: data.stints, events })).not.toBe(base);
    expect(datasetContentDigest({ stints: data.stints.slice(1), events: data.events })).not.toBe(base);
    // order independent (canonical): same rows, shuffled -> same digest
    expect(datasetContentDigest({ stints: [...data.stints].reverse(), events: [...data.events].reverse() })).toBe(base);
  });
});

describe('expected-rating SE calibration on generator stints (rating-SE constants are not free parameters)', () => {
  const data = generateNbaDataset(GOLDEN_DATASET);

  it('pooled per-possession SD of expected points matches X_RATING_SIGMA (46) within 3%', () => {
    const r = simulateXRatingSeCalibration(data.stints, { seed: 1, pairs: 200 });
    expect(Math.abs(r.pooledSigma / X_RATING_SIGMA - 1), `pooled ${r.pooledSigma}`).toBeLessThan(0.03);
  });

  it('the empirical SD of expected-net-rating differences matches the claimed X_NET_RATING_SIGMA / sqrt(poss) within 5%', () => {
    const r = simulateXRatingSeCalibration(data.stints, { seed: 2 });
    expect(r.zSd, JSON.stringify(r)).toBeGreaterThan(0.95);
    expect(r.zSd, JSON.stringify(r)).toBeLessThan(1.05);
  });

  it('literal values of the constants the calibration is measured against', () => {
    expect([X_RATING_SIGMA, X_NET_RATING_SIGMA, PACE_SIGMA_PER_SQRT_POSS]).toEqual([46, 65, 18]);
  });
});
