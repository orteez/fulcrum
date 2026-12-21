import * as d3 from 'd3';
import { NBA_CORNER_BREAK_Y, NBAPlugin, type QueryResult } from '@fulcrum/core';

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

/**
 * Generates a standalone 1600×900 high-DPI broadcast-ready SVG card combining the
 * WOWY Delta Court, Luck-Adjusted Split metrics, and auto-generated footnotes.
 */
export function buildBroadcastCardSvg(result: QueryResult): string {
  const { subject, team, cohortA, cohortB, deltas, deltaCourt, dateRange, footnote, gamesCount } = result;

  const colorScale = d3
    .scaleLinear<string>()
    .domain([-0.1, 0, 0.1])
    .range(['#ef5b5b', '#2b2a27', '#2ec4b6'])
    .clamp(true);

  const rimY = NBAPlugin.surface.targetY;
  const r3 = NBAPlugin.surface.threePtRadius ?? 23.75;
  const cx3 = NBAPlugin.surface.cornerThreeX ?? 22;
  const cby = NBA_CORNER_BREAK_Y;

  const zoneSvg = deltaCourt.zones
    .map((z) => {
      const fill = colorScale(z.freqDelta);
      return `<path d="${z.path}" fill="${fill}" fill-opacity="0.84" stroke="rgba(217,211,199,0.3)" stroke-width="0.18"/>`;
    })
    .join('\n');

  const zoneLabels = deltaCourt.zones
    .map((z) => {
      const y = 40 - z.cy + (z.zoneId === 'rim' ? 1.6 : 0.4);
      const txt = `${z.freqDelta >= 0 ? '+' : ''}${(z.freqDelta * 100).toFixed(1)}%`;
      return `<text x="${z.cx}" y="${y.toFixed(2)}" text-anchor="middle" fill="#eef2f6" font-family="JetBrains Mono, monospace" font-size="1.4" font-weight="700" stroke="#0c0f14" stroke-width="0.22" paint-order="stroke">${txt}</text>`;
    })
    .join('\n');

  const arrows = deltaCourt.shiftVectors
    .map((v) => {
      const x1 = v.fromX;
      const y1 = 40 - v.fromY;
      const x2 = v.toX;
      const y2 = 40 - v.toY;
      return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="#eef2f6" stroke-width="${(0.24 + v.magnitude * 4.5).toFixed(2)}" marker-end="url(#bc-arrow)" opacity="0.92"/>`;
    })
    .join('\n');

  const isOnOff = result.ast.wowy.withIds.length === 0 && result.ast.wowy.withoutIds.length === 0;
  const rows: Array<{ label: string; a: string; b: string; delta: string; pos: boolean; luck: string }> = [
    { label: 'NetRtg', a: fmtSigned(cohortA.netRtg), b: fmtSigned(cohortB.netRtg), delta: fmtSigned(deltas.netRtg), pos: deltas.netRtg >= 0, luck: `xΔ ${fmtSigned(deltas.xNetRtg)}` },
    { label: 'OffRtg', a: cohortA.offRtg.toFixed(1), b: cohortB.offRtg.toFixed(1), delta: fmtSigned(deltas.offRtg), pos: deltas.offRtg >= 0, luck: `luck ${fmtSigned(cohortA.luckOffDelta)}` },
    { label: 'DefRtg', a: cohortA.defRtg.toFixed(1), b: cohortB.defRtg.toFixed(1), delta: fmtSigned(deltas.defRtg), pos: deltas.defRtg <= 0, luck: `xA ${cohortA.xDefRtg.toFixed(1)}` },
    { label: 'TS%', a: `${(cohortA.tsPct * 100).toFixed(1)}%`, b: `${(cohortB.tsPct * 100).toFixed(1)}%`, delta: `${deltas.tsPct >= 0 ? '+' : ''}${(deltas.tsPct * 100).toFixed(1)}pp`, pos: deltas.tsPct >= 0, luck: `xTS ${(cohortA.xTsPct * 100).toFixed(1)}%` },
    { label: 'eFG%', a: `${(cohortA.efgPct * 100).toFixed(1)}%`, b: `${(cohortB.efgPct * 100).toFixed(1)}%`, delta: `${deltas.efgPct >= 0 ? '+' : ''}${(deltas.efgPct * 100).toFixed(1)}pp`, pos: deltas.efgPct >= 0, luck: `xeFG ${(cohortA.xEfgPct * 100).toFixed(1)}%` },
    { label: 'Pace', a: cohortA.pace.toFixed(1), b: cohortB.pace.toFixed(1), delta: fmtSigned(deltas.pace), pos: true, luck: 'poss/48m' },
    { label: 'Rim%', a: `${(cohortA.rimFreq * 100).toFixed(1)}%`, b: `${(cohortB.rimFreq * 100).toFixed(1)}%`, delta: `${deltas.rimFreq >= 0 ? '+' : ''}${(deltas.rimFreq * 100).toFixed(1)}pp`, pos: deltas.rimFreq >= 0, luck: isOnOff ? 'team' : 'subject' },
  ];

  const rowsSvg = rows
    .map((r, i) => {
      const y = 300 + i * 66;
      const dColor = r.pos ? '#6de0d4' : '#f79292';
      return `
        <rect x="860" y="${y - 34}" width="676" height="54" rx="8" fill="#0c0f14" stroke="rgba(255,255,255,0.08)" />
        <text x="886" y="${y}" fill="#eef2f6" font-family="Inter, sans-serif" font-size="22" font-weight="600">${escXml(r.label)}</text>
        <text x="1030" y="${y}" fill="#e2a857" font-family="JetBrains Mono, monospace" font-size="16">${escXml(r.luck)}</text>
        <text x="1220" y="${y}" text-anchor="end" fill="#6de0d4" font-family="JetBrains Mono, monospace" font-size="20">${escXml(r.a)}</text>
        <text x="1335" y="${y}" text-anchor="end" fill="#f79292" font-family="JetBrains Mono, monospace" font-size="20">${escXml(r.b)}</text>
        <text x="1510" y="${y}" text-anchor="end" fill="${dColor}" font-family="JetBrains Mono, monospace" font-size="23" font-weight="700">${escXml(r.delta)}</text>
      `;
    })
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="900" viewBox="0 0 1600 900">
  <defs>
    <marker id="bc-arrow" viewBox="0 0 10 10" refX="7" refY="5" markerWidth="4.2" markerHeight="4.2" orient="auto-start-reverse">
      <path d="M 0 1 L 9 5 L 0 9 z" fill="#eef2f6"/>
    </marker>
  </defs>
  <rect width="1600" height="900" fill="#0c0f14"/>
  <rect x="44" y="40" width="1512" height="820" rx="18" fill="#131820" stroke="rgba(255,255,255,0.1)"/>

  <!-- Header -->
  <text x="80" y="96" fill="#2ec4b6" font-family="JetBrains Mono, monospace" font-size="16" font-weight="600" letter-spacing="2">FULCRUM ANALYTICS • NBA WOWY REPORT</text>
  <text x="80" y="148" fill="#eef2f6" font-family="Space Grotesk, sans-serif" font-size="44" font-weight="700">${escXml(subject.name)} (${escXml(team.abbr)}) — ${escXml(cohortA.label)}</text>
  <text x="80" y="182" fill="#9ba7b8" font-family="Inter, sans-serif" font-size="20">Compared vs ${escXml(cohortB.label)}  •  ${cohortA.possessions.toLocaleString()} vs ${cohortB.possessions.toLocaleString()} poss</text>

  <!-- Court Panel -->
  <rect x="76" y="218" width="740" height="568" rx="14" fill="#181613" stroke="rgba(255,255,255,0.08)"/>
  <text x="102" y="256" fill="#eef2f6" font-family="Space Grotesk, sans-serif" font-size="20" font-weight="600">WOWY Delta Court (Δ Shot Frequency &amp; Flow)</text>
  <svg x="94" y="270" width="704" height="500" viewBox="-26 -1 52 42">
    <g transform="translate(0,40) scale(1,-1)">
      ${zoneSvg}
      <g fill="none" stroke="rgba(217,211,199,0.78)" stroke-width="0.24">
        <rect x="-25" y="0" width="50" height="40" stroke-opacity="0.45"/>
        <rect x="-8" y="0" width="16" height="19"/>
        <path d="M -6 19 A 6 6 0 0 0 6 19"/>
        <path d="M -4 ${rimY} A 4 4 0 0 0 4 ${rimY}"/>
        <line x1="${-cx3}" y1="0" x2="${-cx3}" y2="${cby}"/>
        <line x1="${cx3}" y1="0" x2="${cx3}" y2="${cby}"/>
        <path d="M ${-cx3} ${cby} A ${r3} ${r3} 0 0 0 ${cx3} ${cby}"/>
        <circle cx="0" cy="${rimY}" r="0.75" stroke="#e2a857"/>
      </g>
    </g>
    ${arrows}
    ${zoneLabels}
  </svg>

  <!-- Split Table Headers -->
  <text x="860" y="248" fill="#9ba7b8" font-family="JetBrains Mono, monospace" font-size="14">METRIC</text>
  <text x="1030" y="248" fill="#e2a857" font-family="JetBrains Mono, monospace" font-size="14">EXPECTED / LUCK</text>
  <text x="1220" y="248" text-anchor="end" fill="#6de0d4" font-family="JetBrains Mono, monospace" font-size="14">COHORT A</text>
  <text x="1335" y="248" text-anchor="end" fill="#f79292" font-family="JetBrains Mono, monospace" font-size="14">COHORT B</text>
  <text x="1510" y="248" text-anchor="end" fill="#eef2f6" font-family="JetBrains Mono, monospace" font-size="14">DELTA</text>
  ${rowsSvg}

  <!-- Footnote -->
  <line x1="76" y1="808" x2="1524" y2="808" stroke="rgba(255,255,255,0.1)"/>
  <text x="80" y="838" fill="#6c7788" font-family="JetBrains Mono, monospace" font-size="15">Filters: ${escXml(footnote)}</text>
  <text x="1520" y="838" text-anchor="end" fill="#6c7788" font-family="JetBrains Mono, monospace" font-size="15">${escXml(dateRange.start ?? '')} – ${escXml(dateRange.end ?? '')} • ${gamesCount} games • DuckDB/Parquet OLAP</text>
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
