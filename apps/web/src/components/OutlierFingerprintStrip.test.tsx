import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { makeFingerprint } from '../test/fixtures';
import { fingerprintDetailLines } from '../lib/fingerprint-view';
import { OutlierFingerprintStrip } from './OutlierFingerprintStrip';

const fp = () => makeFingerprint();

const render = (over: { cohortAEmpty?: boolean; cohortBEmpty?: boolean } = {}, data = fp()) =>
  renderToStaticMarkup(
    <OutlierFingerprintStrip data={data} cohortALabel="w/ Murray" cohortBLabel="Everything else" subjectName="Jokic" {...over} />,
  );

describe('OutlierFingerprintStrip', () => {
  it('prints scope per cell and the league caveat as visible text, not only in a title', () => {
    const data = fp();
    const html = render({}, data);
    expect(html).toContain('class="fp-scope"');
    expect(html).toMatch(/class="fp-scope">(team|subject)/);
    expect(html).toContain('class="fp-caveat"');
    expect(html).toContain(data.caveat.replace(/'/g, '&#x27;'));
    expect(html).not.toContain('title=');
    // accessible name carries the population too
    expect(html).toMatch(/aria-label="[^"]*(on-court team population|subject&#x27;s own events)/);
  });

  it('exposes suppressed-tier and z detail lines in text', () => {
    const item = { ...fp().items[0]!, suppressed: true, zSeA: -2.34, scope: 'team' as const };
    const lines = fingerprintDetailLines(item).join(' ');
    expect(lines).toContain('on-court team population');
    expect(lines).toContain('−2.3 standard errors');
    expect(lines).toContain('Extreme tier suppressed');
  });

  it('prints n/a (no rank, no dot, no tier badge) for an empty cohort', () => {
    const html = render({ cohortAEmpty: true });
    expect(html).not.toContain('NaN');
    expect(html).not.toContain('fp-dot-a');
    expect(html).toContain('>n/a<');
    expect(html).not.toMatch(/class="fp-pct tabular">P\d/);
    expect(html).toContain('0 Elite');
    expect(html).toContain('0 Weak');
    expect(html).not.toContain('extreme-pos');
  });

  it('drops only the B tick when cohort B is empty', () => {
    const html = render({ cohortBEmpty: true });
    expect(html).not.toContain('fp-tick-b');
    expect(html).toContain('fp-dot-a');
  });
});
