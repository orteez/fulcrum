import React, { useState } from 'react';
import type { FingerprintMetricItem, OutlierFingerprintData } from '@fulcrum/core';
import { fingerprintDetailLines, fingerprintCellText, scopeWords } from '../lib/fingerprint-view';
import { fingerprintTone, summarizeFingerprint, type FingerprintTone } from '../lib/metric-valence';

interface OutlierFingerprintStripProps {
  data: OutlierFingerprintData;
  cohortALabel: string;
  cohortBLabel: string;
  subjectName: string;
  /** Cohort has no possessions: its ranks and values are not defined, so the strip prints n/a (never P0 / 0.0). */
  cohortAEmpty?: boolean;
  cohortBEmpty?: boolean;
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
  cohortAEmpty = false,
  cohortBEmpty = false,
}) => {
  const [selected, setSelected] = useState<FingerprintMetricItem | null>(null);
  const summary = cohortAEmpty
    ? { elite: 0, weak: 0, unusualHigh: 0, unusualLow: 0 }
    : summarizeFingerprint(data.items);
  // No peers: the values stand, but there is no rank to print, plot or colour.
  const unranked = data.items.every((i) => i.unranked);
  const rankA = (item: FingerprintMetricItem) => (cohortAEmpty || item.unranked ? 'n/a' : `P${item.shrunkPercentileA}`);
  const rankB = (item: FingerprintMetricItem) => (cohortBEmpty || item.unranked ? 'n/a' : `P${item.shrunkPercentileB}`);
  const valA = (item: FingerprintMetricItem) => fingerprintCellText(fmtValue(item.valueA, item.format), cohortAEmpty);
  const valB = (item: FingerprintMetricItem) => fingerprintCellText(fmtValue(item.valueB, item.format), cohortBEmpty);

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
            {unranked ? (
              <>Values for {cohortALabel} and {cohortBLabel}; there are no other players to rank them against</>
            ) : (
              <>
                Where {cohortALabel} ranks among {data.cohortSize} players on 16 metrics (typical P25–P74 is
                de-emphasised; only extremes are highlighted)
              </>
            )}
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
              <div className="fp-group-label">
                {/* "Luck" only when the shot model knows the shooter (core names the metric accordingly). */}
                {grp.id === 'efficiency' && data.items.some((i) => i.metricId === 'luckOffDelta' && i.shortLabel !== 'LuckΔ')
                  ? 'Efficiency vs Expected'
                  : grp.label}
              </div>
              <div className="fp-grid">
                {items.map((item) => {
                  const tone = cohortAEmpty ? 'muted' : fingerprintTone(item);
                  return (
                    <button
                      key={item.metricId}
                      type="button"
                      className={`fp-cell ${TONE_CLASS[tone]}${selected?.metricId === item.metricId ? ' selected' : ''}`}
                      aria-pressed={selected?.metricId === item.metricId}
                      aria-label={item.unranked ? `${item.label}: ${cohortALabel} ${valA(item)}; ${cohortBLabel} ${valB(item)}. Not ranked, no players to compare with. ${scopeWords(item.scope)}.` : cohortAEmpty ? `${item.label}: ${cohortALabel} n/a, no possessions; ${cohortBLabel} ${valB(item)}` : `${item.label}: ${cohortALabel} ${valA(item)}, percentile ${item.shrunkPercentileA}, ${TONE_WORD[tone]}; ${cohortBLabel} ${valB(item)}${cohortBEmpty ? '' : `, percentile ${item.shrunkPercentileB}`}. ${scopeWords(item.scope)}.${item.suppressed ? ' Extreme tier suppressed, few possessions.' : ''}${item.uncalibrated ? ' Raw rank, uncalibrated, no outlier tier.' : ''}`}
                      onMouseEnter={() => setSelected(item)}
                      onFocus={() => setSelected(item)}
                      onClick={() => setSelected(item)}
                      onPointerDown={() => setSelected(item)}
                    >
                      <div className="fp-cell-top">
                        <span className="fp-metric-short">{item.shortLabel}</span>
                        <span className="fp-pct tabular">{rankA(item)}</span>
                      </div>
                      <div className="fp-track" aria-hidden="true">
                        <span className="fp-iqr" />
                        {!cohortBEmpty && !item.unranked && <span className="fp-tick-b" style={{ left: `${item.shrunkPercentileB}%` }} />}
                        {!cohortAEmpty && !item.unranked && <span className="fp-dot-a" style={{ left: `${item.shrunkPercentileA}%` }} />}
                      </div>
                      <div className="fp-cell-val tabular">
                        {valA(item)}
                        <span className="fp-scope">{item.scope}{item.suppressed ? ' · few poss.' : ''}{item.uncalibrated ? ' · uncalibrated' : ''}</span>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>

      <p className="fp-caveat" id="fp-caveat">
        {data.caveat} Cell labels: <em>team</em> = on-court team population, <em>subject</em> = {subjectName}&rsquo;s own
        events; shot-diet scope is {data.shotDietScope}.
      </p>

      <div className="fp-footer" aria-live="polite">
        {selected ? (
          <span className="tabular" style={{ color: 'var(--text-primary)' }}>
            <strong>{selected.label}</strong> — {cohortALabel}: {valA(selected)} ({rankA(selected)}) • {cohortBLabel}:{' '}
            {valB(selected)} ({rankB(selected)})
            <span className="fp-detail">{fingerprintDetailLines(selected).join(' ')}</span>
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
