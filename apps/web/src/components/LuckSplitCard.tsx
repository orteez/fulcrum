import React from 'react';
import type { ConfidenceHalo, QueryResult } from '@fulcrum/core';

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
  higherIsBetter: boolean;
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

export const LuckSplitCard: React.FC<LuckSplitCardProps> = ({ result }) => {
  const { cohortA, cohortB, deltas, lowSampleWarning, ast, footnote, dateRange, deltaHalos, warnings } = result;

  const netPositive = deltas.netRtg >= 0;
  const offPositive = deltas.offRtg >= 0;
  const defImproved = deltas.defRtg <= 0; // lower DefRtg is better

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
      higherIsBetter: true,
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
      higherIsBetter: true,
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
      higherIsBetter: false,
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
      higherIsBetter: true,
    },
    {
      id: 'efgPct',
      label: 'eFG%',
      hint: 'w/ xeFG ghost',
      haloA: cohortA.halos['efgPct']!,
      haloB: cohortB.halos['efgPct']!,
      delta: deltas.efgPct,
      min: 0.40,
      max: 0.68,
      format: 'percent',
      higherIsBetter: true,
    },
    {
      id: 'pace',
      label: 'Pace',
      hint: 'Poss / 48m',
      haloA: cohortA.halos['pace']!,
      haloB: cohortB.halos['pace']!,
      delta: deltas.pace,
      min: 88,
      max: 110,
      format: 'pace',
      higherIsBetter: true,
    },
    {
      id: 'threeFreq',
      label: '3PAr',
      hint: 'Team 3PT share',
      haloA: cohortA.halos['threeFreq']!,
      haloB: cohortB.halos['threeFreq']!,
      delta: deltas.threeFreq,
      min: 0.16,
      max: 0.62,
      format: 'percent',
      higherIsBetter: true,
    },
    {
      id: 'rimFreq',
      label: 'Rim%',
      hint: result.metricScopes.rimFreq === 'team' ? 'Team rim share (ON/OFF)' : 'Subject rim share',
      haloA: cohortA.halos['rimFreq']!,
      haloB: cohortB.halos['rimFreq']!,
      delta: deltas.rimFreq,
      min: 0.04,
      max: 0.56,
      format: 'percent',
      higherIsBetter: true,
    },
  ];

  const toPct = (v: number, min: number, max: number) => {
    const clamped = Math.max(min, Math.min(max, v));
    return ((clamped - min) / (max - min)) * 100;
  };

  return (
    <section className="panel" aria-labelledby="split-card-title">
      <div className="panel-header">
        <div>
          <h2 id="split-card-title" className="panel-title">
            Luck-Adjusted Split Card
          </h2>
          <p className="panel-subtitle">
            95% confidence halos &amp; shooting-luck ghosts (Actual vs Expected xPts)
          </p>
        </div>
      </div>

      {lowSampleWarning && (
        <div className="warning-banner" role="status">
          Small sample alert: one cohort falls below your {ast.minPossessions}-possession minimum. Confidence halos widen accordingly.
        </div>
      )}

      {/* Cohort Header Banner */}
      <div className="cohort-banner">
        <div className="cohort-side">
          <span className="cohort-tag" style={{ color: 'var(--pos-text)' }}>
            <span className="cohort-dot a" /> Cohort A
          </span>
          <span className="cohort-name">{cohortA.label}</span>
          <span className="cohort-meta">
            {cohortA.possessions.toLocaleString()} poss{' '}
            <span className={`reliability-tag ${cohortA.reliability}`}>{cohortA.reliability}</span>
          </span>
        </div>
        <span style={{ color: 'var(--text-muted)', fontSize: 11, fontFamily: 'var(--font-mono)' }}>
          VS
        </span>
        <div className="cohort-side right">
          <span className="cohort-tag" style={{ color: 'var(--neg-text)' }}>
            Cohort B <span className="cohort-dot b" />
          </span>
          <span className="cohort-name">{cohortB.label}</span>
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
            <span>NetRtg Δ</span>
            <span className="kpi-luck">xΔ {fmtMetric(deltas.xNetRtg, 'signed')}</span>
          </div>
          <div className={`kpi-delta ${netPositive ? 'pos' : 'neg'}`}>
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
          <div className={`kpi-delta ${offPositive ? 'pos' : 'neg'}`}>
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
          <div className={`kpi-delta ${defImproved ? 'pos' : 'neg'}`}>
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
          <svg width="16" height="10" aria-hidden="true">
            <line x1="1" y1="5" x2="15" y2="5" stroke="#2ec4b6" strokeWidth="4" strokeOpacity="0.32" strokeLinecap="round" />
            <circle cx="8" cy="5" r="3" fill="#2ec4b6" />
          </svg>
          Cohort A + 95% CI
        </span>
        <span className="halo-legend-item">
          <svg width="16" height="10" aria-hidden="true">
            <line x1="1" y1="5" x2="15" y2="5" stroke="#ef5b5b" strokeWidth="4" strokeOpacity="0.32" strokeLinecap="round" />
            <circle cx="8" cy="5" r="3" fill="#ef5b5b" />
          </svg>
          Cohort B + 95% CI
        </span>
        <span className="halo-legend-item">
          <svg width="12" height="12" aria-hidden="true">
            <polygon points="6,1.5 10.5,6 6,10.5 1.5,6" fill="none" stroke="#e2a857" strokeWidth="1.6" />
          </svg>
          Expected Ghost (xPts)
        </span>
      </div>

      {/* Luck & Noise Halo Rows */}
      <div className="halo-list">
        {rows.map((r) => {
          const goodDelta = r.higherIsBetter ? r.delta >= 0 : r.delta <= 0;
          // ADR-0019: deltas inside the noise (BH-adjusted) are muted, not hidden.
          const di = deltaHalos[r.id as keyof typeof deltaHalos];
          const noisy = di ? !di.distinguishable : false;
          const ciHalf = di ? 1.96 * di.se : 0;
          const xA = toPct(r.haloA.actual, r.min, r.max);
          const loA = toPct(r.haloA.ciLow, r.min, r.max);
          const hiA = toPct(r.haloA.ciHigh, r.min, r.max);
          const ghostA = r.haloA.expected !== null ? toPct(r.haloA.expected, r.min, r.max) : null;

          const xB = toPct(r.haloB.actual, r.min, r.max);
          const loB = toPct(r.haloB.ciLow, r.min, r.max);
          const hiB = toPct(r.haloB.ciHigh, r.min, r.max);
          const ghostB = r.haloB.expected !== null ? toPct(r.haloB.expected, r.min, r.max) : null;

          return (
            <div key={r.id} className="halo-row">
              <div>
                <div className="halo-metric-name">{r.label}</div>
                <div className="halo-metric-hint">{r.hint}</div>
              </div>

              <svg
                viewBox="0 0 100 22"
                width="100%"
                height="22"
                preserveAspectRatio="none"
                role="img"
                aria-label={`${r.label}: Cohort A ${fmtMetric(r.haloA.actual, r.format)}, Cohort B ${fmtMetric(r.haloB.actual, r.format)}`}
              >
                {/* Baseline track */}
                <line x1="0" y1="11" x2="100" y2="11" stroke="rgba(255,255,255,0.08)" strokeWidth="0.8" />
                {r.id === 'netRtg' && (
                  <line x1="50" y1="2" x2="50" y2="20" stroke="rgba(255,255,255,0.2)" strokeDasharray="1.5 1.5" strokeWidth="0.7" />
                )}

                {/* Cohort B (lower lane, y=15) */}
                <line x1={loB} y1="15" x2={hiB} y2="15" stroke="#ef5b5b" strokeOpacity="0.28" strokeWidth="4.2" strokeLinecap="round" />
                {ghostB !== null && (
                  <>
                    <line x1={ghostB} y1="15" x2={xB} y2="15" stroke="#e2a857" strokeWidth="0.9" strokeOpacity="0.8" />
                    <rect
                      x={ghostB - 1.3}
                      y={15 - 1.8}
                      width="2.6"
                      height="3.6"
                      fill="#0c0f14"
                      stroke="#e2a857"
                      strokeWidth="0.8"
                      transform={`rotate(45 ${ghostB} 15)`}
                    />
                  </>
                )}
                <ellipse cx={xB} cy="15" rx="1.6" ry="2.7" fill="#ef5b5b" stroke="#0c0f14" strokeWidth="0.5" />

                {/* Cohort A (upper lane, y=7) */}
                <line x1={loA} y1="7" x2={hiA} y2="7" stroke="#2ec4b6" strokeOpacity="0.3" strokeWidth="4.2" strokeLinecap="round" />
                {ghostA !== null && (
                  <>
                    <line x1={ghostA} y1="7" x2={xA} y2="7" stroke="#e2a857" strokeWidth="0.9" strokeOpacity="0.85" />
                    <rect
                      x={ghostA - 1.3}
                      y={7 - 1.8}
                      width="2.6"
                      height="3.6"
                      fill="#0c0f14"
                      stroke="#e2a857"
                      strokeWidth="0.8"
                      transform={`rotate(45 ${ghostA} 7)`}
                    />
                  </>
                )}
                <ellipse cx={xA} cy="7" rx="1.6" ry="2.7" fill="#2ec4b6" stroke="#0c0f14" strokeWidth="0.5" />
              </svg>

              <div className="halo-values">
                <span
                  className="val-delta"
                  style={{
                    color: noisy ? 'var(--text-muted)' : goodDelta ? 'var(--pos-text)' : 'var(--neg-text)',
                    opacity: noisy ? 0.7 : 1,
                  }}
                  title={di ? `z=${di.z.toFixed(2)}, BH-adjusted p=${di.pAdj.toFixed(3)}, SE=${di.se.toFixed(3)}` : undefined}
                >
                  {fmtDelta(r.delta, r.format)}
                  {di && (
                    <small className="tabular">
                      {' '}
                      ±{r.format === 'percent' ? `${(ciHalf * 100).toFixed(1)}` : ciHalf.toFixed(1)}
                      {noisy ? ' within noise' : ''}
                    </small>
                  )}
                </span>
                <span className="val-pair">
                  {fmtMetric(r.haloA.actual, r.format)} / {fmtMetric(r.haloB.actual, r.format)}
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
                <div className="halo-metric-name" style={{ color: 'var(--ghost)' }}>
                  {cm.label}
                </div>
                <div className="halo-metric-hint tabular">{cm.expression}</div>
              </div>
              <div style={{ fontSize: 11, color: 'var(--text-muted)', fontFamily: 'var(--font-mono)' }}>
                custom expression
              </div>
              <div className="halo-values">
                <span className="val-delta" style={{ color: 'var(--ghost)' }}>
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
