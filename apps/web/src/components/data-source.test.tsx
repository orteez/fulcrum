import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DOMParser } from '@xmldom/xmldom';
import { computeOutlierFingerprint, DATA_SOURCES, FINGERPRINT_METRICS, type FingerprintMetricId } from '@fulcrum/core';
import { GORDON, JOKIC, DEN, makeMeta, makeQueryResult } from '../test/fixtures';
import { DATA_SOURCE_LABEL } from '../lib/data-source';
import {
  createInitialSessionState,
  MALFORMED_URL_NO_EXAMPLE_NOTICE,
  planHydration,
  selectTabPlaceholder,
  sessionReducer,
} from '../lib/query-session';
import { readViewStateFromSearch } from '../lib/url-sync';
import { buildBroadcastCardSvg } from './BroadcastExport';
import { DataSourceBadge } from './DataSourceBadge';
import { OutlierFingerprintStrip } from './OutlierFingerprintStrip';
import { StartPanel } from './StartPanel';

describe('data source labels', () => {
  it.each(DATA_SOURCES)('%s is visible text in the badge and in the export card', (source) => {
    expect(renderToStaticMarkup(<DataSourceBadge source={source} />)).toContain(DATA_SOURCE_LABEL[source]);
    const doc = new DOMParser().parseFromString(buildBroadcastCardSvg(makeQueryResult(), source), 'image/svg+xml');
    const label = Array.from(doc.getElementsByTagName('text')).find((t) => t.getAttribute('data-role') === 'data-source');
    expect(label?.textContent).toBe(DATA_SOURCE_LABEL[source]);
    expect(Number(label?.getAttribute('font-size'))).toBeGreaterThanOrEqual(12);
    expect(doc.documentElement!.getAttribute('aria-label')).toContain(DATA_SOURCE_LABEL[source]);
  });
});

describe('landing on a roster with no usable preset', () => {
  const meta = makeMeta(); // presets: []
  const plan = planHydration(meta, readViewStateFromSearch(''));

  it('invents no query and shows no loading placeholder', () => {
    expect(plan.initial).toBeNull();
    expect(plan.welcome).toBe(false);
    const state = sessionReducer(createInitialSessionState(), { type: 'meta/loaded', meta, plan });
    expect(state.ast).toBeNull();
    expect(selectTabPlaceholder(state, 'wowy')).toBeNull();
  });

  it('does not claim an example was loaded for a broken link', () => {
    expect(planHydration(meta, readViewStateFromSearch('?ast=%%%')).urlNotice).toBe(MALFORMED_URL_NO_EXAMPLE_NOTICE);
  });

  it('preselects nobody and has labelled, keyboard-native controls', () => {
    const html = renderToStaticMarkup(<StartPanel players={[JOKIC, GORDON]} teams={[DEN]} onStart={() => {}} />);
    expect(html).toContain('aria-label="Choose a player"');
    expect(html).toContain('<label for="start-player">');
    expect(html).toMatch(/<option value="" selected="">Select a player…<\/option>/);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Show on\/off split<\/button>/);
  });
});

describe('fingerprint with no peers', () => {
  it('prints no rank and says why', () => {
    const values = Object.fromEntries(FINGERPRINT_METRICS.map((m) => [m.id, 0.4])) as Record<FingerprintMetricId, number>;
    const data = computeOutlierFingerprint(values, values, [], { dataSource: 'ingested' });
    expect(data.items.every((i) => i.unranked && i.tier === 'muted')).toBe(true);
    expect(data.caveat).toMatch(/^Not ranked: no other player in this ingested dataset/);
    const html = renderToStaticMarkup(
      <OutlierFingerprintStrip data={data} cohortALabel="On" cohortBLabel="Off" subjectName="Ada" />,
    );
    expect(html).toContain('Not ranked, no players to compare with');
    expect(html).not.toMatch(/P50|percentile 50|ranks among|fp-dot-a" style/);
  });

  it('warns when the peers are too few to mean much', () => {
    const values = Object.fromEntries(FINGERPRINT_METRICS.map((m) => [m.id, 0.4])) as Record<FingerprintMetricId, number>;
    const data = computeOutlierFingerprint(values, values, [{ playerId: 'p', metrics: values }], { dataSource: 'external' });
    expect(data.caveat).toBe(
      'Only 1 other player in this external dataset has at least 500 possessions: too few for these percentiles to mean much.',
    );
  });
});
