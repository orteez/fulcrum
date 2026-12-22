import { describe, expect, it } from 'vitest';
import type { ChemistryGraphData, QueryAST } from '@fulcrum/core';
import { chemistryToDoc } from '../export.js';

describe('export of uncalibrated pairs (ADR-0019 Amendment B)', () => {
  it('keeps delta and interval, flags nothing and carries the reason', () => {
    const graph = {
      edges: [
        {
          source: 'a', target: 'b', sharedPossessions: 500, sharedDefPossessions: 500, offRtg: 120, defRtg: 100, netRtg: 20,
          netRtgDelta: 18, netRtgDeltaSE: 7, netRtgDeltaP: null, distinguishable: false, lowSample: false,
          isSubjectEdge: true, exploratory: true, uncalibrated: true,
        },
      ],
      inference: { note: 'Not calibrated.' },
      teamBaselineNetRtg: 1,
      footnote: '',
    } as unknown as ChemistryGraphData;
    const doc = chemistryToDoc({} as QueryAST, graph, 'ingested');
    const row = Object.fromEntries(doc.table.columns.map((c, i) => [c.name, doc.table.rows[0]![i]]));
    expect(row).toMatchObject({ netRtgDelta: 18, se: 7, p: null, distinguishable: false, uncalibrated: true });
    expect(row['ci95Low']).toBeLessThan(18);
    expect(row['warnings']).toContain('Not calibrated.');
  });
});
