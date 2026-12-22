import { luckWording, type DataSource, type QueryResult } from '@fulcrum/core';
import { DATA_SOURCE_LABEL } from '../lib/data-source';
import {
  COURT_HEIGHT,
  NOISE_OUTLINE_DASH,
  COURT_LINE_STROKE,
  COURT_LINE_WIDTH,
  courtLineShapes,
  formatZoneValue,
  kebab,
  zoneColorScale,
  zoneLabelAnchor,
  zoneLook,
} from '../lib/court-shared';
import { bandWording, cohortHasData, deltaView, emptyCohortLabels, intervalMethodsLabel, type DeltaView } from '../lib/delta-display';
import { FONT_STACK_DISPLAY, FONT_STACK_MONO, FONT_STACK_SANS, TOKENS } from '../lib/design-tokens';
import { buildHeadline } from '../lib/headline';
import { directionGlyph, type DeltaTone } from '../lib/metric-valence';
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
  /** Printed A - B text ("n/a" when a cohort is empty). */
  delta: string;
  /** The same muted / n/a decision the on-screen card uses (`lib/delta-display.ts`). */
  view: DeltaView;
  /** Second line under the delta: "±4.2 within noise" / "no data". */
  deltaNote: string;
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
export function buildBroadcastCardSvg(result: QueryResult, dataSource: DataSource): string {
  const { subject, team, cohortA, cohortB, deltaCourt, dateRange, footnote, gamesCount } = result;
  const labelA = cohortA.label;
  const labelB = cohortB.label;
  const headline = buildHeadline(result);
  const sourceLabel = DATA_SOURCE_LABEL[dataSource];
  // Monospace advance is ~0.6em; the box only has to clear the text.
  const sourceWidth = Math.round(sourceLabel.length * 15 * 0.62) + 28;

  const mode = 'freq' as const;
  const scale = zoneColorScale(mode);
  const nets = zoneNetShifts(deltaCourt.zones, mode);
  const netById = new Map(nets.map((n) => [n.zoneId, n]));
  const labelled = pickLabelledZones(nets, 6);

  const zoneSvg = deltaCourt.zones
    .map((z) => {
      // Same per-zone decision as the on-screen court: muted wash + dotted outline for within-noise zones.
      const look = zoneLook(z, mode, scale);
      const outline = look.withinNoise
        ? `stroke="${TOKENS.chalk}" stroke-width="0.2" stroke-dasharray="${NOISE_OUTLINE_DASH}"`
        : 'stroke="rgba(217,211,199,0.4)" stroke-width="0.18"';
      const base = `<path data-zone="${escXml(z.zoneId)}"${look.withinNoise ? ' data-within-noise="true"' : ''} d="${z.path}" fill="${look.fill}" ${outline}/>`;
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
  const uncalibrated = result.inferenceBasis.calibration === 'uncalibrated';
  const { shotModel } = result.inferenceBasis;
  const isLuck = shotModel.basis === 'shooter_adjusted';
  const luckWords = luckWording(shotModel);
  const lucky = (actual: number, expected: number) => fmtSigned(actual - expected);
  const luckyPp = (actual: number, expected: number) => `${actual - expected >= 0 ? '+' : ''}${((actual - expected) * 100).toFixed(1)} pp`;

  const fmtA = (id: string, text: string) => (cohortHasData(result, 'a', id) ? text : 'n/a');
  const fmtB = (id: string, text: string) => (cohortHasData(result, 'b', id) ? text : 'n/a');
  const makeRow = (
    id: string,
    label: string,
    note: string,
    kind: 'signed' | 'num' | 'pct',
    a: number,
    b: number,
    extra: { expected: string; luck: string },
  ): ExportRow => {
    const view = deltaView(result, id);
    const fmt = (v: number) => (kind === 'signed' ? fmtSigned(v) : kind === 'num' ? v.toFixed(1) : fmtPct(v));
    const half = view.interval ? view.interval.halfWidth : null;
    const halfText = half === null ? '' : kind === 'pct' ? `±${(half * 100).toFixed(1)}` : `±${half.toFixed(1)}`;
    const deltaNote =
      view.state === 'no_data'
        ? `no data in ${truncate(emptyCohortLabels(result, id).join(' and '), 22)}`
        : view.state === 'uncalibrated'
          ? `${halfText} uncalibrated`
          : view.state === 'within_noise'
          ? `${halfText} within noise`
          : halfText;
    return {
      id,
      label,
      note,
      a: fmtA(id, fmt(a)),
      b: fmtB(id, fmt(b)),
      delta: view.delta === null ? 'n/a' : kind === 'pct' ? fmtPpDelta(view.delta) : fmtSigned(view.delta),
      view,
      deltaNote,
      expected: cohortHasData(result, 'a', id) ? extra.expected : 'n/a',
      luck: cohortHasData(result, 'a', id) ? extra.luck : 'n/a',
    };
  };

  const rows: ExportRow[] = [
    makeRow('netRtg', 'NetRtg', 'A − B pts/100', 'signed', cohortA.netRtg, cohortB.netRtg, {
      expected: fmtSigned(cohortA.xNetRtg),
      luck: fmtSigned(cohortA.luckNetDelta),
    }),
    makeRow('offRtg', 'OffRtg', 'pts/100', 'num', cohortA.offRtg, cohortB.offRtg, {
      expected: cohortA.xOffRtg.toFixed(1),
      luck: fmtSigned(cohortA.luckOffDelta),
    }),
    makeRow('defRtg', 'DefRtg', 'lower = better', 'num', cohortA.defRtg, cohortB.defRtg, {
      expected: cohortA.xDefRtg.toFixed(1),
      luck: lucky(cohortA.defRtg, cohortA.xDefRtg),
    }),
    makeRow('tsPct', 'TS%', 'shooting', 'pct', cohortA.tsPct, cohortB.tsPct, {
      expected: fmtPct(cohortA.xTsPct),
      luck: luckyPp(cohortA.tsPct, cohortA.xTsPct),
    }),
    makeRow('efgPct', 'eFG%', 'shooting', 'pct', cohortA.efgPct, cohortB.efgPct, {
      expected: fmtPct(cohortA.xEfgPct),
      luck: luckyPp(cohortA.efgPct, cohortA.xEfgPct),
    }),
    makeRow('pace', 'Pace', 'poss/48m (style)', 'num', cohortA.pace, cohortB.pace, { expected: '—', luck: '—' }),
    makeRow('rimFreq', 'Rim%', isOnOff ? 'team' : 'subject', 'pct', cohortA.rimFreq, cohortB.rimFreq, {
      expected: '—',
      luck: '—',
    }),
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
        ${r.view.muted ? `<rect data-role="noise-outline" x="${COL.delta - 108}" y="${y - 22}" width="114" height="27" rx="4" fill="none" stroke="${TOKENS.zero}" stroke-width="1.2" stroke-dasharray="4 3"/>` : ''}
        <text x="${COL.delta}" y="${y}" text-anchor="end" fill="${r.view.muted ? TOKENS.textSecondary : TONE_COLOR[r.view.tone]}" font-family="${FONT_STACK_MONO}" font-size="19" font-weight="700">${escXml(`${r.view.glyph} ${r.delta}`)}</text>
        <text x="${COL.delta}" y="${y + 13}" text-anchor="end" fill="${TOKENS.textSecondary}" font-family="${FONT_STACK_SANS}" font-size="11">${escXml(r.deltaNote)}</text>
        <text x="${COL.exp}" y="${y}" text-anchor="end" fill="${TOKENS.ghost}" font-family="${FONT_STACK_MONO}" font-size="14">${escXml(r.expected)}</text>
        <text x="${COL.luck}" y="${y}" text-anchor="end" fill="${TOKENS.ghost}" font-family="${FONT_STACK_MONO}" font-size="14">${escXml(r.luck)}</text>
      `;
    })
    .join('\n');

  // Uncertainty line: wording comes from the interval method carried in the data (ADR-0019), z from
  // the BH-adjusted delta inference of the same metric the verdict reads.
  const hA = cohortA.halos['netRtg'];
  const hB = cohortB.halos['netRtg'];
  const netView = deltaView(result, 'netRtg');
  const interval =
    hA && hB && netView.state !== 'no_data'
      ? `NetRtg 95% band (${intervalMethodsLabel(result, ['netRtg'])}): ${labelA} ${fmtSigned(hA.ciLow)} to ${fmtSigned(hA.ciHigh)}; ${labelB} ${fmtSigned(hB.ciLow)} to ${fmtSigned(hB.ciHigh)}`
      : '';
  const zText = netView.interval && netView.state !== 'uncalibrated' ? `  •  z = ${netView.interval.z.toFixed(2)}, BH p = ${netView.interval.pAdj.toFixed(3)}` : '';
  const verdictText =
    headline.noise === 'within_noise'
      ? 'Verdict: within noise (the A − B NetRtg interval includes 0, Benjamini-Hochberg adjusted).'
      : headline.noise === 'beyond_noise'
        ? 'Verdict: beyond noise (the A − B NetRtg interval excludes 0, Benjamini-Hochberg adjusted).'
        : headline.noise === 'uncalibrated'
          ? 'Verdict: not tested. Constants are not calibrated for this dataset.'
          : headline.noise === 'low_sample'
          ? 'Verdict: low sample, treat differences as noise.'
          : 'Verdict: no data for one group.';
  const bandsNote = bandWording(result, rows.map((r) => r.id));

  const relTag = (c: typeof cohortA) => `${c.possessions.toLocaleString()} poss, ${c.reliability} reliability`;

  const rampStops = [-0.1, -0.05, 0, 0.05, 0.1]
    .map((v, i) => `<stop offset="${i * 25}%" stop-color="${scale(v)}"/>`)
    .join('');

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="900" viewBox="0 0 1600 900" role="img" aria-label="${escXml(`${subject.name} ${labelA} versus ${labelB}. ${sourceLabel}`)}">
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
  <rect x="${1520 - sourceWidth}" y="56" width="${sourceWidth}" height="30" rx="6" fill="none" stroke="${TOKENS.chalk}" stroke-width="1.2" stroke-dasharray="4 3"/>
  <text data-role="data-source" x="${1520 - sourceWidth / 2}" y="76" text-anchor="middle" fill="${TOKENS.textPrimary}" font-family="${FONT_STACK_MONO}" font-size="15" font-weight="700">${escXml(sourceLabel)}</text>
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
  <rect x="540" y="784" width="16" height="12" fill="${TOKENS.zero}" stroke="${TOKENS.chalk}" stroke-width="1.2" stroke-dasharray="1.5 1.5"/>
  <text x="564" y="795" fill="${TOKENS.textSecondary}" font-family="${FONT_STACK_SANS}" font-size="13">Grey + dotted = within noise</text>

  <!-- Split table: headers use the real group labels -->
  <text x="${COL.metric}" y="252" fill="${TOKENS.textSecondary}" font-family="${FONT_STACK_MONO}" font-size="13">METRIC</text>
  <text x="${COL.a}" y="252" text-anchor="end" fill="${TOKENS.cohortA}" font-family="${FONT_STACK_MONO}" font-size="13" font-weight="700">● ${escXml(truncate(labelA, 14))}</text>
  <text x="${COL.b}" y="252" text-anchor="end" fill="${TOKENS.cohortB}" font-family="${FONT_STACK_MONO}" font-size="13" font-weight="700">■ ${escXml(truncate(labelB, 14))}</text>
  <text x="${COL.delta}" y="252" text-anchor="end" fill="${TOKENS.textPrimary}" font-family="${FONT_STACK_MONO}" font-size="13">A − B</text>
  <text x="${COL.exp}" y="252" text-anchor="end" fill="${TOKENS.ghost}" font-family="${FONT_STACK_MONO}" font-size="13">xPts (A)</text>
  <text x="${COL.luck}" y="252" text-anchor="end" fill="${TOKENS.ghost}" font-family="${FONT_STACK_MONO}" font-size="13">${isLuck ? 'Luck (A)' : 'vs Exp (A)'}</text>
  <text x="${COL.exp}" y="270" text-anchor="end" fill="${TOKENS.textMuted}" font-family="${FONT_STACK_SANS}" font-size="11">expected</text>
  <text x="${COL.luck}" y="270" text-anchor="end" fill="${TOKENS.textMuted}" font-family="${FONT_STACK_SANS}" font-size="11">${isLuck ? 'actual − exp.' : 'incl. skill'}</text>
  <text x="${COL.a}" y="270" text-anchor="end" fill="${TOKENS.textMuted}" font-family="${FONT_STACK_SANS}" font-size="11">${escXml(relTag(cohortA))}</text>
  <text x="${COL.b}" y="288" text-anchor="end" fill="${TOKENS.textMuted}" font-family="${FONT_STACK_SANS}" font-size="11">${escXml(relTag(cohortB))}</text>
  ${rowsSvg}
  <text x="860" y="740" fill="${TOKENS.textSecondary}" font-family="${FONT_STACK_SANS}" font-size="13">${escXml(interval)}${escXml(zText)}</text>
  <text x="860" y="762" fill="${TOKENS.textSecondary}" font-family="${FONT_STACK_SANS}" font-size="13">${escXml(verdictText)}</text>
  <text x="860" y="784" fill="${TOKENS.textSecondary}" font-family="${FONT_STACK_SANS}" font-size="13">${escXml(`Δ ± = ${bandsNote}. Teal better, red worse, only when distinguishable; dashed box = within noise or n/a. Pace and shot mix are style.`)}</text>
  ${uncalibrated || luckWords.warning ? `<text data-role="basis-note" x="860" y="806" fill="${TOKENS.textSecondary}" font-family="${FONT_STACK_SANS}" font-size="13">${escXml([uncalibrated ? 'Uncalibrated constant-sigma intervals: descriptive only.' : '', isLuck ? '' : `Actual − expected = ${luckWords.noun}, not luck.`].filter(Boolean).join(' '))}</text>` : ''}

  <!-- Footnote -->
  <line x1="76" y1="826" x2="1524" y2="826" stroke="rgba(255,255,255,0.14)"/>
  <text x="80" y="852" fill="${TOKENS.textSecondary}" font-family="${FONT_STACK_MONO}" font-size="14">Filters: ${escXml(footnote)}</text>
  <text x="1520" y="852" text-anchor="end" fill="${TOKENS.textSecondary}" font-family="${FONT_STACK_MONO}" font-size="14">${escXml(dateRange.start ?? '')} – ${escXml(dateRange.end ?? '')} • ${gamesCount} games</text>
</svg>`;
}

export function exportBroadcastSvg(result: QueryResult, dataSource: DataSource): void {
  const svg = buildBroadcastCardSvg(result, dataSource);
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

export async function exportBroadcastPng(result: QueryResult, dataSource: DataSource): Promise<void> {
  const svg = buildBroadcastCardSvg(result, dataSource);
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
