import React, { useMemo, useState } from 'react';
import * as d3 from 'd3';
import type { SeasonRibbonGame, StintRibbonData, StintRibbonSegment } from '@fulcrum/core';

interface StintRibbonsProps {
  data: StintRibbonData;
  onSelectGame: (gameId: string) => void;
  playerNameMap: Map<string, string>;
}

const formatClock = (absSec: number) => {
  const q = Math.floor(absSec / 720) + 1;
  const elapsed = absSec % 720;
  const rem = Math.max(0, 720 - elapsed);
  const m = Math.floor(rem / 60);
  const s = Math.floor(rem % 60);
  return `Q${q} ${m}:${String(s).padStart(2, '0')}`;
};

export const StintRibbons: React.FC<StintRibbonsProps> = ({
  data,
  onSelectGame,
  playerNameMap,
}) => {
  const [view, setView] = useState<'game' | 'season'>('game');
  const [hoveredSeg, setHoveredSeg] = useState<StintRibbonSegment | null>(null);
  const [hoveredGame, setHoveredGame] = useState<SeasonRibbonGame | null>(null);

  const colorScale = useMemo(
    () =>
      d3
        .scaleLinear<string>()
        .domain([-35, 0, 35])
        .range(['#ef5b5b', '#39404b', '#2ec4b6'])
        .clamp(true),
    [],
  );

  const gameMaxSec = useMemo(
    () => Math.max(2880, ...data.gameSegments.map((s) => s.endSec)),
    [data.gameSegments],
  );

  const W = 900;
  const RIBBON_H = 128;

  const selectedGame = data.availableGames.find((g) => g.gameId === data.selectedGameId);

  return (
    <section className="panel" aria-labelledby="ribbons-title" style={{ gridColumn: '1 / -1' }}>
      <div className="panel-header">
        <div>
          <h2 id="ribbons-title" className="panel-title">
            Stint Ribbons &amp; Lineup Continuity — {data.team.city} {data.team.name}
          </h2>
          <p className="panel-subtitle">
            Ribbon height = pace (poss/48m) • Fill = diverging NetRtg • Chalk bar = Cohort A match ({data.queryTimeMs.toFixed(1)}ms)
          </p>
        </div>

        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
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
                  {g.gameDate} vs {g.opponentAbbr} {g.isPlayoffs ? '[PO]' : ''} ({g.cohortAPoss}A poss)
                </option>
              ))}
            </select>
          )}
          <div className="segmented" role="group" aria-label="Ribbon view mode">
            <button
              id="ribbon-view-game"
              type="button"
              className={view === 'game' ? 'active' : ''}
              onClick={() => setView('game')}
            >
              Game Timeline
            </button>
            <button
              id="ribbon-view-season"
              type="button"
              className={view === 'season' ? 'active' : ''}
              onClick={() => setView('season')}
            >
              Season Trend ({data.seasonGames.length}g)
            </button>
          </div>
        </div>
      </div>

      {view === 'game' ? (
        <>
          <div className="ribbon-surface">
            <svg
              viewBox={`0 0 ${W} ${RIBBON_H + 24}`}
              className="court-svg"
              role="img"
              aria-label="Game stint ribbon chart"
            >
              {/* Quarter dividers */}
              {[0, 720, 1440, 2160, 2880].map((sec, idx) => {
                const x = (sec / gameMaxSec) * W;
                return (
                  <g key={sec}>
                    <line
                      x1={x}
                      y1="8"
                      x2={x}
                      y2={RIBBON_H + 2}
                      stroke="rgba(255,255,255,0.12)"
                      strokeDasharray={idx > 0 && idx < 4 ? '3 3' : undefined}
                    />
                    {idx < 4 && (
                      <text
                        x={x + ((720 / gameMaxSec) * W) / 2}
                        y={RIBBON_H + 17}
                        textAnchor="middle"
                        fill="#6c7788"
                        fontSize="10.5"
                        fontFamily="JetBrains Mono, monospace"
                      >
                        Q{idx + 1}
                      </text>
                    )}
                  </g>
                );
              })}

              {/* Stint bars */}
              {data.gameSegments.map((seg) => {
                const x = (seg.startSec / gameMaxSec) * W;
                const w = Math.max(2, ((seg.endSec - seg.startSec) / gameMaxSec) * W - 1.2);
                const h = Math.max(18, Math.min(RIBBON_H - 16, ((seg.pace - 60) / 80) * (RIBBON_H - 22)));
                const y = RIBBON_H - h;
                const isHov = hoveredSeg?.stintId === seg.stintId;
                return (
                  <g
                    key={seg.stintId}
                    onMouseEnter={() => setHoveredSeg(seg)}
                    onMouseLeave={() => setHoveredSeg(null)}
                    style={{ cursor: 'pointer' }}
                  >
                    <rect
                      x={x}
                      y={y}
                      width={w}
                      height={h}
                      rx="2"
                      fill={seg.netRtg === null ? '#2b2a27' : colorScale(seg.netRtg)}
                      fillOpacity={seg.matchesCohortA ? 0.96 : 0.45}
                      stroke={isHov ? '#eef2f6' : 'none'}
                      strokeWidth={1.5}
                    />
                    {seg.matchesCohortA && (
                      <rect x={x} y={y - 5} width={w} height={3.5} rx="1.5" fill="#e2a857" />
                    )}
                  </g>
                );
              })}
            </svg>

            {/* Stacked Lineup Continuity Bands */}
            <div className="continuity-stack">
              <div className="fp-group-label" style={{ marginBottom: 4 }}>
                Lineup Continuity Bands ({selectedGame ? `${selectedGame.gameDate} vs ${selectedGame.opponentAbbr}` : 'Game'})
              </div>
              {data.continuityBands.map((band) => (
                <div key={band.playerId} className="continuity-row">
                  <span className="continuity-name">{band.shortName}</span>
                  <svg viewBox={`0 0 ${W} 14`} width="100%" height="14" preserveAspectRatio="none">
                    <rect x="0" y="3" width={W} height="8" rx="3" fill="rgba(255,255,255,0.04)" />
                    {band.spans.map((span, idx) => {
                      const x = (span.startSec / gameMaxSec) * W;
                      const w = Math.max(2, ((span.endSec - span.startSec) / gameMaxSec) * W);
                      return (
                        <rect
                          key={idx}
                          x={x}
                          y="2"
                          width={w}
                          height="10"
                          rx="3"
                          fill={span.matchesCohortA ? '#2ec4b6' : '#586274'}
                          fillOpacity={span.matchesCohortA ? 0.92 : 0.62}
                        />
                      );
                    })}
                  </svg>
                  <span className="continuity-min tabular">
                    {(band.totalSec / 60).toFixed(0)}m
                  </span>
                </div>
              ))}
            </div>
          </div>

          <div className="footnote-bar">
            {hoveredSeg ? (
              <span className="tabular" style={{ color: 'var(--text-primary)' }}>
                <strong>{formatClock(hoveredSeg.startSec)}</strong> • Pace {hoveredSeg.pace.toFixed(1)} • Net{' '}
                <span style={{ color: (hoveredSeg.netRtg ?? 0) >= 0 ? 'var(--pos-text)' : 'var(--neg-text)' }}>
                  {hoveredSeg.netRtg === null ? 'n/a' : `${hoveredSeg.netRtg >= 0 ? '+' : ''}${hoveredSeg.netRtg.toFixed(1)}`}
                </span>{' '}
                (Off {hoveredSeg.offRtg.toFixed(0)} / Def {hoveredSeg.defRtg?.toFixed(0) ?? 'n/a'}) •{' '}
                {hoveredSeg.lineupIds.map((id) => playerNameMap.get(id) ?? id).join(', ')}
              </span>
            ) : (
              <span>Hover any stint bar to inspect its pace, NetRtg, score margin, and active 5-man lineup.</span>
            )}
            <span>Gold cap = Cohort A stint • Teal band = Cohort A continuity</span>
          </div>
        </>
      ) : (
        <>
          <div className="ribbon-surface">
            <svg
              viewBox={`0 0 ${W} ${RIBBON_H + 30}`}
              className="court-svg"
              role="img"
              aria-label="Season trend stint ribbon chart"
            >
              {data.seasonGames.map((g, idx) => {
                const slot = W / Math.max(1, data.seasonGames.length);
                const x = idx * slot + 2;
                const w = Math.max(6, slot - 4);
                const h = Math.max(20, Math.min(RIBBON_H - 18, ((g.pace - 84) / 28) * (RIBBON_H - 18)));
                const y = RIBBON_H - h;
                const isSelected = g.gameId === data.selectedGameId;
                return (
                  <g
                    key={g.gameId}
                    onMouseEnter={() => setHoveredGame(g)}
                    onMouseLeave={() => setHoveredGame(null)}
                    onClick={() => {
                      onSelectGame(g.gameId);
                      setView('game');
                    }}
                    style={{ cursor: 'pointer' }}
                  >
                    <rect
                      x={x}
                      y={y}
                      width={w}
                      height={h}
                      rx="3"
                      fill={colorScale(g.netRtg)}
                      stroke={isSelected || hoveredGame?.gameId === g.gameId ? '#eef2f6' : 'none'}
                      strokeWidth={1.6}
                    />
                    {g.cohortAPoss > 0 && (
                      <rect x={x} y={y - 5} width={w} height={3.5} rx="1.5" fill="#e2a857" />
                    )}
                    <text
                      x={x + w / 2}
                      y={RIBBON_H + 16}
                      textAnchor="middle"
                      fill="#6c7788"
                      fontSize="9"
                      fontFamily="JetBrains Mono, monospace"
                    >
                      {g.opponentAbbr}
                    </text>
                  </g>
                );
              })}
            </svg>
          </div>
          <div className="footnote-bar">
            {hoveredGame ? (
              <span className="tabular" style={{ color: 'var(--text-primary)' }}>
                <strong>{hoveredGame.gameDate} vs {hoveredGame.opponentAbbr}</strong>
                {hoveredGame.isPlayoffs ? ' [Playoffs]' : ''} • Pace {hoveredGame.pace.toFixed(1)} • Team Net{' '}
                {hoveredGame.netRtg >= 0 ? '+' : ''}
                {hoveredGame.netRtg.toFixed(1)} • Cohort A: {hoveredGame.cohortAPoss} poss
              </span>
            ) : (
              <span>Click any game bar to jump into its quarter-by-quarter Stint Ribbon and Continuity Bands.</span>
            )}
            <span>Gold cap = game contains Cohort A minutes</span>
          </div>
        </>
      )}
    </section>
  );
};
