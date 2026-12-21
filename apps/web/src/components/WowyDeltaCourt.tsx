import React, { useMemo, useState } from 'react';
import * as d3 from 'd3';
import { NBA_CORNER_BREAK_Y, NBAPlugin, type QueryResult, type ZoneSplitStat } from '@fulcrum/core';

interface WowyDeltaCourtProps {
  result: QueryResult;
}

type CourtMode = 'freq' | 'pps';

/** Convert NBA half-court (y: 0..47 baseline at bottom) to SVG coords (y flipped) */
const H = 40;
function sy(y: number): number {
  return H - y;
}

/** Transform a native SVG path string (x: -25..25, y: 0..47) into flipped SVG space using a transform group */
function formatSigned(val: number, suffix = '', digits = 1): string {
  const s = val >= 0 ? '+' : '';
  return `${s}${val.toFixed(digits)}${suffix}`;
}

export const WowyDeltaCourt: React.FC<WowyDeltaCourtProps> = ({ result }) => {
  const [mode, setMode] = useState<CourtMode>('freq');
  const [showDots, setShowDots] = useState(false);
  const [hoveredZoneId, setHoveredZoneId] = useState<string | null>(null);

  const { deltaCourt, cohortA, cohortB, subject } = result;

  const colorScale = useMemo(() => {
    const domain = mode === 'freq' ? [-0.1, 0, 0.1] : [-0.25, 0, 0.25];
    return d3
      .scaleLinear<string>()
      .domain(domain)
      .range(['#ef5b5b', '#2b2a27', '#2ec4b6'])
      .clamp(true);
  }, [mode]);

  const activeZone: ZoneSplitStat | undefined = useMemo(() => {
    if (hoveredZoneId) {
      return deltaCourt.zones.find((z) => z.zoneId === hoveredZoneId);
    }
    // Default inspector to largest absolute shot-diet shift zone
    return [...deltaCourt.zones].sort(
      (a, b) => Math.abs(b.freqDelta) - Math.abs(a.freqDelta),
    )[0];
  }, [deltaCourt.zones, hoveredZoneId]);

  const rimY = NBAPlugin.surface.targetY; // 4.75
  const r3 = NBAPlugin.surface.threePtRadius ?? 23.75;
  const cx3 = NBAPlugin.surface.cornerThreeX ?? 22;
  const cby = NBA_CORNER_BREAK_Y;
  const paintW = NBAPlugin.surface.paintHalfWidth ?? 8;
  const paintL = NBAPlugin.surface.paintLength ?? 19;

  return (
    <section className="panel" aria-labelledby="delta-court-title">
      <div className="panel-header">
        <div>
          <h2 id="delta-court-title" className="panel-title">
            WOWY Delta Court — {subject.shortName}
          </h2>
          <p className="panel-subtitle">
            Shot-diet shift vectors &amp; diverging zone heatmap ({cohortA.label} minus {cohortB.label})
          </p>
        </div>

        <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
          <div className="segmented" role="group" aria-label="Delta court metric mode">
            <button
              id="court-mode-freq"
              type="button"
              className={mode === 'freq' ? 'active' : ''}
              onClick={() => setMode('freq')}
            >
              Δ Freq %
            </button>
            <button
              id="court-mode-pps"
              type="button"
              className={mode === 'pps' ? 'active' : ''}
              onClick={() => setMode('pps')}
            >
              Δ Eff (PPS)
            </button>
          </div>
          <button
            id="court-dots-toggle"
            type="button"
            className={`btn ${showDots ? 'btn-primary' : ''}`}
            onClick={() => setShowDots((v) => !v)}
          >
            {showDots ? 'Dots On' : 'Dots'}
          </button>
        </div>
      </div>

      <div className="court-frame">
        <svg
          className="court-svg"
          viewBox="-26 -1.2 52 42.4"
          role="img"
          aria-label={`NBA half-court WOWY delta visualization for ${subject.name}`}
        >
          <defs>
            <pattern
              id="low-sample-hatch"
              width="1.6"
              height="1.6"
              patternUnits="userSpaceOnUse"
              patternTransform="rotate(45)"
            >
              <line x1="0" y1="0" x2="0" y2="1.6" stroke="rgba(255,255,255,0.14)" strokeWidth="0.35" />
            </pattern>
            <marker
              id="shift-arrow-head"
              viewBox="0 0 10 10"
              refX="7"
              refY="5"
              markerWidth="4.2"
              markerHeight="4.2"
              orient="auto-start-reverse"
            >
              <path d="M 0 1 L 9 5 L 0 9 z" fill="#eef2f6" />
            </marker>
            <marker
              id="centroid-arrow-head"
              viewBox="0 0 10 10"
              refX="7"
              refY="5"
              markerWidth="4"
              markerHeight="4"
              orient="auto-start-reverse"
            >
              <path d="M 0 1 L 9 5 L 0 9 z" fill="#e2a857" />
            </marker>
          </defs>

          {/* Native coordinate group flipped vertically so y=0 baseline renders at bottom */}
          <g transform={`translate(0, ${H}) scale(1, -1)`}>
            {/* Diverging heat zones */}
            {deltaCourt.zones.map((z) => {
              const metricVal = mode === 'freq' ? z.freqDelta : z.ppsDelta;
              // ADR-0019: only statistically distinguishable zones are emphasised; no-data zones are neutral.
              const sig = mode === 'freq' ? z.freqSignificant : z.ppsSignificant;
              const fill = metricVal === null || z.noData ? '#2b2a27' : colorScale(metricVal);
              const isSelected = activeZone?.zoneId === z.zoneId;
              return (
                <g key={z.zoneId}>
                  <path
                    d={z.path}
                    fill={fill}
                    fillOpacity={isSelected ? 0.92 : sig ? 0.78 : 0.3}
                    stroke={isSelected ? '#eef2f6' : 'rgba(217, 211, 199, 0.28)'}
                    strokeWidth={isSelected ? 0.34 : 0.16}
                    strokeDasharray={z.noData ? '0.6 0.5' : undefined}
                    className="court-zone"
                    onMouseEnter={() => setHoveredZoneId(z.zoneId)}
                    onClick={() => setHoveredZoneId(z.zoneId)}
                  />
                  {z.lowSample && (
                    <path
                      d={z.path}
                      fill="url(#low-sample-hatch)"
                      pointerEvents="none"
                    />
                  )}
                </g>
              );
            })}

            {/* Optional sampled shot dots */}
            {showDots &&
              deltaCourt.shotDots.map((dot, idx) => (
                <circle
                  key={idx}
                  cx={dot.x}
                  cy={dot.y}
                  r={dot.made ? 0.42 : 0.34}
                  fill={dot.cohort === 'a' ? '#2ec4b6' : '#ef5b5b'}
                  fillOpacity={dot.made ? 0.78 : 0.28}
                  stroke={dot.made ? '#eef2f6' : 'none'}
                  strokeWidth={dot.made ? 0.08 : 0}
                  pointerEvents="none"
                />
              ))}

            {/* Hardwood / Chalk NBA Court Lines */}
            <g fill="none" stroke="rgba(217, 211, 199, 0.78)" strokeWidth="0.22" pointerEvents="none">
              <rect x="-25" y="0" width="50" height="40" strokeOpacity="0.45" />
              {/* Paint */}
              <rect x={-paintW} y="0" width={paintW * 2} height={paintL} />
              <line x1="-6" y1="0" x2="-6" y2={paintL} strokeOpacity="0.3" />
              <line x1="6" y1="0" x2="6" y2={paintL} strokeOpacity="0.3" />
              {/* Free throw circle */}
              <path d={`M -6 ${paintL} A 6 6 0 0 0 6 ${paintL}`} />
              <path d={`M -6 ${paintL} A 6 6 0 0 1 6 ${paintL}`} strokeDasharray="0.9 0.9" strokeOpacity="0.45" />
              {/* Restricted area */}
              <path d={`M -4 ${rimY} A 4 4 0 0 0 4 ${rimY}`} />
              {/* 3-point arc + corners */}
              <line x1={-cx3} y1="0" x2={-cx3} y2={cby} />
              <line x1={cx3} y1="0" x2={cx3} y2={cby} />
              <path d={`M ${-cx3} ${cby} A ${r3} ${r3} 0 0 0 ${cx3} ${cby}`} />
              {/* Backboard & Rim */}
              <line x1="-3" y1="4" x2="3" y2="4" strokeWidth="0.34" />
              <circle cx="0" cy={rimY} r="0.75" stroke="#e2a857" strokeWidth="0.28" />
            </g>
          </g>

          {/* Directional Shot-Diet Shift Vectors (drawn in unflipped SVG coords for upright labels) */}
          <g pointerEvents="none">
            {deltaCourt.shiftVectors.map((vec) => {
              const rawX1 = vec.fromX;
              const rawY1 = sy(vec.fromY);
              const rawX2 = vec.toX;
              const rawY2 = sy(vec.toY);
              const rawDx = rawX2 - rawX1;
              const rawDy = rawY2 - rawY1;
              const rawLen = Math.hypot(rawDx, rawDy) || 1;
              const ux = rawDx / rawLen;
              const uy = rawDy / rawLen;
              const trimStart = Math.min(3.0, rawLen * 0.16);
              const trimEnd = Math.min(3.6, rawLen * 0.2);
              const x1 = rawX1 + ux * trimStart;
              const y1 = rawY1 + uy * trimStart;
              const x2 = rawX2 - ux * trimEnd;
              const y2 = rawY2 - uy * trimEnd;
              const mx = (x1 + x2) / 2;
              const my = (y1 + y2) / 2;
              const dx = x2 - x1;
              const dy = y2 - y1;
              const len = Math.hypot(dx, dy) || 1;
              // Perpendicular curve offset so opposing arrows never collide
              const bend = Math.min(3.6, len * 0.18);
              const cx = mx + (-dy / len) * bend;
              const cy = my + (dx / len) * bend;
              const strokeW = 0.2 + Math.min(0.6, vec.magnitude * 4.8);
              const d = `M ${x1.toFixed(2)} ${y1.toFixed(2)} Q ${cx.toFixed(2)} ${cy.toFixed(2)} ${x2.toFixed(2)} ${y2.toFixed(2)}`;
              return (
                <g key={`${vec.fromZoneId}->${vec.toZoneId}`}>
                  <path
                    d={d}
                    fill="none"
                    stroke="rgba(12, 15, 20, 0.72)"
                    strokeWidth={strokeW + 0.34}
                    strokeLinecap="round"
                  />
                  <path
                    d={d}
                    fill="none"
                    stroke="#eef2f6"
                    strokeWidth={strokeW}
                    strokeLinecap="round"
                    markerEnd="url(#shift-arrow-head)"
                    opacity="0.92"
                  />
                  <rect
                    x={cx - 2.3}
                    y={cy - 1.1}
                    width="4.6"
                    height="2.1"
                    rx="0.55"
                    fill="rgba(12, 15, 20, 0.88)"
                    stroke="rgba(255,255,255,0.22)"
                    strokeWidth="0.12"
                  />
                  <text
                    x={cx}
                    y={cy + 0.38}
                    textAnchor="middle"
                    fill="#eef2f6"
                    fontSize="1.15"
                    fontFamily="JetBrains Mono, monospace"
                    fontWeight="600"
                  >
                    {vec.label}
                  </text>
                </g>
              );
            })}

            {/* Centroid Shift Vector (amber dashed) */}
            {deltaCourt.centroidShift && deltaCourt.centroidShift.distanceFt >= 0.4 && (
              <g>
                <line
                  x1={deltaCourt.centroidShift.fromX}
                  y1={sy(deltaCourt.centroidShift.fromY)}
                  x2={deltaCourt.centroidShift.toX}
                  y2={sy(deltaCourt.centroidShift.toY)}
                  stroke="#e2a857"
                  strokeWidth="0.28"
                  strokeDasharray="0.8 0.55"
                  markerEnd="url(#centroid-arrow-head)"
                />
                <circle
                  cx={deltaCourt.centroidShift.fromX}
                  cy={sy(deltaCourt.centroidShift.fromY)}
                  r="0.52"
                  fill="none"
                  stroke="#e2a857"
                  strokeWidth="0.22"
                />
                <circle
                  cx={deltaCourt.centroidShift.toX}
                  cy={sy(deltaCourt.centroidShift.toY)}
                  r="0.56"
                  fill="#e2a857"
                />
              </g>
            )}
          </g>

          {/* Zone delta labels */}
          <g pointerEvents="none">
            {deltaCourt.zones.map((z) => {
              const valText =
                mode === 'freq'
                  ? formatSigned(z.freqDelta * 100, '%', 1)
                  : z.ppsDelta === null
                    ? '—'
                    : formatSigned(z.ppsDelta, '', 2);
              const ly =
                z.zoneId === 'paint'
                  ? sy(z.cy) - 2.4
                  : sy(z.cy) + (z.zoneId === 'atb_3' ? 0 : 0.4);
              const labelY = z.zoneId === 'rim' ? sy(2.8) : ly;
              const isCorner = z.zoneId.startsWith('corner_');
              return (
                <g key={`lbl-${z.zoneId}`} transform={`translate(${z.cx}, ${labelY})`}>
                  {!isCorner && (
                    <text
                      y="-0.8"
                      textAnchor="middle"
                      fill="rgba(238, 242, 246, 0.72)"
                      fontSize="1.05"
                      fontFamily="Inter, sans-serif"
                      fontWeight="500"
                    >
                      {z.shortLabel}
                    </text>
                  )}
                  <text
                    y={isCorner ? 0.2 : 0.9}
                    textAnchor="middle"
                    fill="#eef2f6"
                    fontSize={isCorner ? '0.92' : '1.48'}
                    fontFamily="JetBrains Mono, monospace"
                    fontWeight="600"
                    stroke="rgba(12,15,20,0.65)"
                    strokeWidth="0.22"
                    paintOrder="stroke"
                  >
                    {valText}
                  </text>
                </g>
              );
            })}
          </g>
        </svg>
      </div>

      <div className="court-legend-bar">
        <div className="diverging-scale">
          <span className="tabular">{mode === 'freq' ? '-10%' : '-0.25'}</span>
          <span className="scale-ramp" />
          <span className="tabular">{mode === 'freq' ? '+10%' : '+0.25'}</span>
          <span>({mode === 'freq' ? 'share' : 'PPS'})</span>
        </div>
        <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
          <span>Arrows = shot-diet flow</span>
          {deltaCourt.centroidShift && (
            <span className="tabular" style={{ color: 'var(--ghost)' }}>
              Centroid Δ {deltaCourt.centroidShift.distanceFt.toFixed(1)} ft
            </span>
          )}
        </div>
      </div>

      {/* Interactive Zone Inspector */}
      {activeZone && (
        <div className="zone-inspector" aria-live="polite">
          <div>
            <div className="inspector-cell-label">Zone</div>
            <div className="inspector-cell-val" style={{ fontFamily: 'var(--font-sans)', fontWeight: 600 }}>
              {activeZone.label}
            </div>
            <div style={{ fontSize: 10, color: 'var(--text-muted)' }}>
              {activeZone.withAttempts} vs {activeZone.withoutAttempts} FGA
              {activeZone.lowSample ? ' • Low n' : ''}
            </div>
          </div>
          <div>
            <div className="inspector-cell-label">Shot Share</div>
            <div className="inspector-cell-val">
              {(activeZone.withFreq * 100).toFixed(1)}% vs {(activeZone.withoutFreq * 100).toFixed(1)}%
            </div>
            <div
              className="tabular"
              style={{
                fontSize: 11,
                color: activeZone.freqDelta >= 0 ? 'var(--pos-text)' : 'var(--neg-text)',
              }}
            >
              {formatSigned(activeZone.freqDelta * 100, '%', 1)} shift
              {activeZone.freqSignificant ? '' : ' • within noise'}
            </div>
          </div>
          <div>
            <div className="inspector-cell-label">Actual PPS (A vs B)</div>
            <div className="inspector-cell-val">
              {activeZone.withPps?.toFixed(2) ?? 'no data'} vs {activeZone.withoutPps?.toFixed(2) ?? 'no data'}
            </div>
            <div
              className="tabular"
              style={{
                fontSize: 11,
                color: (activeZone.ppsDelta ?? 0) >= 0 ? 'var(--pos-text)' : 'var(--neg-text)',
              }}
            >
              {activeZone.ppsDelta === null ? 'no data' : formatSigned(activeZone.ppsDelta, '', 2)} PPS Δ
              {activeZone.ppsSignificant ? '' : ' • within noise'}
            </div>
          </div>
          <div>
            <div className="inspector-cell-label">Shooting-Luck Ghost</div>
            <div className="inspector-cell-val" style={{ color: 'var(--ghost)' }}>
              xPPS {activeZone.withXPps?.toFixed(2) ?? '—'}
            </div>
            <div className="tabular" style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
              {activeZone.luckDeltaWith === null ? '—' : formatSigned(activeZone.luckDeltaWith, '', 2)} vs expected
            </div>
          </div>
        </div>
      )}
    </section>
  );
};
