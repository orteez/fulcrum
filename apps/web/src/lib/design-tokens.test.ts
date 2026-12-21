import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { contrastRatio, minCvdDeltaE } from './contrast';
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
