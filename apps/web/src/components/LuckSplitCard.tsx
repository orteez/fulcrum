import React from 'react';
import type { ConfidenceHalo, QueryResult } from '@fulcrum/core';
import { deltaTone, directionGlyph, valenceOf } from '../lib/metric-valence';
import { resultSampleNotices } from '../lib/sample-notice';
import { SampleNotices } from './SampleNotices';

interface LuckSplitCardProps {
  result: QueryResult;
}

interface HaloRowConfig {
  id: string;
  label: string;
  hint: string;
  haloA: ConfidenceHalo;
  haloB: ConfidenceHalo;
  delta: number;
  min: number;
  max: number;
  format: 'rating' | 'signed' | 'percent' | 'pace';
}

function fmtMetric(val: number, format: HaloRowConfig['format']): string {
  if (format === 'percent') return `${(val * 100).toFixed(1)}%`;
  if (format === 'signed') return `${val >= 0 ? '+' : ''}${val.toFixed(1)}`;
  return val.toFixed(1);
}

function fmtDelta(val: number, format: HaloRowConfig['format']): string {
  const s = val >= 0 ? '+' : '';
  if (format === 'percent') return `${s}${(val * 100).toFixed(1)} pp`;
  return `${s}${val.toFixed(1)}`;
}

/** Axis tick label: tight (no unit decoration beyond % for shares). */
function fmtTick(val: number, format: HaloRowConfig['format']): string {
  if (format === 'percent') return `${Math.round(val * 100)}%`;
  return `${val}`;
}

interface Position {
  pct: number;
  /** Set when the true value lies outside the row's axis and was pinned to the edge. */
  clipped: 'low' | 'high' | null;
}

function position(v: number, min: number, max: number): Position {
  const raw = ((v - min) / (max - min)) * 100;
  return { pct: Math.max(0, Math.min(100, raw)), clipped: raw < 0 ? 'low' : raw > 100 ? 'high' : null };
}

interface LaneProps {
  halo: ConfidenceHalo;
  row: HaloRowConfig;
  cohort: 'a' | 'b';
}

/** One cohort lane: uniform-scale HTML track (no SVG stretching), CI band with clip arrowheads, ghost diamond. */
const HaloLane: React.FC<LaneProps> = ({ halo, row, cohort }) => {
  const actual = position(halo.actual, row.min, row.max);
  const lo = position(halo.ciLow, row.min, row.max);
  const hi = position(halo.ciHigh, row.min, row.max);
  const ghost = halo.expected !== null ? position(halo.expected, row.min, row.max) : null;
  const bandLeft = Math.min(lo.pct, hi.pct);
  const bandWidth = Math.max(0.8, Math.abs(hi.pct - lo.pct));
  const lowClipped = lo.clipped === 'low' || hi.clipped === 'low';
  const highClipped = hi.clipped === 'high' || lo.clipped === 'high';

  return (
    <div className={`halo-lane lane-${cohort}`}>
      <span className="halo-band" style={{ left: `${bandLeft}%`, width: `${bandWidth}%` }} />
      {lowClipped && (
        <span className="halo-clip left" aria-hidden="true" title="Interval extends below this axis">
          ◀
        </span>
      )}
      {highClipped && (
        <span className="halo-clip right" aria-hidden="true" title="Interval extends above this axis">
          ▶
        </span>
      )}
      {ghost && (
        <>
          <span
            className="halo-ghost-line"
            style={{ left: `${Math.min(ghost.pct, actual.pct)}%`, width: `${Math.abs(ghost.pct - actual.pct)}%` }}
          />
          <span className="halo-ghost" style={{ left: `${ghost.pct}%` }} />
        </>
      )}
      <span className="halo-point" style={{ left: `${actual.pct}%` }} />
      {actual.clipped && (
        <span className={`halo-clip point ${actual.clipped === 'low' ? 'left' : 'right'}`} aria-hidden="true">
          {actual.clipped === 'low' ? '◀' : '▶'}
        </span>
      )}
    </div>
  );
};

export const LuckSplitCard: React.FC<LuckSplitCardProps> = ({ result }) => {
  const { cohortA, cohortB, deltas, ast, footnote, dateRange, deltaHalos, warnings } = result;
  const labelA = cohortA.label;
  const labelB = cohortB.label;
  const notices = resultSampleNotices(result);

  const rows: HaloRowConfig[] = [
    {
      id: 'netRtg',
      label: 'NetRtg',
      hint: 'Actual vs xPts',
      haloA: cohortA.halos['netRtg']!,
      haloB: cohortB.halos['netRtg']!,
      delta: deltas.netRtg,
      min: -26,
      max: 26,
      format: 'signed',
    },
    {
      id: 'offRtg',
      label: 'OffRtg',
      hint: 'Pts / 100',
      haloA: cohortA.halos['offRtg']!,
      haloB: cohortB.halos['offRtg']!,
      delta: deltas.offRtg,
      min: 94,
      max: 136,
      format: 'rating',
    },
    {
      id: 'defRtg',
      label: 'DefRtg',
      hint: 'Lower = better',
      haloA: cohortA.halos['defRtg']!,
      haloB: cohortB.halos['defRtg']!,
      delta: deltas.defRtg,
      min: 94,
      max: 136,
      format: 'rating',
    },
    {
      id: 'tsPct',
      label: 'TS%',
      hint: 'w/ xTS ghost',
      haloA: cohortA.halos['tsPct']!,
      haloB: cohortB.halos['tsPct']!,
      delta: deltas.tsPct,
      min: 0.44,
      max: 0.72,
      format: 'percent',
    },
    {
      id: 'efgPct',
      label: 'eFG%',
      hint: 'w/ xeFG ghost',
      haloA: cohortA.halos['efgPct']!,
      haloB: cohortB.halos['efgPct']!,
      delta: deltas.efgPct,
      min: 0.4,
      max: 0.68,
      format: 'percent',
    },
    {
      id: 'pace',
      label: 'Pace',
      hint: 'Style: poss / 48m',
      haloA: cohortA.halos['pace']!,
      haloB: cohortB.halos['pace']!,
      delta: deltas.pace,
      min: 88,
      max: 110,
      format: 'pace',
    },
    {
      id: 'threeFreq',
      label: '3PAr',
      hint: 'Style: team 3PT share',
      haloA: cohortA.halos['threeFreq']!,
      haloB: cohortB.halos['threeFreq']!,
      delta: deltas.threeFreq,
      min: 0.16,
      max: 0.62,
      format: 'percent',
    },
    {
      id: 'rimFreq',
      label: 'Rim%',
      hint: result.metricScopes.rimFreq === 'team' ? 'Style: team rim share (ON/OFF)' : 'Style: subject rim share',
      haloA: cohortA.halos['rimFreq']!,
      haloB: cohortB.halos['rimFreq']!,
      delta: deltas.rimFreq,
      min: 0.04,
      max: 0.56,
      format: 'percent',
    },
  ];

  const kpi = (id: string, delta: number) => {
    const tone = deltaTone(id, delta);
    return { tone, glyph: directionGlyph(delta) };
  };
  const netKpi = kpi('netRtg', deltas.netRtg);
  const offKpi = kpi('offRtg', deltas.offRtg);
  const defKpi = kpi('defRtg', deltas.defRtg);

  return (
    <section className="panel" aria-labelledby="split-card-title">
      <div className="panel-header">
        <div>
          <h2 id="split-card-title" className="panel-title">
            Luck-Adjusted Split Card
          </h2>
          <p className="panel-subtitle">
            {labelA} vs {labelB}: assumed-variance 95% bands and shooting-luck ghosts (actual vs expected points)
          </p>
        </div>
      </div>

      <SampleNotices notices={notices} />

      {/* Cohort header: the real cohort labels are the primary text */}
      <div className="cohort-banner">
        <div className="cohort-side">
          <span className="cohort-name">
            <span className="cohort-dot a" aria-hidden="true" /> {labelA}
          </span>
          <span className="cohort-meta">
            {cohortA.possessions.toLocaleString()} poss{' '}
            <span className={`reliability-tag ${cohortA.reliability}`}>{cohortA.reliability}</span>
          </span>
        </div>
        <span className="cohort-vs">vs</span>
        <div className="cohort-side right">
          <span className="cohort-name">
            {labelB} <span className="cohort-dot b" aria-hidden="true" />
          </span>
          <span className="cohort-meta">
            <span className={`reliability-tag ${cohortB.reliability}`}>{cohortB.reliability}</span>{' '}
            {cohortB.possessions.toLocaleString()} poss
          </span>
        </div>
      </div>

      {/* Hero KPI Row */}
      <div className="hero-kpis">
        <div className="kpi-tile">
          <div className="kpi-label">
            <span>NetRtg Δ ({labelA} − {labelB})</span>
            <span className="kpi-luck">xΔ {fmtMetric(deltas.xNetRtg, 'signed')}</span>
          </div>
          <div className={`kpi-delta ${netKpi.tone}`}>
            <span className="dir" aria-hidden="true">{netKpi.glyph}</span>
            {fmtMetric(deltas.netRtg, 'signed')}
          </div>
          <div className="kpi-sub">
            {fmtMetric(cohortA.netRtg, 'signed')} vs {fmtMetric(cohortB.netRtg, 'signed')}
          </div>
        </div>
        <div className="kpi-tile">
          <div className="kpi-label">
            <span>OffRtg Δ</span>
            <span className="kpi-luck">luck {fmtMetric(cohortA.luckOffDelta, 'signed')}</span>
          </div>
          <div className={`kpi-delta ${offKpi.tone}`}>
            <span className="dir" aria-hidden="true">{offKpi.glyph}</span>
            {fmtMetric(deltas.offRtg, 'signed')}
          </div>
          <div className="kpi-sub">
            {cohortA.offRtg.toFixed(1)} vs {cohortB.offRtg.toFixed(1)}
          </div>
        </div>
        <div className="kpi-tile">
          <div className="kpi-label">
            <span>DefRtg Δ</span>
            <span className="kpi-luck">xA {cohortA.xDefRtg.toFixed(1)}</span>
          </div>
          <div className={`kpi-delta ${defKpi.tone}`}>
            <span className="dir" aria-hidden="true">{defKpi.glyph}</span>
            {fmtMetric(deltas.defRtg, 'signed')}
          </div>
          <div className="kpi-sub">
            {cohortA.defRtg.toFixed(1)} vs {cohortB.defRtg.toFixed(1)}
          </div>
        </div>
      </div>

      {/* Halo Legend */}
      <div className="halo-legend">
        <span className="halo-legend-item">
          <span className="legend-swatch a" aria-hidden="true" />
          {labelA} + assumed-variance 95% band
        </span>
        <span className="halo-legend-item">
          <span className="legend-swatch b" aria-hidden="true" />
          {labelB} + assumed-variance 95% band
        </span>
        <span className="halo-legend-item">
          <span className="legend-ghost" aria-hidden="true" />
          Expected points ghost (xPts)
        </span>
        <span className="halo-legend-item">
          <span aria-hidden="true">◀ ▶</span>
          Band runs past the axis
        </span>
      </div>

      {/* Luck & Noise Halo Rows */}
      <div className="halo-list">
        {rows.map((r) => {
          const tone = deltaTone(r.id, r.delta);
          const neutral = valenceOf(r.id) === 'neutral';
          // ADR-0019: deltas inside the noise (BH-adjusted) are muted, never hidden.
          const di = deltaHalos[r.id as keyof typeof deltaHalos];
          const noisy = di ? !di.distinguishable : false;
          const ciHalf = di ? 1.96 * di.se : 0;
          return (
            <div key={r.id} className="halo-row">
              <div>
                <div className="halo-metric-name">{r.label}</div>
                <div className="halo-metric-hint">{r.hint}</div>
              </div>

              <div
                className="halo-track"
                role="img"
                aria-label={`${r.label}: ${labelA} ${fmtMetric(r.haloA.actual, r.format)} (band ${fmtMetric(r.haloA.ciLow, r.format)} to ${fmtMetric(r.haloA.ciHigh, r.format)}), ${labelB} ${fmtMetric(r.haloB.actual, r.format)} (band ${fmtMetric(r.haloB.ciLow, r.format)} to ${fmtMetric(r.haloB.ciHigh, r.format)}); axis ${fmtTick(r.min, r.format)} to ${fmtTick(r.max, r.format)}`}
              >
                <HaloLane halo={r.haloA} row={r} cohort="a" />
                <HaloLane halo={r.haloB} row={r} cohort="b" />
                {r.id === 'netRtg' && <span className="halo-zero-line" aria-hidden="true" />}
                <div className="halo-axis" aria-hidden="true">
                  <span>{fmtTick(r.min, r.format)}</span>
                  {r.id === 'netRtg' && <span>0</span>}
                  <span>{fmtTick(r.max, r.format)}</span>
                </div>
              </div>

              <div className="halo-values">
                <span
                  className={`val-delta tone-${noisy ? 'neutral' : tone}`}
                  style={noisy ? { opacity: 0.75 } : undefined}
                  title={di ? `z=${di.z.toFixed(2)}, BH-adjusted p=${di.pAdj.toFixed(3)}, SE=${di.se.toFixed(3)}` : undefined}
                >
                  <span className="dir" aria-hidden="true">{directionGlyph(r.delta)}</span>
                  {fmtDelta(r.delta, r.format)}
                  {di && (
                    <small className="tabular">
                      {' '}
                      ±{r.format === 'percent' ? (ciHalf * 100).toFixed(1) : ciHalf.toFixed(1)}
                      {noisy ? ' within noise' : ''}
                    </small>
                  )}
                </span>
                <span className="val-pair">
                  {fmtMetric(r.haloA.actual, r.format)} / {fmtMetric(r.haloB.actual, r.format)}
                  {neutral ? ' (style)' : ''}
                </span>
              </div>
            </div>
          );
        })}

        {/* User Custom Metrics */}
        {ast.customMetrics.map((cm) => {
          const va = cohortA.customMetrics[cm.id] ?? 0;
          const vb = cohortB.customMetrics[cm.id] ?? 0;
          const d = deltas.customMetrics[cm.id] ?? va - vb;
          return (
            <div key={cm.id} className="halo-row">
              <div>
                <div className="halo-metric-name">{cm.label}</div>
                <div className="halo-metric-hint tabular">{cm.expression}</div>
              </div>
              <div className="halo-custom-note">custom expression</div>
              <div className="halo-values">
                <span className="val-delta tone-neutral">
                  {d >= 0 ? '+' : ''}
                  {d.toFixed(2)}
                </span>
                <span className="val-pair">
                  {va.toFixed(2)} / {vb.toFixed(2)}
                </span>
              </div>
            </div>
          );
        })}
      </div>

      {warnings.length > 0 && (
        <ul className="warning-banner" role="status" style={{ margin: 0, paddingLeft: 18 }}>
          {warnings.map((w) => (
            <li key={w}>{w}</li>
          ))}
        </ul>
      )}

      {/* Auto-generated Sample & Date Footnote */}
      <div className="footnote-bar">
        <span>{footnote}</span>
        <span>
          {dateRange.start && dateRange.end ? `${dateRange.start} – ${dateRange.end}` : 'No data'} •{' '}
          {result.gamesCount} games
        </span>
      </div>
    </section>
  );
};
