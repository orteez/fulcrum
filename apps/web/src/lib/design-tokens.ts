/**
 * Fulcrum design tokens (single source of truth for colours used from TypeScript: SVG fills, export).
 *
 * Colour semantics - each hue family carries exactly ONE meaning:
 *  - cohortA / cohortB : cohort identity ONLY (blue / orange). Never good/bad, never sign.
 *  - divPos / divNeg / zero : signed deltas ONLY (diverging scale). `zero` is the one shared neutral.
 *  - ghost : the expected-points (xPts / luck) ghost ONLY.
 *  - textPrimary / textSecondary / textMuted + chalk : neutral chrome and non-valenced emphasis.
 *
 * `styles/index.css` mirrors `CSS_VARS`; `design-tokens.test.ts` fails if they drift, and also enforces
 * WCAG contrast (>= 4.5:1 text, >= 3:1 graphics) and CVD distinctness for the key pairs.
 */
export const TOKENS = {
  canvas: '#0c0f14',
  surface: '#131820',
  surfaceElevated: '#19202b',
  court: '#181613',

  textPrimary: '#eef2f6',
  textSecondary: '#a6b1c2',
  textMuted: '#8e9aac',
  chalk: '#d9d3c7',

  cohortA: '#7b9dff',
  cohortB: '#ff9a3c',

  divPos: '#2ec4b6',
  divNeg: '#ef5b5b',
  divPosText: '#6de0d4',
  divNegText: '#f79292',
  zero: '#6b7385',

  ghost: '#ecd35f',

  focus: '#ffffff',
  hatchLight: '#f4f6f8',
  hatchDark: '#0c0f14',
} as const;

export type TokenName = keyof typeof TOKENS;

/** CSS custom properties that must equal the matching token (checked against styles/index.css). */
export const CSS_VARS: Record<string, string> = {
  '--bg-canvas': TOKENS.canvas,
  '--bg-surface': TOKENS.surface,
  '--bg-surface-elevated': TOKENS.surfaceElevated,
  '--bg-court': TOKENS.court,
  '--text-primary': TOKENS.textPrimary,
  '--text-secondary': TOKENS.textSecondary,
  '--text-muted': TOKENS.textMuted,
  '--chalk': TOKENS.chalk,
  '--cohort-a': TOKENS.cohortA,
  '--cohort-b': TOKENS.cohortB,
  '--div-pos': TOKENS.divPos,
  '--div-neg': TOKENS.divNeg,
  '--div-pos-text': TOKENS.divPosText,
  '--div-neg-text': TOKENS.divNegText,
  '--zero': TOKENS.zero,
  '--ghost': TOKENS.ghost,
  '--focus-ring': TOKENS.focus,
  '--hatch-light': TOKENS.hatchLight,
  '--hatch-dark': TOKENS.hatchDark,
};

/** Hexes retired by the colour-semantics cleanup; they must not reappear in app source. */
export const RETIRED_HEXES = [
  '#3a3833',
  '#2b2a27',
  '#39404b',
  '#4d5563',
  '#6c7788',
  '#e2a857',
] as const;

export const FONT_STACK_SANS =
  "Inter, system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif";
export const FONT_STACK_MONO =
  "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace";
export const FONT_STACK_DISPLAY =
  "'Space Grotesk', Inter, system-ui, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif";
