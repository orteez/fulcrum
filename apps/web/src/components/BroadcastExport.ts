import type { QueryResult } from '@fulcrum/core';
import {
  COURT_HEIGHT,
  COURT_LINE_STROKE,
  COURT_LINE_WIDTH,
  courtLineShapes,
  formatZoneValue,
  kebab,
  zoneColorScale,
  zoneFillColor,
  zoneLabelAnchor,
} from '../lib/court-shared';
import { FONT_STACK_DISPLAY, FONT_STACK_MONO, FONT_STACK_SANS, TOKENS } from '../lib/design-tokens';
import { buildHeadline } from '../lib/headline';
import { directionGlyph, deltaTone, type DeltaTone } from '../lib/metric-valence';
import {
  pickLabelledZones,
  zoneHasData,
  zoneNetShifts,
} from '../lib/zone-shift';

function escXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtSigned(v: number, digits = 1): string {
  return `${v >= 0 ? '+' : ''}${v.toFixed(digits)}`;
}

function fmtPct(v: number): string {
  return `${(v * 100).toFixed(1)}%`;
}

function fmtPpDelta(v: number): string {
  return `${v >= 0 ? '+' : ''}${(v * 100).toFixed(1)} pp`;
}

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, Math.max(1, max - 1))}…` : s;
}

function attrString(attrs: Record<string, string | number>): string {
  return Object.entries(attrs)
    .map(([k, v]) => `${kebab(k)}="${escXml(String(v))}"`)
    .join(' ');
}

const TONE_COLOR: Record<DeltaTone, string> = {
  pos: TOKENS.divPosText,
  neg: TOKENS.divNegText,
  neutral: TOKENS.textPrimary,
};

interface ExportRow {
  id: string;
  label: string;
  /** Second text on the row; for Rim% states whether the share is the team's or the subject's. */
  note: string;
  a: string;
  b: string;
  delta: string;
  tone: DeltaTone;
  glyph: string;
  expected: string;
  luck: string;
}

/**
 * Generates a standalone 1600×900 high-DPI broadcast-ready SVG card combining the shot court,
 * Luck-Adjusted Split metrics and the same caveats shown on screen (legend, A-minus-B definition,
 * possessions and reliability per group, low-sample hatch, noise verdict).
 *
 * Fonts: web fonts cannot be embedded into a standalone SVG/PNG reliably, so the card uses an explicit
 * system font stack. Output therefore looks the same on any machine instead of falling back unpredictably.
 */
export function buildBroadcastCardSvg(result: QueryResult): string {
  const { subject, team, cohortA, cohortB, deltas, deltaCourt, dateRange, footnote, gamesCount } = result;
  const labelA = cohortA.label;
  const labelB = cohortB.label;
  const headline = buildHeadline(result);

  const mode = 'freq' as const;
  const scale = zoneColorScale(mode);
  const nets = zoneNetShifts(deltaCourt.zones, mode);
  const netById = new Map(nets.map((n) => [n.zoneId, n]));
  const labelled = pickLabelledZones(nets, 6);

  const zoneSvg = deltaCourt.zones
    .map((z) => {
      const fill = zoneFillColor(z, mode, scale);
      const base = `<path d="${z.path}" fill="${fill}" fill-opacity="0.84" stroke="rgba(217,211,199,0.4)" stroke-width="0.18"/>`;
      const hatch =
        z.lowSample && zoneHasData(z)
          ? `\n<path d="${z.path}" fill="url(#bc-hatch)"/>`
          : '';
      return base + hatch;
    })
    .join('\n');

  const courtLines = courtLineShapes()
    .map((s) => `<${s.tag} ${attrString(s.attrs)}/>`)
    .join('\n        ');

  const zoneLabels = deltaCourt.zones
    .filter((z) => labelled.has(z.zoneId))
    .map((z) => {
      const net = netById.get(z.zoneId);
      const glyph = net && net.kind !== 'flat' ? `${directionGlyph(net.value)} ` : '';
      const a = zoneLabelAnchor(z);
      return `<text x="${a.x}" y="${a.y.toFixed(2)}" text-anchor="middle" fill="${TOKENS.textPrimary}" font-family="${FONT_STACK_MONO}" font-size="1.45" font-weight="700" stroke="${TOKENS.canvas}" stroke-width="0.3" paint-order="stroke">${escXml(glyph + formatZoneValue(z, mode))}</text>`;
    })
    .join('\n');

  const cs = deltaCourt.centroidShift;
  const centroid =
    cs && cs.distanceFt >= 0.4
      ? `<line x1="${cs.fromX}" y1="${COURT_HEIGHT - cs.fromY}" x2="${cs.toX}" y2="${COURT_HEIGHT - cs.toY}" stroke="${TOKENS.textPrimary}" stroke-width="0.3" stroke-dasharray="0.8 0.55" marker-end="url(#bc-arrow)"/>`
      : '';

  const isOnOff = result.ast.wowy.withIds.length === 0 && result.ast.wowy.withoutIds.length === 0;
  const lucky = (actual: number, expected: number) => fmtSigned(actual - expected);
  const luckyPp = (actual: number, expected: number) => `${actual - expected >= 0 ? '+' : ''}${((actual - expected) * 100).toFixed(1)} pp`;

  const rows: ExportRow[] = [
    {
      id: 'netRtg',
      label: 'NetRtg',
      note: 'A − B pts/100',
      a: fmtSigned(cohortA.netRtg),
      b: fmtSigned(cohortB.netRtg),
      delta: fmtSigned(deltas.netRtg),
      tone: deltaTone('netRtg', deltas.netRtg),
      glyph: directionGlyph(deltas.netRtg),
      expected: fmtSigned(cohortA.xNetRtg),
      luck: fmtSigned(cohortA.luckNetDelta),
    },
    {
      id: 'offRtg',
      label: 'OffRtg',
      note: 'pts/100',
      a: cohortA.offRtg.toFixed(1),
      b: cohortB.offRtg.toFixed(1),
      delta: fmtSigned(deltas.offRtg),
      tone: deltaTone('offRtg', deltas.offRtg),
      glyph: directionGlyph(deltas.offRtg),
      expected: cohortA.xOffRtg.toFixed(1),
      luck: fmtSigned(cohortA.luckOffDelta),
    },
    {
      id: 'defRtg',
      label: 'DefRtg',
      note: 'lower = better',
      a: cohortA.defRtg.toFixed(1),
      b: cohortB.defRtg.toFixed(1),
      delta: fmtSigned(deltas.defRtg),
      tone: deltaTone('defRtg', deltas.defRtg),
      glyph: directionGlyph(deltas.defRtg),
      expected: cohortA.xDefRtg.toFixed(1),
      luck: lucky(cohortA.defRtg, cohortA.xDefRtg),
    },
    {
      id: 'tsPct',
      label: 'TS%',
      note: 'shooting',
      a: fmtPct(cohortA.tsPct),
      b: fmtPct(cohortB.tsPct),
      delta: fmtPpDelta(deltas.tsPct),
      tone: deltaTone('tsPct', deltas.tsPct),
      glyph: directionGlyph(deltas.tsPct),
      expected: fmtPct(cohortA.xTsPct),
      luck: luckyPp(cohortA.tsPct, cohortA.xTsPct),
    },
    {
      id: 'efgPct',
      label: 'eFG%',
      note: 'shooting',
      a: fmtPct(cohortA.efgPct),
      b: fmtPct(cohortB.efgPct),
      delta: fmtPpDelta(deltas.efgPct),
      tone: deltaTone('efgPct', deltas.efgPct),
      glyph: directionGlyph(deltas.efgPct),
      expected: fmtPct(cohortA.xEfgPct),
      luck: luckyPp(cohortA.efgPct, cohortA.xEfgPct),
    },
    {
      id: 'pace',
      label: 'Pace',
      note: 'poss/48m (style)',
      a: cohortA.pace.toFixed(1),
      b: cohortB.pace.toFixed(1),
      delta: fmtSigned(deltas.pace),
      tone: deltaTone('pace', deltas.pace),
      glyph: directionGlyph(deltas.pace),
      expected: '—',
      luck: '—',
    },
    {
      id: 'rimFreq',
      label: 'Rim%',
      note: isOnOff ? 'team' : 'subject',
      a: fmtPct(cohortA.rimFreq),
      b: fmtPct(cohortB.rimFreq),
      delta: fmtPpDelta(deltas.rimFreq),
      tone: deltaTone('rimFreq', deltas.rimFreq),
      glyph: directionGlyph(deltas.rimFreq),
      expected: '—',
      luck: '—',
    },
  ];

  // Table geometry
  const COL = { metric: 886, note: 1000, a: 1218, b: 1318, delta: 1424, exp: 1470, luck: 1526 };
  const rowsSvg = rows
    .map((r, i) => {
      const y = 322 + i * 58;
      return `
        <rect x="860" y="${y - 32}" width="676" height="48" rx="8" fill="${TOKENS.canvas}" stroke="rgba(255,255,255,0.1)" />
        <text x="${COL.metric}" y="${y}" fill="${TOKENS.textPrimary}" font-family="${FONT_STACK_SANS}" font-size="21" font-weight="600">${escXml(r.label)}</text>
        <text x="${COL.note}" y="${y}" fill="${TOKENS.textSecondary}" font-family="${FONT_STACK_SANS}" font-size="13">${escXml(r.note)}</text>
        <text x="${COL.a}" y="${y}" text-anchor="end" fill="${TOKENS.cohortA}" font-family="${FONT_STACK_MONO}" font-size="19">${escXml(r.a)}</text>
        <text x="${COL.b}" y="${y}" text-anchor="end" fill="${TOKENS.cohortB}" font-family="${FONT_STACK_MONO}" font-size="19">${escXml(r.b)}</text>
        <text x="${COL.delta}" y="${y}" text-anchor="end" fill="${TONE_COLOR[r.tone]}" font-family="${FONT_STACK_MONO}" font-size="19" font-weight="700">${escXml(`${r.glyph} ${r.delta}`)}</text>
        <text x="${COL.exp}" y="${y}" text-anchor="end" fill="${TOKENS.ghost}" font-family="${FONT_STACK_MONO}" font-size="14">${escXml(r.expected)}</text>
        <text x="${COL.luck}" y="${y}" text-anchor="end" fill="${TOKENS.ghost}" font-family="${FONT_STACK_MONO}" font-size="14">${escXml(r.luck)}</text>
      `;
    })
    .join('\n');

  // Uncertainty line from the NetRtg assumed-variance 95% bands, when present in the result.
  const hA = cohortA.halos['netRtg'];
  const hB = cohortB.halos['netRtg'];
  const interval =
    hA && hB
      ? `NetRtg 95% band (assumed variance): ${labelA} ${fmtSigned(hA.ciLow)} to ${fmtSigned(hA.ciHigh)}; ${labelB} ${fmtSigned(hB.ciLow)} to ${fmtSigned(hB.ciHigh)}`
      : '';
  const z = (deltas as unknown as Record<string, unknown>)['netRtgZ'];
  const zText = typeof z === 'number' && Number.isFinite(z) ? `  •  z = ${z.toFixed(2)}` : '';

  const relTag = (c: typeof cohortA) => `${c.possessions.toLocaleString()} poss, ${c.reliability} reliability`;

  const rampStops = [-0.1, -0.05, 0, 0.05, 0.1]
    .map((v, i) => `<stop offset="${i * 25}%" stop-color="${scale(v)}"/>`)
    .join('');

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="900" viewBox="0 0 1600 900" role="img" aria-label="${escXml(`${subject.name} ${labelA} versus ${labelB}`)}">
  <!-- Fonts: explicit system stacks (no embedded web fonts) so PNG/SVG export renders the same everywhere. -->
  <defs>
    <marker id="bc-arrow" viewBox="0 0 10 10" refX="7" refY="5" markerWidth="4.2" markerHeight="4.2" orient="auto-start-reverse">
      <path d="M 0 1 L 9 5 L 0 9 z" fill="${TOKENS.textPrimary}"/>
    </marker>
    <pattern id="bc-hatch" width="1.8" height="1.8" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
      <line x1="0" y1="0" x2="0" y2="1.8" stroke="${TOKENS.hatchDark}" stroke-width="0.5"/>
      <line x1="0.9" y1="0" x2="0.9" y2="1.8" stroke="${TOKENS.hatchLight}" stroke-width="0.35"/>
    </pattern>
    <linearGradient id="bc-ramp" x1="0" y1="0" x2="1" y2="0">${rampStops}</linearGradient>
  </defs>
  <rect width="1600" height="900" fill="${TOKENS.canvas}"/>
  <rect x="44" y="30" width="1512" height="840" rx="18" fill="${TOKENS.surface}" stroke="rgba(255,255,255,0.14)"/>

  <!-- Header -->
  <text x="80" y="76" fill="${TOKENS.textSecondary}" font-family="${FONT_STACK_MONO}" font-size="15" font-weight="600" letter-spacing="2">FULCRUM • WITH / WITHOUT ANALYSIS</text>
  <text x="80" y="124" fill="${TOKENS.textPrimary}" font-family="${FONT_STACK_DISPLAY}" font-size="42" font-weight="700">${escXml(subject.name)} (${escXml(team.abbr)}) — ${escXml(labelA)}</text>
  <text x="80" y="156" fill="${TOKENS.textSecondary}" font-family="${FONT_STACK_SANS}" font-size="20">Compared vs ${escXml(labelB)}  •  ${cohortA.possessions.toLocaleString()} vs ${cohortB.possessions.toLocaleString()} poss</text>
  <text x="80" y="186" fill="${TOKENS.textPrimary}" font-family="${FONT_STACK_SANS}" font-size="19" font-weight="600">${escXml(headline.text)}</text>

  <!-- Court Panel -->
  <rect x="76" y="206" width="740" height="498" rx="14" fill="${TOKENS.court}" stroke="rgba(255,255,255,0.1)"/>
  <text x="102" y="238" fill="${TOKENS.textPrimary}" font-family="${FONT_STACK_DISPLAY}" font-size="19" font-weight="600">Shot mix: ${escXml(truncate(labelA, 24))} minus ${escXml(truncate(labelB, 24))} (pp of all shots)</text>
  <svg x="94" y="248" width="704" height="448" viewBox="-26 -1 52 42">
    <g transform="translate(0,40) scale(1,-1)">
      ${zoneSvg}
      <g fill="none" stroke="${COURT_LINE_STROKE}" stroke-width="${COURT_LINE_WIDTH}">
        ${courtLines}
      </g>
    </g>
    ${centroid}
    ${zoneLabels}
  </svg>

  <!-- Legend: colour scale, definition of the comparison, groups, hatch -->
  <rect x="76" y="716" width="740" height="94" rx="12" fill="${TOKENS.surfaceElevated}" stroke="rgba(255,255,255,0.1)"/>
  <rect x="96" y="734" width="150" height="12" rx="6" fill="url(#bc-ramp)"/>
  <text x="96" y="768" fill="${TOKENS.textSecondary}" font-family="${FONT_STACK_MONO}" font-size="13">−10 pp</text>
  <text x="246" y="768" text-anchor="end" fill="${TOKENS.textSecondary}" font-family="${FONT_STACK_MONO}" font-size="13">+10 pp</text>
  <text x="171" y="768" text-anchor="middle" fill="${TOKENS.textSecondary}" font-family="${FONT_STACK_MONO}" font-size="13">0</text>
  <text x="266" y="745" fill="${TOKENS.textPrimary}" font-family="${FONT_STACK_SANS}" font-size="14">Δ = A minus B. A = ${escXml(truncate(labelA, 26))}, B = ${escXml(truncate(labelB, 26))}.</text>
  <text x="266" y="766" fill="${TOKENS.textSecondary}" font-family="${FONT_STACK_SANS}" font-size="13">Teal = more shots in A, red = fewer, grey = no change. Dashed arrow = average shot location moves.</text>
  <rect x="96" y="784" width="16" height="12" fill="${TOKENS.zero}"/>
  <path d="M96 796 L108 784 M100 796 L112 784" stroke="${TOKENS.hatchDark}" stroke-width="2"/>
  <path d="M98 796 L110 784 M102 796 L114 784" stroke="${TOKENS.hatchLight}" stroke-width="1"/>
  <text x="124" y="795" fill="${TOKENS.textSecondary}" font-family="${FONT_STACK_SANS}" font-size="13">Hatched zone = fewer than 12 shots in a group (low sample)</text>

  <!-- Split table: headers use the real group labels -->
  <text x="${COL.metric}" y="252" fill="${TOKENS.textSecondary}" font-family="${FONT_STACK_MONO}" font-size="13">METRIC</text>
  <text x="${COL.a}" y="252" text-anchor="end" fill="${TOKENS.cohortA}" font-family="${FONT_STACK_MONO}" font-size="13" font-weight="700">● ${escXml(truncate(labelA, 14))}</text>
  <text x="${COL.b}" y="252" text-anchor="end" fill="${TOKENS.cohortB}" font-family="${FONT_STACK_MONO}" font-size="13" font-weight="700">■ ${escXml(truncate(labelB, 14))}</text>
  <text x="${COL.delta}" y="252" text-anchor="end" fill="${TOKENS.textPrimary}" font-family="${FONT_STACK_MONO}" font-size="13">A − B</text>
  <text x="${COL.exp}" y="252" text-anchor="end" fill="${TOKENS.ghost}" font-family="${FONT_STACK_MONO}" font-size="13">xPts (A)</text>
  <text x="${COL.luck}" y="252" text-anchor="end" fill="${TOKENS.ghost}" font-family="${FONT_STACK_MONO}" font-size="13">Luck (A)</text>
  <text x="${COL.exp}" y="270" text-anchor="end" fill="${TOKENS.textMuted}" font-family="${FONT_STACK_SANS}" font-size="11">expected</text>
  <text x="${COL.luck}" y="270" text-anchor="end" fill="${TOKENS.textMuted}" font-family="${FONT_STACK_SANS}" font-size="11">actual − exp.</text>
  <text x="${COL.a}" y="270" text-anchor="end" fill="${TOKENS.textMuted}" font-family="${FONT_STACK_SANS}" font-size="11">${escXml(relTag(cohortA))}</text>
  <text x="${COL.b}" y="288" text-anchor="end" fill="${TOKENS.textMuted}" font-family="${FONT_STACK_SANS}" font-size="11">${escXml(relTag(cohortB))}</text>
  ${rowsSvg}
  <text x="860" y="740" fill="${TOKENS.textSecondary}" font-family="${FONT_STACK_SANS}" font-size="13">${escXml(interval)}${escXml(zText)}</text>
  <text x="860" y="762" fill="${TOKENS.textSecondary}" font-family="${FONT_STACK_SANS}" font-size="13">${escXml(headline.noise === 'within_noise' ? 'Verdict: within noise (the two NetRtg bands overlap).' : headline.noise === 'beyond_noise' ? 'Verdict: beyond noise (the two NetRtg bands do not overlap).' : headline.noise === 'low_sample' ? 'Verdict: low sample, treat differences as noise.' : 'Verdict: no data for one group.')}</text>
  <text x="860" y="784" fill="${TOKENS.textSecondary}" font-family="${FONT_STACK_SANS}" font-size="13">Colour of Δ: teal better, red worse. Pace and shot-mix rows are style, shown in white.</text>

  <!-- Footnote -->
  <line x1="76" y1="826" x2="1524" y2="826" stroke="rgba(255,255,255,0.14)"/>
  <text x="80" y="852" fill="${TOKENS.textSecondary}" font-family="${FONT_STACK_MONO}" font-size="14">Filters: ${escXml(footnote)}</text>
  <text x="1520" y="852" text-anchor="end" fill="${TOKENS.textSecondary}" font-family="${FONT_STACK_MONO}" font-size="14">${escXml(dateRange.start ?? '')} – ${escXml(dateRange.end ?? '')} • ${gamesCount} games</text>
</svg>`;
}

export function exportBroadcastSvg(result: QueryResult): void {
  const svg = buildBroadcastCardSvg(result);
  const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `fulcrum-${result.subject.id}-wowy.svg`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

export async function exportBroadcastPng(result: QueryResult): Promise<void> {
  const svg = buildBroadcastCardSvg(result);
  const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.width = 1600;
    img.height = 900;
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = (e) => reject(e);
      img.src = url;
    });
    const canvas = document.createElement('canvas');
    canvas.width = 3200; // 2x high-DPI broadcast export
    canvas.height = 1800;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.scale(2, 2);
    ctx.drawImage(img, 0, 0, 1600, 900);
    const pngUrl = canvas.toDataURL('image/png');
    const a = document.createElement('a');
    a.href = pngUrl;
    a.download = `fulcrum-${result.subject.id}-wowy@2x.png`;
    document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    URL.revokeObjectURL(url);
  }
}
