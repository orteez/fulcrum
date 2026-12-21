import React, { useState } from 'react';
import type { FingerprintMetricItem, OutlierFingerprintData } from '@fulcrum/core';

interface OutlierFingerprintStripProps {
  data: OutlierFingerprintData;
  cohortALabel: string;
  cohortBLabel: string;
  subjectName: string;
}

function fmtValue(val: number, format: FingerprintMetricItem['format']): string {
  if (format === 'percent') return `${(val * 100).toFixed(1)}%`;
  if (format === 'signed') return `${val >= 0 ? '+' : ''}${val.toFixed(1)}`;
  return val.toFixed(1);
}

const GROUPS: Array<{ id: FingerprintMetricItem['category']; label: string }> = [
  { id: 'impact', label: 'Impact & Pace' },
  { id: 'efficiency', label: 'Efficiency & Luck' },
  { id: 'shot_diet', label: 'Shot Diet Profile' },
];

export const OutlierFingerprintStrip: React.FC<OutlierFingerprintStripProps> = ({
  data,
  cohortALabel,
  cohortBLabel,
  subjectName,
}) => {
  const [hovered, setHovered] = useState<FingerprintMetricItem | null>(null);

  return (
    <section
      className="panel fingerprint-panel"
      aria-labelledby="fingerprint-title"
      style={{ gridColumn: '1 / -1' }}
    >
      <div className="panel-header">
        <div>
          <h2 id="fingerprint-title" className="panel-title">
            Outlier Fingerprint Strip — {subjectName}
          </h2>
          <p className="panel-subtitle">
            16-metric percentile strip vs {data.cohortSize}-player baseline (25th–74th muted; extremes spotlighted)
            <span title={data.caveat}> ⓘ</span>
          </p>
        </div>
        <div className="fp-summary-badges">
          <span className="fp-badge pos">
            {data.extremeHighCount} Elite (≥85th)
          </span>
          <span className="fp-badge neg">
            {data.extremeLowCount} Extreme Low (≤15th)
          </span>
        </div>
      </div>

      <div className="fp-groups">
        {GROUPS.map((grp) => {
          const items = data.items.filter((x) => x.category === grp.id);
          return (
            <div key={grp.id} className="fp-group">
              <div className="fp-group-label">{grp.label}</div>
              <div className="fp-grid">
                {items.map((item) => {
                  const isExtremePos = item.tier === 'extreme_high';
                  const isExtremeNeg = item.tier === 'extreme_low';
                  const isMuted = item.tier === 'muted';
                  const tierClass = isExtremePos
                    ? 'extreme-pos'
                    : isExtremeNeg
                      ? 'extreme-neg'
                      : isMuted
                        ? 'muted'
                        : item.tier === 'high'
                          ? 'mild-pos'
                          : 'mild-neg';

                  return (
                    <button
                      key={item.metricId}
                      type="button"
                      className={`fp-cell ${tierClass}`}
                      onMouseEnter={() => setHovered(item)}
                      onFocus={() => setHovered(item)}
                    >
                      <div className="fp-cell-top">
                        <span className="fp-metric-short">{item.shortLabel}</span>
                        <span
                          className="fp-pct tabular"
                          title={`Shrunk for sampling error (raw rank P${item.percentileA}); ${item.scope}-level metric${item.suppressed ? '; extreme tier suppressed (few possessions)' : ''}. ${data.caveat}`}
                        >
                          P{item.shrunkPercentileA}
                        </span>
                      </div>
                      <div className="fp-track" aria-hidden="true">
                        {/* Muted interquartile band (25..75) */}
                        <span className="fp-iqr" />
                        {/* Cohort B reference tick */}
                        <span
                          className="fp-tick-b"
                          style={{ left: `${item.shrunkPercentileB}%` }}
                          title={`${cohortBLabel}: P${item.shrunkPercentileB}`}
                        />
                        {/* Cohort A dot */}
                        <span
                          className="fp-dot-a"
                          style={{ left: `${item.shrunkPercentileA}%` }}
                        />
                      </div>
                      <div className="fp-cell-val tabular">
                        {fmtValue(item.valueA, item.format)}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>

      <div className="fp-footer">
        {hovered ? (
          <span className="tabular" style={{ color: 'var(--text-primary)' }}>
            <strong>{hovered.label}</strong> — {cohortALabel}:{' '}
            <span style={{ color: 'var(--pos-text)' }}>
              {fmtValue(hovered.valueA, hovered.format)} (P{hovered.shrunkPercentileA})
            </span>{' '}
            • {cohortBLabel}:{' '}
            <span style={{ color: 'var(--neg-text)' }}>
              {fmtValue(hovered.valueB, hovered.format)} (P{hovered.shrunkPercentileB})
            </span>
          </span>
        ) : (
          <span>Hover any metric strip to compare exact Cohort A vs Cohort B percentile ranks.</span>
        )}
        <span className="fp-legend-inline">
          <span className="fp-leg-dot a" /> Cohort A &nbsp;
          <span className="fp-leg-tick b" /> Cohort B &nbsp;
          <span className="fp-leg-band" /> P25–P75
        </span>
      </div>
    </section>
  );
};
