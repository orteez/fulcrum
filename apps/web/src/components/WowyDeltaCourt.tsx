import React, { useId, useMemo, useReducer, useState } from 'react';
import { type QueryResult, type ZoneSplitStat, luckWording } from '@fulcrum/core';
import { buildHeadline } from '../lib/headline';
import { TOKENS } from '../lib/design-tokens';
import {
  COURT_LINE_STROKE,
  COURT_LINE_WIDTH,
  COURT_VIEWBOX,
  courtLineShapes,
  formatZoneValue,
  hasZoneMap,
  NOISE_OUTLINE_DASH,
  zoneColorScale,
  zoneLabelAnchor,
  zoneLook,
} from '../lib/court-shared';
import { fontUnits, labelBudget } from '../lib/viewbox-text';
import {
  formatPp,
  formatSignedNumber,
  pickLabelledZones,
  topChangedZone,
  zoneHasData,
  zoneNetShifts,
  type CourtMode,
} from '../lib/zone-shift';
import { directionGlyph } from '../lib/metric-valence';
import { activeZoneId, INITIAL_ZONE_INTERACTION, zoneInteractionReducer } from '../lib/zone-focus';
import { useContainerWidth } from './useContainerWidth';

interface WowyDeltaCourtProps {
  result: QueryResult;
  /** Overrides the measured container width (CSS px); used by narrow-viewport render tests. */
  widthPx?: number;
}

/** Convert NBA half-court (y: 0..47 baseline at bottom) to SVG coords (y flipped) */
const H = 40;
const VIEWBOX_W = 52;
function sy(y: number): number {
  return H - y;
}

export const WowyDeltaCourt: React.FC<WowyDeltaCourtProps> = ({ result, widthPx }) => {
  const [mode, setMode] = useState<CourtMode>('freq');
  const [showDots, setShowDots] = useState(false);
  const [interaction, interact] = useReducer(zoneInteractionReducer, INITIAL_ZONE_INTERACTION);
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '');
  const measured = useContainerWidth<HTMLDivElement>();
  const width = widthPx ?? measured.width;

  const { deltaCourt, cohortA, cohortB, subject } = result;
  const labelA = cohortA.label;
  const labelB = cohortB.label;

  const colorScale = useMemo(() => zoneColorScale(mode), [mode]);
  const lineShapes = useMemo(() => courtLineShapes(), []);

  const headline = useMemo(() => buildHeadline(result), [result]);
  const topZone = useMemo(() => topChangedZone(deltaCourt.zones), [deltaCourt.zones]);
  const nets = useMemo(() => zoneNetShifts(deltaCourt.zones, mode), [deltaCourt.zones, mode]);
  const netById = useMemo(() => new Map(nets.map((n) => [n.zoneId, n])), [nets]);
  const labelled = useMemo(() => pickLabelledZones(nets, labelBudget(width)), [nets, width]);

  const activeZone: ZoneSplitStat | undefined = useMemo(() => {
    const id = activeZoneId(interaction);
    if (id) {
      const found = deltaCourt.zones.find((z) => z.zoneId === id);
      if (found) return found;
    }
    return topZone;
  }, [deltaCourt.zones, interaction, topZone]);

  const fsLabel = fontUnits(1.05, width, VIEWBOX_W);
  const fsValue = fontUnits(1.4, width, VIEWBOX_W);
  const fsCorner = fontUnits(1.05, width, VIEWBOX_W);
  const showShortLabels = width >= 480;
  const noShots = deltaCourt.totalWithShots === 0 || deltaCourt.totalWithoutShots === 0;

  const zoneMap = hasZoneMap(result.ast.sport);
  const selectZone = (id: string) => interact({ type: 'select', zoneId: id });
  const unit = mode === 'freq' ? 'pp' : 'PPS';

  const zoneAria = (z: ZoneSplitStat): string => {
    if (!zoneHasData(z)) return `${z.label}: no shots from either group.`;
    const shift =
      mode === 'freq'
        ? `${formatPp(z.freqDelta)} shot share (${(z.withFreq * 100).toFixed(1)} percent versus ${(z.withoutFreq * 100).toFixed(1)} percent)`
        : `${formatSignedNumber(z.ppsDelta)} points per shot (${z.withPps?.toFixed(2) ?? 'no data'} versus ${z.withoutPps?.toFixed(2) ?? 'no data'})`;
    return `${z.label}: ${shift}, ${labelA} minus ${labelB}. ${z.withAttempts} versus ${z.withoutAttempts} shots${z.lowSample ? ', low sample' : ''}.`;
  };

  return (
    <section className="panel" aria-labelledby="delta-court-title">
      <div className="panel-header">
        <div>
          <h2 id="delta-court-title" className="panel-title">
            Shot court — {subject.shortName}
          </h2>
          <p className="panel-subtitle">
            How the shot mix changes: {labelA} minus {labelB}, in percentage points (pp) of all shots
          </p>
        </div>

        {zoneMap && (
        <div className="panel-controls">
          <div className="segmented" role="group" aria-label="Court metric">
            <button
              id="court-mode-freq"
              type="button"
              aria-pressed={mode === 'freq'}
              className={mode === 'freq' ? 'active' : ''}
              onClick={() => setMode('freq')}
            >
              Shot share (pp)
            </button>
            <button
              id="court-mode-pps"
              type="button"
              aria-pressed={mode === 'pps'}
              className={mode === 'pps' ? 'active' : ''}
              onClick={() => setMode('pps')}
            >
              Points per shot
            </button>
          </div>
          <button
            id="court-dots-toggle"
            type="button"
            aria-pressed={showDots}
            className={`btn ${showDots ? 'btn-primary' : ''}`}
            onClick={() => setShowDots((v) => !v)}
          >
            {showDots ? 'Shots shown' : 'Show shots'}
          </button>
        </div>
        )}
      </div>

      <p className={`headline headline-${headline.noise}`} id="court-headline">
        {headline.text}
      </p>

      {!zoneMap && (
        <p className="court-empty" role="status">
          Zone map not available for this sport; the zone table below has the same numbers.
        </p>
      )}

      {zoneMap && (
      <>
      <div className="court-frame" ref={measured.ref}>
        {noShots && (
          <p className="court-empty" role="status">
            {deltaCourt.totalWithShots === 0 ? labelA : labelB} has no recorded shots with these filters, so there is
            no shot-mix comparison.
          </p>
        )}
        <svg
          className="court-svg"
          viewBox={COURT_VIEWBOX}
          role="group"
          aria-labelledby={`court-title-${uid}`}
          aria-describedby={`court-desc-${uid}`}
        >
          <title id={`court-title-${uid}`}>{`Half-court shot map for ${subject.name}: ${labelA} minus ${labelB}`}</title>
          <desc id={`court-desc-${uid}`}>{headline.text}</desc>
          <defs>
            <pattern
              id={`low-sample-hatch-${uid}`}
              width="1.8"
              height="1.8"
              patternUnits="userSpaceOnUse"
              patternTransform="rotate(45)"
            >
              <line x1="0" y1="0" x2="0" y2="1.8" stroke={TOKENS.hatchDark} strokeWidth="0.5" />
              <line x1="0.9" y1="0" x2="0.9" y2="1.8" stroke={TOKENS.hatchLight} strokeWidth="0.35" />
            </pattern>
            <marker
              id={`centroid-arrow-${uid}`}
              viewBox="0 0 10 10"
              refX="7"
              refY="5"
              markerWidth="4"
              markerHeight="4"
              orient="auto-start-reverse"
            >
              <path d="M 0 1 L 9 5 L 0 9 z" fill={TOKENS.textPrimary} />
            </marker>
          </defs>

          {/* Native coordinate group flipped vertically so y=0 baseline renders at bottom */}
          <g transform={`translate(0, ${H}) scale(1, -1)`}>
            {/* Diverging heat zones (focusable, keyboard + touch + hover) */}
            {deltaCourt.zones.map((z) => {
              const net = netById.get(z.zoneId);
              const look = zoneLook(z, mode, colorScale);
              const hasData = !look.noData;
              const fill = hasData ? look.fill : 'none';
              return (
                <g key={z.zoneId}>
                  <path
                    d={z.path}
                    fill={fill}
                    stroke={look.withinNoise ? TOKENS.chalk : 'rgba(217, 211, 199, 0.4)'}
                    strokeWidth={look.withinNoise ? 0.2 : 0.16}
                    strokeDasharray={hasData ? (look.withinNoise ? NOISE_OUTLINE_DASH : undefined) : '0.8 0.6'}
                    data-within-noise={look.withinNoise ? 'true' : undefined}
                    className="court-zone svg-focusable"
                    role="button"
                    tabIndex={0}
                    aria-label={zoneAria(z)}
                    aria-pressed={activeZone?.zoneId === z.zoneId}
                    data-kind={net?.kind}
                    onMouseEnter={() => interact({ type: 'hover', zoneId: z.zoneId })}
                    onMouseLeave={() => interact({ type: 'unhover' })}
                    onFocus={() => selectZone(z.zoneId)}
                    onClick={() => selectZone(z.zoneId)}
                    onPointerDown={() => selectZone(z.zoneId)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        selectZone(z.zoneId);
                      }
                    }}
                  />
                  {z.lowSample && hasData && (
                    <path d={z.path} fill={`url(#low-sample-hatch-${uid})`} pointerEvents="none" />
                  )}
                </g>
              );
            })}

            {/* Largest-shift outline (dashed chalk ring) */}
            {topZone && (
              <path
                d={topZone.path}
                fill="none"
                stroke={TOKENS.chalk}
                strokeWidth="0.34"
                strokeDasharray="1.2 0.8"
                pointerEvents="none"
                data-role="top-zone-outline"
              />
            )}

            {/* Selected zone: double ring (dark under white) so it is unmistakable, not a 0.78->0.92 fade */}
            {activeZone && (
              <g pointerEvents="none" data-role="selected-zone-ring">
                <path d={activeZone.path} fill="none" stroke={TOKENS.canvas} strokeWidth="1.1" strokeLinejoin="round" />
                <path d={activeZone.path} fill="none" stroke={TOKENS.focus} strokeWidth="0.55" strokeLinejoin="round" />
              </g>
            )}

            {/* Optional sampled shot dots: circle = cohort A, square = cohort B (shape + colour) */}
            {showDots &&
              deltaCourt.shotDots.map((dot, idx) =>
                dot.cohort === 'a' ? (
                  <circle
                    key={idx}
                    cx={dot.x}
                    cy={dot.y}
                    r={dot.made ? 0.46 : 0.38}
                    fill={dot.made ? TOKENS.cohortA : 'none'}
                    stroke={TOKENS.cohortA}
                    strokeWidth="0.16"
                    pointerEvents="none"
                  />
                ) : (
                  <rect
                    key={idx}
                    x={dot.x - (dot.made ? 0.42 : 0.34)}
                    y={dot.y - (dot.made ? 0.42 : 0.34)}
                    width={dot.made ? 0.84 : 0.68}
                    height={dot.made ? 0.84 : 0.68}
                    fill={dot.made ? TOKENS.cohortB : 'none'}
                    stroke={TOKENS.cohortB}
                    strokeWidth="0.16"
                    pointerEvents="none"
                  />
                ),
              )}

            {/* Chalk court lines from the shared geometry (same shapes as the broadcast export) */}
            <g fill="none" stroke={COURT_LINE_STROKE} strokeWidth={COURT_LINE_WIDTH} pointerEvents="none">
              {lineShapes.map((shape, i) => React.createElement(shape.tag, { key: i, ...shape.attrs }))}
            </g>
          </g>

          {/* Single centroid shift annotation (neutral, dashed) */}
          {deltaCourt.centroidShift && deltaCourt.centroidShift.distanceFt >= 0.4 && (
            <g pointerEvents="none" data-role="centroid-shift">
              <line
                x1={deltaCourt.centroidShift.fromX}
                y1={sy(deltaCourt.centroidShift.fromY)}
                x2={deltaCourt.centroidShift.toX}
                y2={sy(deltaCourt.centroidShift.toY)}
                stroke={TOKENS.textPrimary}
                strokeWidth="0.3"
                strokeDasharray="0.8 0.55"
                markerEnd={`url(#centroid-arrow-${uid})`}
              />
              <circle
                cx={deltaCourt.centroidShift.fromX}
                cy={sy(deltaCourt.centroidShift.fromY)}
                r="0.52"
                fill="none"
                stroke={TOKENS.textPrimary}
                strokeWidth="0.24"
              />
              <circle
                cx={deltaCourt.centroidShift.toX}
                cy={sy(deltaCourt.centroidShift.toY)}
                r="0.56"
                fill={TOKENS.textPrimary}
              />
            </g>
          )}

          {/* Net gain/loss per zone: at most a handful of numeric labels, no label plates */}
          <g pointerEvents="none">
            {deltaCourt.zones.map((z) => {
              const net = netById.get(z.zoneId);
              if (!net || !labelled.has(z.zoneId)) return null;
              const glyph = net.kind === 'flat' ? '' : directionGlyph(net.value);
              const valText = formatZoneValue(z, mode);
              const anchor = zoneLabelAnchor(z);
              const isCorner = z.zoneId.startsWith('corner_');
              return (
                <g key={`lbl-${z.zoneId}`} transform={`translate(${anchor.x}, ${anchor.y})`}>
                  {!isCorner && showShortLabels && (
                    <text
                      y={-fsValue * 0.55}
                      textAnchor="middle"
                      fill={TOKENS.textPrimary}
                      fontSize={fsLabel}
                      fontWeight="500"
                      stroke={TOKENS.canvas}
                      strokeWidth="0.25"
                      paintOrder="stroke"
                    >
                      {z.shortLabel}
                    </text>
                  )}
                  <text
                    y={isCorner ? 0.2 : fsValue * 0.5}
                    textAnchor="middle"
                    fill={TOKENS.textPrimary}
                    fontSize={isCorner ? fsCorner : fsValue}
                    fontFamily="inherit"
                    fontWeight="700"
                    stroke={TOKENS.canvas}
                    strokeWidth="0.32"
                    paintOrder="stroke"
                  >
                    {glyph ? `${glyph} ` : ''}
                    {valText}
                  </text>
                </g>
              );
            })}
          </g>
        </svg>
      </div>

      <div className="court-legend-bar">
        <div className="diverging-scale" aria-label={`Colour scale for ${unit}: red fewer, grey no change, teal more`}>
          <span className="tabular">{mode === 'freq' ? '−10 pp' : '−0.25'}</span>
          <span className="scale-ramp" />
          <span className="tabular">{mode === 'freq' ? '+10 pp' : '+0.25'}</span>
          <span>
            {labelA} minus {labelB} ({mode === 'freq' ? 'share of shots' : 'points per shot'})
          </span>
        </div>
        <div className="legend-items">
          <span className="legend-item">
            <svg width="16" height="12" aria-hidden="true">
              <rect x="1" y="1" width="14" height="10" fill={TOKENS.zero} />
              <path d="M0 12 L12 0 M4 12 L16 0" stroke={TOKENS.hatchDark} strokeWidth="2" />
              <path d="M2 12 L14 0 M6 12 L18 0" stroke={TOKENS.hatchLight} strokeWidth="1" />
            </svg>
            Hatched = fewer than 12 shots in a group (low sample)
          </span>
          <span className="legend-item">
            <svg width="16" height="12" aria-hidden="true">
              <rect x="1.5" y="1.5" width="13" height="9" fill="none" stroke={TOKENS.chalk} strokeWidth="1.5" strokeDasharray="3 2" />
            </svg>
            Dashed ring = biggest shift
          </span>
          <span className="legend-item">
            <svg width="16" height="12" aria-hidden="true">
              <rect x="1.5" y="1.5" width="13" height="9" fill={TOKENS.zero} stroke={TOKENS.chalk} strokeWidth="1.2" strokeDasharray="1 1" />
            </svg>
            Grey wash + dotted outline = within noise (shift not statistically distinguishable)
          </span>
          {deltaCourt.centroidShift && (
            <span className="legend-item tabular">
              Dashed arrow: average shot moves {deltaCourt.centroidShift.distanceFt.toFixed(1)} ft
            </span>
          )}
          {showDots && (
            <span className="legend-item">
              <svg width="30" height="12" aria-hidden="true">
                <circle cx="6" cy="6" r="4" fill={TOKENS.cohortA} />
                <rect x="18" y="2" width="8" height="8" fill={TOKENS.cohortB} />
              </svg>
              {labelA} (circle) · {labelB} (square) · filled = made
            </span>
          )}
        </div>
      </div>

      {/* Interactive Zone Inspector (also reachable by keyboard focus and tap) */}
      {activeZone && (
        <div className="zone-inspector" aria-live="polite">
          <div>
            <div className="inspector-cell-label">Zone</div>
            <div className="inspector-cell-val" style={{ fontFamily: 'var(--font-sans)', fontWeight: 600 }}>
              {activeZone.label}
            </div>
            <div className="inspector-sub">
              {activeZone.withAttempts} vs {activeZone.withoutAttempts} shots
              {activeZone.lowSample ? ' • low sample' : ''}
            </div>
          </div>
          <div>
            <div className="inspector-cell-label">Shot share</div>
            <div className="inspector-cell-val">
              {(activeZone.withFreq * 100).toFixed(1)}% vs {(activeZone.withoutFreq * 100).toFixed(1)}%
            </div>
            <div className="inspector-sub tabular">
              {directionGlyph(activeZone.freqDelta)} {formatPp(activeZone.freqDelta)}
              {activeZone.freqSignificant ? '' : ' • within noise'}
            </div>
          </div>
          <div>
            <div className="inspector-cell-label">Points per shot</div>
            <div className="inspector-cell-val">
              {activeZone.withPps?.toFixed(2) ?? 'no data'} vs {activeZone.withoutPps?.toFixed(2) ?? 'no data'}
            </div>
            <div className="inspector-sub tabular">
              {directionGlyph(activeZone.ppsDelta)} {formatSignedNumber(activeZone.ppsDelta)} PPS
              {activeZone.ppsSignificant ? '' : ' • within noise'}
            </div>
          </div>
          <div>
            <div className="inspector-cell-label">
              {result.inferenceBasis.shotModel.basis === 'shooter_adjusted' ? 'Expected (luck ghost)' : 'Expected (xPPS ghost)'}
            </div>
            <div className="inspector-cell-val" style={{ color: 'var(--ghost)' }}>
              xPPS {activeZone.withXPps?.toFixed(2) ?? '—'}
            </div>
            <div className="inspector-sub tabular">
              {formatSignedNumber(activeZone.luckDeltaWith)}{' '}
              {result.inferenceBasis.shotModel.basis === 'shooter_adjusted' ? 'vs expected' : luckWording(result.inferenceBasis.shotModel).noun}
            </div>
          </div>
          <div className="inspector-who">
            <span className="cohort-key a" aria-hidden="true" /> {labelA} vs <span className="cohort-key b" aria-hidden="true" /> {labelB}
          </div>
        </div>
      )}

      </>
      )}

      <details className="zone-table-wrap" open={!zoneMap}>
        <summary>Zone-by-zone table</summary>
        <table className="zone-table">
          <caption className="sr-only">
            Shot share and points per shot by zone for {labelA} versus {labelB}
          </caption>
          <thead>
            <tr>
              <th scope="col">Zone</th>
              <th scope="col">{labelA} share</th>
              <th scope="col">{labelB} share</th>
              <th scope="col">Δ share (pp)</th>
              <th scope="col">{labelA} PPS</th>
              <th scope="col">{labelB} PPS</th>
              <th scope="col">Shots</th>
            </tr>
          </thead>
          <tbody>
            {deltaCourt.zones.map((z) => (
              <tr key={z.zoneId} aria-selected={activeZone?.zoneId === z.zoneId}>
                <th scope="row">{z.label}</th>
                <td>{zoneHasData(z) ? `${(z.withFreq * 100).toFixed(1)}%` : '—'}</td>
                <td>{zoneHasData(z) ? `${(z.withoutFreq * 100).toFixed(1)}%` : '—'}</td>
                <td>{zoneHasData(z) ? `${formatPp(z.freqDelta)}${z.freqSignificant ? '' : ' (within noise)'}` : '—'}</td>
                <td>{z.withPps?.toFixed(2) ?? '—'}</td>
                <td>{z.withoutPps?.toFixed(2) ?? '—'}</td>
                <td>
                  {z.withAttempts} / {z.withoutAttempts}
                  {z.lowSample && zoneHasData(z) ? ' (low)' : ''}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </section>
  );
};
