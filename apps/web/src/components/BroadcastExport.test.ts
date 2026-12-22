import { describe, expect, it } from 'vitest';
import { DOMParser } from '@xmldom/xmldom';
import { makeQueryResult } from '../test/fixtures';
import { buildBroadcastCardSvg } from './BroadcastExport';

const HOSTILE = `<script>alert("x")</script> & "q" <b>`;

function parseStrict(svg: string): Document {
  const errors: string[] = [];
  const doc = new DOMParser({
    onError: (level, msg) => {
      if (level !== 'warning') errors.push(msg);
      else errors.push(`warning: ${msg}`);
    },
  }).parseFromString(svg, 'image/svg+xml') as unknown as Document;
  expect(errors).toEqual([]);
  return doc;
}

function textContents(doc: Document): string[] {
  return Array.from(doc.getElementsByTagName('text')).map((t) => t.textContent ?? '');
}

describe('buildBroadcastCardSvg', () => {
  it('produces well-formed XML with a 1600x900 canvas', () => {
    const svg = buildBroadcastCardSvg(makeQueryResult(), 'synthetic');
    expect(svg.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
    const doc = parseStrict(svg);
    const root = doc.documentElement;
    expect(root.nodeName).toBe('svg');
    expect(root.getAttribute('xmlns')).toBe('http://www.w3.org/2000/svg');
    expect(root.getAttribute('width')).toBe('1600');
    expect(root.getAttribute('height')).toBe('900');
    expect(root.getAttribute('viewBox')).toBe('0 0 1600 900');
  });

  it('renders the header, all seven metric rows, zones and footnote from the result', () => {
    const result = makeQueryResult();
    const doc = parseStrict(buildBroadcastCardSvg(result, 'synthetic'));
    const texts = textContents(doc);
    expect(texts).toContain(`${result.subject.name} (${result.team.abbr}) — ${result.cohortA.label}`);
    for (const label of ['NetRtg', 'OffRtg', 'DefRtg', 'TS%', 'eFG%', 'Pace', 'Rim%']) {
      expect(texts).toContain(label);
    }
    expect(texts).toContain(`Filters: ${result.footnote}`);
    expect(texts.some((t) => t.includes('2024-10-22 – 2025-04-13 • 58 games'))).toBe(true);
    // one fill path per zone in the delta court
    const zonePaths = Array.from(doc.getElementsByTagName('path')).filter((p) => p.hasAttribute('data-zone'));
    expect(zonePaths).toHaveLength(result.deltaCourt.zones.length);
    expect(zonePaths.length).toBeGreaterThan(0);
  });

  it('formats signed deltas with the correct sign', () => {
    const result = makeQueryResult();
    const texts = textContents(parseStrict(buildBroadcastCardSvg(result, 'synthetic')));
    const num = `${result.deltas.netRtg >= 0 ? '+' : ''}${result.deltas.netRtg.toFixed(1)}`;
    // Delta cells carry a direction glyph before the signed number, so the sign is never colour-only.
    expect(texts.some((t) => t.endsWith(num) && t.length > num.length)).toBe(true);
  });

  describe('trust and legibility content', () => {
    const result = makeQueryResult();
    const svg = buildBroadcastCardSvg(result, 'synthetic');
    const doc = parseStrict(svg);
    const texts = textContents(doc);

    it('defines the comparison direction (A minus B) with the real group labels', () => {
      expect(texts.some((t) => t.includes('Δ = A minus B') && t.includes(result.cohortA.label))).toBe(true);
      expect(texts.some((t) => t.includes('A − B'))).toBe(true);
    });

    it('prints n (possessions) and reliability for both groups', () => {
      for (const c of [result.cohortA, result.cohortB]) {
        expect(texts.some((t) => t.includes(`${c.possessions.toLocaleString()} poss`) && t.includes(`${c.reliability} reliability`))).toBe(true);
      }
    });

    it('splits expected points and luck into separate columns', () => {
      expect(texts).toContain('xPts (A)');
      expect(texts).toContain('Luck (A)');
    });

    it('states shot-mix deltas in pp, never as a bare percent delta', () => {
      expect(texts.some((t) => /−10 pp/.test(t))).toBe(true);
      expect(texts.some((t) => /^[+-]\d+(\.\d+)?%$/.test(t))).toBe(false);
    });

    it('has a hatch pattern and a legend entry for low-sample zones', () => {
      expect(svg).toContain('id="bc-hatch"');
      expect(texts.some((t) => t.startsWith('Hatched zone'))).toBe(true);
    });

    it('carries no DuckDB footer and no web-font dependency', () => {
      expect(svg).not.toMatch(/duckdb/i);
      expect(svg).not.toMatch(/@font-face|fonts\.googleapis/);
      expect(svg).toMatch(/font-family="[^"]*(system-ui|sans-serif|monospace)/);
    });

    it('shows a verdict about whether the gap is distinguishable from noise', () => {
      expect(texts.some((t) => t.startsWith('Verdict:'))).toBe(true);
    });

    it('has a title for assistive tech', () => {
      expect(doc.documentElement.getAttribute('role')).toBe('img');
      expect(doc.documentElement.getAttribute('aria-label')).toContain(result.cohortA.label);
    });
  });

  it('XML-escapes hostile player, cohort and footnote strings', () => {
    const result = makeQueryResult({ name: HOSTILE, label: HOSTILE, footnote: HOSTILE });
    result.team = { ...result.team, abbr: '<&>' };
    result.cohortB = { ...result.cohortB, label: HOSTILE };
    const svg = buildBroadcastCardSvg(result, 'synthetic');

    expect(svg).not.toContain('<script>');
    expect(svg).not.toContain('<b>');
    expect(svg).toContain('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &quot;q&quot; &lt;b&gt;');

    const doc = parseStrict(svg); // would throw on unescaped markup
    expect(doc.getElementsByTagName('script')).toHaveLength(0);
    const texts = textContents(doc);
    // round-trips back to the original hostile text once parsed
    expect(texts.some((t) => t.includes(HOSTILE) && t.includes('(<&>)'))).toBe(true);
    expect(texts).toContain(`Filters: ${HOSTILE}`);
    expect(texts.some((t) => t.startsWith('Compared vs ') && t.includes(HOSTILE))).toBe(true);
  });

  it('escapes null date ranges safely', () => {
    const result = makeQueryResult();
    result.dateRange = { start: null, end: null };
    const doc = parseStrict(buildBroadcastCardSvg(result, 'synthetic'));
    expect(textContents(doc).some((t) => t.startsWith(' – '))).toBe(true);
  });

  describe('Rim% annotation', () => {
    function rimRowLuckLabel(svg: string): string {
      const texts = textContents(parseStrict(svg));
      const idx = texts.indexOf('Rim%');
      expect(idx).toBeGreaterThan(-1);
      return texts[idx + 1] ?? '';
    }

    it('says `team` for on/off splits (empty with/without lists)', () => {
      const result = makeQueryResult({ onOff: true });
      expect(result.ast.wowy.withIds).toHaveLength(0);
      expect(result.ast.wowy.withoutIds).toHaveLength(0);
      expect(rimRowLuckLabel(buildBroadcastCardSvg(result, 'synthetic'))).toBe('team');
    });

    it('says `subject` when with/without teammates are specified', () => {
      const result = makeQueryResult();
      expect(rimRowLuckLabel(buildBroadcastCardSvg(result, 'synthetic'))).toBe('subject');
    });

    it('says `subject` when only one side is populated', () => {
      const result = makeQueryResult({ onOff: true });
      result.ast = { ...result.ast, wowy: { withIds: [], withoutIds: ['aaron_gordon'] } };
      expect(rimRowLuckLabel(buildBroadcastCardSvg(result, 'synthetic'))).toBe('subject');
    });
  });

  describe('inference parity with the on-screen card (finding 4)', () => {
    const idx = (texts: string[], label: string) => texts.indexOf(label);

    it('mutes within-noise deltas with a dashed box, "within noise" text and an interval, and never uses fill-opacity', () => {
      const result = makeQueryResult();
      result.deltaHalos = {
        ...result.deltaHalos,
        offRtg: { ...result.deltaHalos.offRtg, distinguishable: true },
        pace: { ...result.deltaHalos.pace, distinguishable: false },
      };
      const svg = buildBroadcastCardSvg(result, 'synthetic');
      const doc = parseStrict(svg);
      const texts = textContents(doc);
      expect(svg).not.toContain('fill-opacity');
      expect(texts.some((t) => /^±[\d.]+ within noise$/.test(t))).toBe(true);
      expect(svg).toContain('data-role="noise-outline"');
      // OffRtg is distinguishable: coloured with a plain interval and no "within noise" on its own note.
      const off = result.deltaHalos.offRtg;
      const offNote = texts[idx(texts, 'OffRtg') + 5]; // label, note, a, b, delta, deltaNote
      expect(offNote).toBe(`±${((off.ciHigh - off.ciLow) / 2).toFixed(1)}`);
    });

    it('colours delta text by tone only when distinguishable', () => {
      const result = makeQueryResult();
      result.deltas = { ...result.deltas, offRtg: 9 };
      result.deltaHalos = { ...result.deltaHalos, offRtg: { ...result.deltaHalos.offRtg, distinguishable: true } };
      const doc = parseStrict(buildBroadcastCardSvg(result, 'synthetic'));
      const delta = Array.from(doc.getElementsByTagName('text')).find((t) => (t.textContent ?? '').startsWith('▲ +9.0'))!;
      expect(delta.getAttribute('fill')).toBe('#6de0d4'); // divPosText
      result.deltaHalos = { ...result.deltaHalos, offRtg: { ...result.deltaHalos.offRtg, distinguishable: false } };
      const muted = Array.from(parseStrict(buildBroadcastCardSvg(result, 'synthetic')).getElementsByTagName('text')).find((t) => (t.textContent ?? '').startsWith('▲ +9.0'))!;
      expect(muted.getAttribute('fill')).not.toBe('#6de0d4');
    });

    it('marks within-noise zones (muted fill, dotted outline) and keeps significant zones saturated', () => {
      const result = makeQueryResult();
      const zones = result.deltaCourt.zones.map((z, i) => ({ ...z, freqSignificant: i === 0 }));
      result.deltaCourt = { ...result.deltaCourt, zones };
      const doc = parseStrict(buildBroadcastCardSvg(result, 'synthetic'));
      const paths = Array.from(doc.getElementsByTagName('path')).filter((p) => p.hasAttribute('data-zone'));
      const noisy = paths.filter((p) => p.getAttribute('data-within-noise') === 'true');
      expect(noisy.length).toBeGreaterThan(0);
      expect(noisy.every((p) => p.getAttribute('stroke-dasharray') === '0.35 0.35')).toBe(true);
      expect(paths.find((p) => p.getAttribute('data-within-noise') !== 'true')).toBeDefined();
    });

    it('verdict and z come from deltaHalos.netRtg (BH), not from the cohort band overlap or a nonexistent deltas.netRtgZ', () => {
      const result = makeQueryResult();
      result.cohortA = { ...result.cohortA, reliability: 'high' };
      result.cohortB = { ...result.cohortB, reliability: 'high' };
      result.reliability = 'high';
      result.lowSampleWarning = false;
      result.deltaHalos = { ...result.deltaHalos, netRtg: { ...result.deltaHalos.netRtg, distinguishable: true, z: 3.21, pAdj: 0.004 } };
      const texts = textContents(parseStrict(buildBroadcastCardSvg(result, 'synthetic')));
      expect(texts.some((t) => t.startsWith('Verdict: beyond noise'))).toBe(true);
      expect(texts.some((t) => t.includes('z = 3.21') && t.includes('BH p = 0.004'))).toBe(true);
    });

    it('wording follows the interval method in the data', () => {
      const result = makeQueryResult();
      for (const c of [result.cohortA, result.cohortB]) c.halos['netRtg'] = { ...c.halos['netRtg']!, seMethod: 'game_cluster' };
      (result.deltaHalos as never as Record<string, { seMethod: string }>)['netRtg']!.seMethod = 'game_cluster';
      const texts = textContents(parseStrict(buildBroadcastCardSvg(result, 'synthetic')));
      expect(texts.some((t) => t.startsWith('NetRtg 95% band (game-clustered)'))).toBe(true);
      expect(texts.some((t) => t.includes('assumed-variance 95% band') && t.startsWith('NetRtg'))).toBe(false);
    });

    it('prints n/a (no numbers, no tone) for a cohort with no possessions', () => {
      const result = makeQueryResult();
      result.cohortB = { ...result.cohortB, possessions: 0, defPossessions: 0 };
      const svg = buildBroadcastCardSvg(result, 'synthetic');
      expect(svg).not.toContain('NaN');
      const texts = textContents(parseStrict(svg));
      expect(texts.filter((t) => t === 'n/a').length).toBeGreaterThanOrEqual(4);
      expect(texts.some((t) => t === '– n/a')).toBe(true);
      expect(texts.some((t) => t.startsWith('no data in '))).toBe(true);
      expect(texts.some((t) => t.startsWith('Verdict: no data'))).toBe(true);
    });
  });
});
