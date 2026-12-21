import React, { useState } from 'react';
import type { FingerprintMetricItem, OutlierFingerprintData } from '@fulcrum/core';
import { fingerprintTone, summarizeFingerprint, type FingerprintTone } from '../lib/metric-valence';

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

const TONE_CLASS: Record<FingerprintTone, string> = {
  pos: 'extreme-pos',
  neg: 'extreme-neg',
  'neutral-high': 'neutral-high',
  'neutral-low': 'neutral-low',
  muted: 'muted',
  'mild-pos': 'mild-pos',
  'mild-neg': 'mild-neg',
  'mild-neutral': 'mild-neutral',
};

const TONE_WORD: Record<FingerprintTone, string> = {
  pos: 'elite',
  neg: 'weak',
  'neutral-high': 'unusually high',
  'neutral-low': 'unusually low',
  muted: 'typical',
  'mild-pos': 'above typical',
  'mild-neg': 'below typical',
  'mild-neutral': 'somewhat unusual',
};

export const OutlierFingerprintStrip: React.FC<OutlierFingerprintStripProps> = ({
  data,
  cohortALabel,
  cohortBLabel,
  subjectName,
}) => {
  const [selected, setSelected] = useState<FingerprintMetricItem | null>(null);
  const summary = summarizeFingerprint(data.items);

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
            Where {cohortALabel} ranks among {data.cohortSize} players on 16 metrics (typical P25–P74 is de-emphasised;
            only extremes are highlighted)
          </p>
        </div>
        <div className="fp-summary-badges">
          <span className="fp-badge pos">{summary.elite} Elite (≥85th)</span>
          <span className="fp-badge neg">{summary.weak} Weak (≤15th)</span>
          <span className="fp-badge neutral">
            {summary.unusualHigh + summary.unusualLow} unusual style (neutral metrics)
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
                  const tone = fingerprintTone(item);
                  return (
                    <button
                      key={item.metricId}
                      type="button"
                      className={`fp-cell ${TONE_CLASS[tone]}${selected?.metricId === item.metricId ? ' selected' : ''}`}
                      aria-pressed={selected?.metricId === item.metricId}
                      aria-label={`${item.label}: ${cohortALabel} ${fmtValue(item.valueA, item.format)}, percentile ${item.shrunkPercentileA}, ${TONE_WORD[tone]}; ${cohortBLabel} ${fmtValue(item.valueB, item.format)}, percentile ${item.shrunkPercentileB}`}
                      onMouseEnter={() => setSelected(item)}
                      onFocus={() => setSelected(item)}
                      onClick={() => setSelected(item)}
                      onPointerDown={() => setSelected(item)}
                    >
                      <div className="fp-cell-top">
                        <span className="fp-metric-short">{item.shortLabel}</span>
                        <span className="fp-pct tabular" title={`Shrunk for sampling error (raw rank P${item.percentileA}); ${item.scope}-level metric${item.suppressed ? "; extreme tier suppressed (few possessions)" : ""}. ${data.caveat}`}>P{item.shrunkPercentileA}</span>
                      </div>
                      <div className="fp-track" aria-hidden="true">
                        <span className="fp-iqr" />
                        <span className="fp-tick-b" style={{ left: `${item.shrunkPercentileB}%` }} />
                        <span className="fp-dot-a" style={{ left: `${item.shrunkPercentileA}%` }} />
                      </div>
                      <div className="fp-cell-val tabular">{fmtValue(item.valueA, item.format)}</div>
                    </button>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>

      <div className="fp-footer" aria-live="polite">
        {selected ? (
          <span className="tabular" style={{ color: 'var(--text-primary)' }}>
            <strong>{selected.label}</strong> — {cohortALabel}: {fmtValue(selected.valueA, selected.format)} (P
            {selected.shrunkPercentileA}) • {cohortBLabel}: {fmtValue(selected.valueB, selected.format)} (P
            {selected.shrunkPercentileB})
          </span>
        ) : (
          <span>Tap or focus any metric to compare exact percentile ranks for both groups.</span>
        )}
        <span className="fp-legend-inline">
          <span className="fp-leg-dot a" aria-hidden="true" /> {cohortALabel} &nbsp;
          <span className="fp-leg-tick b" aria-hidden="true" /> {cohortBLabel} &nbsp;
          <span className="fp-leg-band" aria-hidden="true" /> P25–P75
        </span>
      </div>
    </section>
  );
};
