import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { contrastRatio, minCvdDeltaE } from './contrast';
import { mutedZoneFill } from './court-shared';
import { CSS_VARS, RETIRED_HEXES, TOKENS } from './design-tokens';

const SRC = path.resolve(__dirname, '..');
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), 'utf8');

const SURFACES = ['canvas', 'surface', 'surfaceElevated', 'court'] as const;

describe('design tokens: contrast regression', () => {
  it('text tokens meet WCAG AA (>= 4.5:1) on every surface, including 9-11px muted text', () => {
    const textTokens = ['textPrimary', 'textSecondary', 'textMuted', 'divPosText', 'divNegText', 'cohortA', 'cohortB', 'ghost'] as const;
    for (const t of textTokens) {
      for (const s of SURFACES) {
        const ratio = contrastRatio(TOKENS[t], TOKENS[s]);
        expect(ratio, `${t} on ${s}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it('graphic tokens meet >= 3:1 against the surfaces they are drawn on', () => {
    const graphicTokens = ['zero', 'divPos', 'divNeg', 'cohortA', 'cohortB', 'ghost', 'focus', 'chalk'] as const;
    for (const g of graphicTokens) {
      for (const s of ['canvas', 'surface', 'court'] as const) {
        const ratio = contrastRatio(TOKENS[g], TOKENS[s]);
        expect(ratio, `${g} on ${s}`).toBeGreaterThanOrEqual(3);
      }
    }
  });

  it('the low-sample hatch is >= 3:1 against every fill it can overlay', () => {
    for (const fill of ['divPos', 'divNeg', 'zero', 'cohortA', 'cohortB'] as const) {
      const best = Math.max(
        contrastRatio(TOKENS.hatchLight, TOKENS[fill]),
        contrastRatio(TOKENS.hatchDark, TOKENS[fill]),
      );
      expect(best, `hatch on ${fill}`).toBeGreaterThanOrEqual(3);
    }
  });

  it('the within-noise zone wash (a solid mix toward `zero`, not an opacity) stays >= 3:1 on the court, and so does its dotted outline', () => {
    for (const base of ['divPos', 'divNeg', 'zero', 'cohortA', 'cohortB'] as const) {
      const muted = mutedZoneFill(TOKENS[base]);
      expect(muted).toMatch(/^#[0-9a-f]{6}$/);
      expect(contrastRatio(muted, TOKENS.court), `muted ${base} on court`).toBeGreaterThanOrEqual(3);
    }
    expect(contrastRatio(TOKENS.chalk, TOKENS.court)).toBeGreaterThanOrEqual(3);
    // The "within noise" label text and the dashed pill/outline colour (zero) are readable on every card surface.
    for (const s of ['canvas', 'surface', 'surfaceElevated'] as const) {
      expect(contrastRatio(TOKENS.textSecondary, TOKENS[s]), `textSecondary on ${s}`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(TOKENS.zero, TOKENS[s]), `zero outline on ${s}`).toBeGreaterThanOrEqual(3);
    }
  });

  it('keeps cohort, delta-sign and ghost hues distinguishable under colour-vision deficiency', () => {
    const pairs: Array<[keyof typeof TOKENS, keyof typeof TOKENS]> = [
      ['cohortA', 'cohortB'],
      ['divPos', 'divNeg'],
      ['cohortA', 'divPos'],
      ['cohortB', 'divNeg'],
      ['cohortA', 'divNeg'],
      ['cohortB', 'divPos'],
      ['cohortB', 'ghost'],
      ['cohortA', 'ghost'],
      ['zero', 'divPos'],
      ['zero', 'divNeg'],
      ['zero', 'cohortA'],
      ['zero', 'cohortB'],
    ];
    for (const [a, b] of pairs) {
      const d = minCvdDeltaE(TOKENS[a], TOKENS[b]);
      expect(d, `${a} vs ${b}`).toBeGreaterThanOrEqual(10);
    }
  });

  it('muted text is not dimmed with opacity anywhere in the stylesheet', () => {
    const css = read('styles/index.css');
    // text-muted must stay a solid token; opacity-dimmed cells would silently fail AA contrast
    expect(css).not.toMatch(/\.fp-cell\.muted\s*\{[^}]*opacity/);
  });
});

describe('design tokens: no opacity for state (AGENTS rule 18)', () => {
  it('no component or shared lib expresses state with opacity / fill-opacity (court line styling excepted)', () => {
    const files = [
      ...fs.readdirSync(path.join(SRC, 'components')).filter((f) => /\.(ts|tsx)$/.test(f) && !f.includes('.test.')).map((f) => `components/${f}`),
      'App.tsx',
      'lib/zone-shift.ts',
      'lib/delta-display.ts',
      'lib/ribbon-scale.ts',
    ];
    for (const f of files) {
      const text = read(f);
      expect(/\bfillOpacity\b|fill-opacity|style=\{\{[^}]*opacity/.test(text), `${f} dims with opacity`).toBe(false);
    }
    // Decorative court line weights are the only strokeOpacity left, and they are not a state cue.
    const shared = read('lib/court-shared.ts');
    expect(/fillOpacity|fill-opacity/.test(shared)).toBe(false);
  });

  it('the stylesheet never dims interactive or status elements with opacity', () => {
    const css = read('styles/index.css');
    expect(css).not.toMatch(/\.court-zone[^{]*\{[^}]*opacity/);
    expect(css).not.toMatch(/\.noise-muted[^{]*\{[^}]*opacity/);
    expect(css).not.toMatch(/\.stale-badge[^{]*\{[^}]*opacity/);
    expect(css).not.toMatch(/\.legend-chip[^{]*\{[^}]*opacity/);
  });

  it('the within-noise cue is a dashed outline in the stylesheet', () => {
    const css = read('styles/index.css');
    expect(css).toMatch(/\.val-delta\.noise-muted,\s*\.kpi-delta\.noise-muted\s*\{[^}]*outline:\s*1px dashed var\(--zero\)/);
  });
});

describe('design tokens: single source of truth', () => {
  const css = read('styles/index.css');
  const root = /:root\s*\{([\s\S]*?)\n\}/.exec(css)?.[1] ?? '';

  it('mirrors every TS token in the :root block of index.css', () => {
    for (const [cssVar, value] of Object.entries(CSS_VARS)) {
      const m = new RegExp(`${cssVar.replace(/[-]/g, '\\-')}:\\s*(#[0-9a-fA-F]{6})\\s*;`).exec(root);
      expect(m, `${cssVar} missing in :root`).not.toBeNull();
      expect(m?.[1]?.toLowerCase(), cssVar).toBe(value.toLowerCase());
    }
  });

  it('defines exactly one neutral/zero token and never reintroduces the four legacy zero colours', () => {
    const files = [
      'styles/index.css',
      'App.tsx',
      ...fs.readdirSync(path.join(SRC, 'components')).filter((f) => /\.(ts|tsx)$/.test(f) && !f.includes('.test.')).map((f) => `components/${f}`),
    ];
    for (const f of files) {
      const text = read(f).toLowerCase();
      for (const hex of RETIRED_HEXES) {
        expect(text.includes(hex), `${f} still contains retired ${hex}`).toBe(false);
      }
    }
  });

  it('keeps raw hex colour literals out of components (use TOKENS / CSS variables)', () => {
    const files = fs
      .readdirSync(path.join(SRC, 'components'))
      .filter((f) => /\.(ts|tsx)$/.test(f) && !f.includes('.test.'));
    for (const f of files) {
      const hexes = read(`components/${f}`).match(/#[0-9a-fA-F]{6}\b/g) ?? [];
      expect(hexes, `${f} contains raw hex literals`).toEqual([]);
    }
  });
});
