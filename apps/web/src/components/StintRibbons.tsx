import React, { useId, useMemo, useState } from 'react';
import * as d3 from 'd3';
import {
  getSportPlugin,
  type SeasonRibbonGame,
  type StintRibbonData,
  type StintRibbonSegment,
} from '@fulcrum/core';
import { TOKENS } from '../lib/design-tokens';
import {
  formatClock,
  gameAxisLengthSec,
  PACE_DOMAIN,
  PACE_TICKS,
  paceToBar,
  periodSpans,
  isLowPossessionSample,
} from '../lib/ribbon-scale';
import { sampleNotices } from '../lib/sample-notice';
import { fontUnits } from '../lib/viewbox-text';
import { SampleNotices } from './SampleNotices';
import { useContainerWidth } from './useContainerWidth';

interface StintRibbonsProps {
  data: StintRibbonData;
  onSelectGame: (gameId: string) => void;
  playerNameMap: Map<string, string>;
  /** Real label of the cohort whose stints are outlined (e.g. `w/ Murray`). */
  cohortALabel?: string;
  /** User's minimum-possession threshold, used for the sample notice. */
  minPossessions?: number;
  /** Overrides the measured container width (CSS px); used by narrow-viewport render tests. */
  widthPx?: number;
}

const W = 900;
const PLOT_H = 112;
const AXIS_W = 34;
const PLOT_W = W - AXIS_W;
/** Stints with this many possessions or more are drawn plain; fewer get the low-sample hatch. */
const STINT_FULL_POSS = 10;
/** Season games with this many possessions or more are drawn plain. */
const GAME_FULL_POSS = 60;

export const StintRibbons: React.FC<StintRibbonsProps> = ({
  data,
  onSelectGame,
  playerNameMap,
  cohortALabel = 'Group A',
  minPossessions = 0,
  widthPx,
}) => {
  const [view, setView] = useState<'game' | 'season'>('game');
  const [activeSeg, setActiveSeg] = useState<StintRibbonSegment | null>(null);
  const [activeGame, setActiveGame] = useState<SeasonRibbonGame | null>(null);
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '');
  const measured = useContainerWidth<HTMLDivElement>();
  const width = widthPx ?? measured.width;

  const colorScale = useMemo(
    () =>
      d3
        .scaleLinear<string>()
        .domain([-35, 0, 35])
        .range([TOKENS.divNeg, TOKENS.zero, TOKENS.divPos])
        .clamp(true),
    [],
  );

  // Period lengths / overtime come from the team's sport plugin, never a hard-coded sport.
  const plugin = useMemo(() => getSportPlugin(data.team.sport), [data.team.sport]);
  const maxEnd = useMemo(() => Math.max(0, ...data.gameSegments.map((s) => s.endSec)), [data.gameSegments]);
  const axisSec = useMemo(() => gameAxisLengthSec(maxEnd, plugin), [maxEnd, plugin]);
  const periods = useMemo(() => periodSpans(maxEnd, plugin), [maxEnd, plugin]);

  const selectedGame = data.availableGames.find((g) => g.gameId === data.selectedGameId);
  const cohortAPossTotal = data.seasonGames.reduce((a, g) => a + g.cohortAPoss, 0);
  const notices = sampleNotices(
    [{ label: cohortALabel, possessions: cohortAPossTotal }],
    minPossessions,
  );

  const fsAxis = fontUnits(10.5, width, W);
  const fsSmall = fontUnits(9, width, W);
  const barH = PLOT_H - 14;

  const xOf = (sec: number) => AXIS_W + (sec / axisSec) * PLOT_W;

  const paceAxis = (
    <g aria-hidden="true">
      {PACE_TICKS.map((t) => {
        const y = 8 + barH - paceToBar(t, barH).height;
        return (
          <g key={t}>
            <line x1={AXIS_W} y1={y} x2={W} y2={y} stroke="rgba(255,255,255,0.1)" strokeDasharray={t === PACE_TICKS[0] ? undefined : '2 4'} />
            <text x={AXIS_W - 4} y={y + fsAxis * 0.35} textAnchor="end" fill={TOKENS.textMuted} fontSize={fsAxis}>
              {t}
            </text>
          </g>
        );
      })}
    </g>
  );

  const hatchDefs = (
    <defs>
      <pattern
        id={`ribbon-hatch-${uid}`}
        width="4"
        height="4"
        patternUnits="userSpaceOnUse"
        patternTransform="rotate(45)"
      >
        <line x1="0" y1="0" x2="0" y2="4" stroke={TOKENS.hatchDark} strokeWidth="1.3" />
        <line x1="2" y1="0" x2="2" y2="4" stroke={TOKENS.hatchLight} strokeWidth="0.8" />
      </pattern>
    </defs>
  );

  const stintLabel = (seg: StintRibbonSegment) =>
    `${formatClock(seg.startSec, plugin)}, ${seg.possessions} possessions${isLowPossessionSample(seg.possessions, STINT_FULL_POSS) ? ' (low sample)' : ''}, pace ${seg.pace.toFixed(1)}, net rating ${seg.netRtg === null ? 'n/a' : `${seg.netRtg >= 0 ? '+' : ''}${seg.netRtg.toFixed(1)}`}${seg.matchesCohortA ? `, in ${cohortALabel}` : ''}`;

  return (
    <section className="panel" aria-labelledby="ribbons-title" style={{ gridColumn: '1 / -1' }}>
      <div className="panel-header">
        <div>
          <h2 id="ribbons-title" className="panel-title">
            Game timeline — {data.team.city} {data.team.name}
          </h2>
          <p className="panel-subtitle">
            Each bar is one lineup stint: height = pace (poss/48 min, shared scale {PACE_DOMAIN[0]}–{PACE_DOMAIN[1]}),
            colour = net rating, hatched = few possessions, outlined = {cohortALabel} ({data.queryTimeMs.toFixed(1)}ms)
          </p>
        </div>

        <div className="panel-controls">
          {view === 'game' && data.availableGames.length > 0 && (
            <select
              id="ribbon-game-select"
              className="ast-select"
              value={data.selectedGameId ?? ''}
              onChange={(e) => onSelectGame(e.target.value)}
              aria-label="Select game for stint ribbon"
            >
              {data.availableGames.map((g) => (
                <option key={g.gameId} value={g.gameId}>
                  {g.gameDate} vs {g.opponentAbbr} {g.isPlayoffs ? '[PO]' : ''} ({g.cohortAPoss} poss in {cohortALabel})
                </option>
              ))}
            </select>
          )}
          <div className="segmented" role="group" aria-label="Ribbon view mode">
            <button
              id="ribbon-view-game"
              type="button"
              aria-pressed={view === 'game'}
              className={view === 'game' ? 'active' : ''}
              onClick={() => setView('game')}
            >
              One game
            </button>
            <button
              id="ribbon-view-season"
              type="button"
              aria-pressed={view === 'season'}
              className={view === 'season' ? 'active' : ''}
              onClick={() => setView('season')}
            >
              Season trend ({data.seasonGames.length} games)
            </button>
          </div>
        </div>
      </div>

      <SampleNotices notices={notices} />

      <div className="ribbon-legend" aria-label="Ribbon legend">
        <span className="legend-item">
          <span className="legend-chip" style={{ background: TOKENS.divPos }} aria-hidden="true" /> better net rating
        </span>
        <span className="legend-item">
          <span className="legend-chip" style={{ background: TOKENS.zero }} aria-hidden="true" /> even
        </span>
        <span className="legend-item">
          <span className="legend-chip" style={{ background: TOKENS.divNeg }} aria-hidden="true" /> worse
        </span>
        <span className="legend-item">
          <span className="legend-chip outlined" aria-hidden="true" /> outlined = {cohortALabel}
        </span>
        <span className="legend-item">
          <span className="legend-chip hatched" aria-hidden="true" /> hatched = fewer than{' '}
          {view === 'game' ? STINT_FULL_POSS : GAME_FULL_POSS} possessions
        </span>
        <span className="legend-item">▲ = pace above scale</span>
      </div>

      {view === 'game' ? (
        <>
          <div className="ribbon-surface" ref={measured.ref}>
            <svg
              viewBox={`0 0 ${W} ${PLOT_H + 24}`}
              className="court-svg"
              role="group"
              aria-labelledby={`ribbon-title-${uid}`}
              aria-describedby={`ribbon-desc-${uid}`}
            >
              <title id={`ribbon-title-${uid}`}>Game stint ribbon chart</title>
              <desc id={`ribbon-desc-${uid}`}>
                {`${data.gameSegments.length} lineup stints${selectedGame ? ` in the ${selectedGame.gameDate} game against ${selectedGame.opponentAbbr}` : ''}. Bar height is pace, colour is net rating, outlined bars are ${cohortALabel}.`}
              </desc>

              {hatchDefs}
              {paceAxis}
              <text x="2" y="6" fill={TOKENS.textMuted} fontSize={fsSmall} aria-hidden="true">
                pace
              </text>

              {/* Period dividers (regulation + overtime from the sport plugin) */}
              {periods.map((p, idx) => {
                const x = xOf(p.startSec);
                return (
                  <g key={p.label} aria-hidden="true">
                    <line
                      x1={x}
                      y1="8"
                      x2={x}
                      y2={PLOT_H}
                      stroke="rgba(255,255,255,0.18)"
                      strokeDasharray={idx > 0 ? '3 3' : undefined}
                    />
                    <text
                      x={(x + xOf(p.endSec)) / 2}
                      y={PLOT_H + 17}
                      textAnchor="middle"
                      fill={TOKENS.textMuted}
                      fontSize={fsAxis}
                    >
                      {p.label}
                    </text>
                  </g>
                );
              })}
              <line x1={xOf(axisSec)} y1="8" x2={xOf(axisSec)} y2={PLOT_H} stroke="rgba(255,255,255,0.18)" aria-hidden="true" />

              {/* Stint bars */}
              {data.gameSegments.map((seg) => {
                const x = xOf(seg.startSec);
                const w = Math.max(2, ((seg.endSec - seg.startSec) / axisSec) * PLOT_W - 1.2);
                const bar = paceToBar(seg.pace, barH);
                const y = 8 + barH - bar.height;
                const isActive = activeSeg?.stintId === seg.stintId;
                return (
                  <g
                    key={seg.stintId}
                    className="svg-focusable ribbon-stint"
                    role="button"
                    tabIndex={0}
                    aria-label={stintLabel(seg)}
                    aria-pressed={isActive}
                    onMouseEnter={() => setActiveSeg(seg)}
                    onFocus={() => setActiveSeg(seg)}
                    onClick={() => setActiveSeg(seg)}
                    onPointerDown={() => setActiveSeg(seg)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        setActiveSeg(seg);
                      }
                    }}
                    style={{ cursor: 'pointer' }}
                  >
                    <rect
                      x={x}
                      y={y}
                      width={w}
                      height={bar.height}
                      rx="2"
                      fill={seg.netRtg === null ? TOKENS.court : colorScale(seg.netRtg)}
                      stroke={isActive ? TOKENS.focus : seg.matchesCohortA ? TOKENS.cohortA : 'none'}
                      strokeWidth={isActive ? 2 : seg.matchesCohortA ? 2.2 : 0}
                      data-cohort-a={seg.matchesCohortA ? 'true' : undefined}
                    />
                    {isLowPossessionSample(seg.possessions, STINT_FULL_POSS) && (
                      <rect
                        x={x}
                        y={y}
                        width={w}
                        height={bar.height}
                        rx="2"
                        fill={`url(#ribbon-hatch-${uid})`}
                        pointerEvents="none"
                        data-low-sample="true"
                      />
                    )}
                    {bar.clipped === 'high' && (
                      <text x={x + w / 2} y={y - 1.5} textAnchor="middle" fill={TOKENS.textPrimary} fontSize={fsSmall}>
                        ▲
                      </text>
                    )}
                  </g>
                );
              })}
            </svg>

            {/* Stacked Lineup Continuity Bands (HTML tracks: no distortion) */}
            <div className="continuity-stack">
              <div className="fp-group-label" style={{ marginBottom: 4 }}>
                Who was on the floor ({selectedGame ? `${selectedGame.gameDate} vs ${selectedGame.opponentAbbr}` : 'game'}):
                blue = {cohortALabel}, grey = other stints
              </div>
              {data.continuityBands.map((band) => (
                <div key={band.playerId} className="continuity-row">
                  <span className="continuity-name">{band.shortName}</span>
                  <div className="continuity-track" role="img" aria-label={`${band.shortName} played ${(band.totalSec / 60).toFixed(0)} minutes`}>
                    {band.spans.map((span, idx) => (
                      <span
                        key={idx}
                        className={`continuity-span${span.matchesCohortA ? ' in-a' : ''}`}
                        style={{
                          left: `${(span.startSec / axisSec) * 100}%`,
                          width: `${Math.max(0.3, ((span.endSec - span.startSec) / axisSec) * 100)}%`,
                        }}
                      />
                    ))}
                  </div>
                  <span className="continuity-min tabular">{(band.totalSec / 60).toFixed(0)}m</span>
                </div>
              ))}
            </div>
          </div>

          <div className="footnote-bar" aria-live="polite">
            {activeSeg ? (
              <span className="tabular" style={{ color: 'var(--text-primary)' }}>
                <strong>{formatClock(activeSeg.startSec, plugin)}</strong> • {activeSeg.possessions} poss • Pace{' '}
                {activeSeg.pace.toFixed(1)} • Net{' '}
                <span style={{ color: (activeSeg.netRtg ?? 0) >= 0 ? 'var(--div-pos-text)' : 'var(--div-neg-text)' }}>
                  {activeSeg.netRtg === null ? '' : activeSeg.netRtg >= 0 ? '▲ +' : '▼ '}
                  {activeSeg.netRtg === null ? 'n/a' : activeSeg.netRtg.toFixed(1)}
                </span>{' '}
                (Off {activeSeg.offRtg.toFixed(0)} / Def {activeSeg.defRtg?.toFixed(0) ?? 'n/a'}) •{' '}
                {activeSeg.lineupIds.map((id) => playerNameMap.get(id) ?? id).join(', ')}
              </span>
            ) : (
              <span>Hover, focus or tap any stint bar to see its clock, pace, net rating and five-man lineup.</span>
            )}
            <span>Outlined bar = {cohortALabel} stint</span>
          </div>
        </>
      ) : (
        <>
          <div className="ribbon-surface" ref={measured.ref}>
            <svg
              viewBox={`0 0 ${W} ${PLOT_H + 34}`}
              className="court-svg"
              role="group"
              aria-labelledby={`season-title-${uid}`}
              aria-describedby={`season-desc-${uid}`}
            >
              <title id={`season-title-${uid}`}>Season trend of games</title>
              <desc id={`season-desc-${uid}`}>
                {`${data.seasonGames.length} games. Bar height is pace on the same scale as the single-game view, colour is team net rating, outlined games include ${cohortALabel} possessions.`}
              </desc>
              {hatchDefs}
              {paceAxis}
              {(() => {
                const slot = PLOT_W / Math.max(1, data.seasonGames.length);
                const slotPx = (slot * width) / W;
                const labelEvery = Math.max(1, Math.ceil(28 / Math.max(1, slotPx)));
                return data.seasonGames.map((g, idx) => {
                  const x = AXIS_W + idx * slot + 2;
                  const w = Math.max(5, slot - 4);
                  const bar = paceToBar(g.pace, barH);
                  const y = 8 + barH - bar.height;
                  const isSelected = g.gameId === data.selectedGameId;
                  const isActive = activeGame?.gameId === g.gameId;
                  return (
                    <g
                      key={g.gameId}
                      className="svg-focusable ribbon-game"
                      role="button"
                      tabIndex={0}
                      aria-label={`${g.gameDate} vs ${g.opponentAbbr}${g.isPlayoffs ? ' playoffs' : ''}: pace ${g.pace.toFixed(1)}, team net rating ${g.netRtg >= 0 ? '+' : ''}${g.netRtg.toFixed(1)}, ${g.cohortAPoss} possessions in ${cohortALabel}`}
                      aria-pressed={isActive}
                      onMouseEnter={() => setActiveGame(g)}
                      onFocus={() => setActiveGame(g)}
                      onClick={() => setActiveGame(g)}
                      onPointerDown={() => setActiveGame(g)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          setActiveGame(g);
                        }
                      }}
                      style={{ cursor: 'pointer' }}
                    >
                      <rect
                        x={x}
                        y={y}
                        width={w}
                        height={bar.height}
                        rx="3"
                        fill={colorScale(g.netRtg)}
                        stroke={isActive || isSelected ? TOKENS.focus : g.cohortAPoss > 0 ? TOKENS.cohortA : 'none'}
                        strokeWidth={isActive || isSelected ? 2 : g.cohortAPoss > 0 ? 2 : 0}
                      />
                      {isLowPossessionSample(g.possessions, GAME_FULL_POSS) && (
                        <rect
                          x={x}
                          y={y}
                          width={w}
                          height={bar.height}
                          rx="3"
                          fill={`url(#ribbon-hatch-${uid})`}
                          pointerEvents="none"
                          data-low-sample="true"
                        />
                      )}
                      {bar.clipped === 'high' && (
                        <text x={x + w / 2} y={y - 1.5} textAnchor="middle" fill={TOKENS.textPrimary} fontSize={fsSmall}>
                          ▲
                        </text>
                      )}
                      {idx % labelEvery === 0 && (
                        <text
                          x={x + w / 2}
                          y={PLOT_H + 16}
                          textAnchor="middle"
                          fill={TOKENS.textMuted}
                          fontSize={fsSmall}
                          aria-hidden="true"
                        >
                          {g.opponentAbbr}
                        </text>
                      )}
                    </g>
                  );
                });
              })()}
            </svg>
          </div>
          <div className="footnote-bar" aria-live="polite">
            {activeGame ? (
              <span className="tabular" style={{ color: 'var(--text-primary)' }}>
                <strong>
                  {activeGame.gameDate} vs {activeGame.opponentAbbr}
                </strong>
                {activeGame.isPlayoffs ? ' [Playoffs]' : ''} • Pace {activeGame.pace.toFixed(1)} • Team net{' '}
                {activeGame.netRtg >= 0 ? '+' : ''}
                {activeGame.netRtg.toFixed(1)} • {cohortALabel}: {activeGame.cohortAPoss} poss{' '}
                <button
                  type="button"
                  className="btn open-game-btn"
                  onClick={() => {
                    onSelectGame(activeGame.gameId);
                    setView('game');
                  }}
                >
                  Open this game
                </button>
              </span>
            ) : (
              <span>Hover, focus or tap any game bar, then choose “Open this game” for its stint timeline.</span>
            )}
            <span>Outlined bar = game includes {cohortALabel} possessions</span>
          </div>
        </>
      )}
    </section>
  );
};
